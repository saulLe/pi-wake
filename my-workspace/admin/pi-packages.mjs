/**
 * Pi 包管理后端（Pi Admin 二开）
 *
 * 直接复用 Pi CLI 的 install / remove / update / list 命令，凭据与包源校验都留在服务端。
 * 前端只看到包名、源、安装路径与命令输出；不提供 shell 拼接，不允许任意本地路径。
 *
 * 与个人设置的交互：
 *  - 安装 / 卸载 / 更新由 Pi CLI 自己写 ~/.pi/agent/settings.json
 *  - 启用 / 禁用通过官方资源过滤（空数组 = 不加载该类资源），原配置存在 admin/.pi-packages-state.json
 *  - 所有写操作前备份 settings.json；所有操作写 pi-packages-audit.jsonl
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, renameSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

/**
 * 支持可视化配置的插件白名单。
 * 路径与字段都写死在服务端：前端只能传 source 和已声明字段的值，
 * 不能指定文件路径，也不会读取/写入其它配置，避免变成任意文件编辑器。
 */
const PACKAGE_CONFIGS = {
  "npm:@dietrichgebert/ponytail": {
    label: "Ponytail 设置",
    configPath: join(homedir(), ".config", "ponytail", "config.json"),
    fields: [
      { key: "defaultMode", label: "默认模式", type: "enum", options: ["full", "lite", "ultra", "off"], defaultValue: "full", hint: "新会话启动时的模式；review 为会话内临时模式，不作为默认值。" },
      { key: "quietStartup", label: "静默启动提示", type: "bool", defaultValue: false, hint: "开启后不再弹「Ponytail loaded: full」这类启动通知，功能照常。" },
      { key: "hideStatus", label: "隐藏状态栏指示", type: "bool", defaultValue: false, hint: "开启后状态栏不再显示 ponytail 标识，功能照常。" },
    ],
  },
};

const ANSI_RE = /\u001b\[[0-9;]*m/g;
const stripAnsi = (s) => String(s || "").replace(ANSI_RE, "").trim();
const now = () => new Date().toISOString();
const entrySource = (entry) => (typeof entry === "string" ? entry : entry && typeof entry === "object" ? String(entry.source || "") : "");

function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^CODEBUDDY_|^BROKER|^WORKBUDDY_|^SANDBOX|^TOYBOX|SHIM|SAFE_DELETE|NODE_OPTIONS|BASH_ENV|ELECTRON_RUN_AS_NODE|DYLD_|^HTTPS?_PROXY$|^ALL_PROXY$/i.test(k)) delete env[k];
  }
  return env;
}

/** 包源白名单校验：只接受 npm: / git: / https: ，禁止 shell 字符与 userinfo */
export function validateSource(input) {
  const source = String(input || "").trim();
  if (!source || source.length > 300) throw Object.assign(new Error("包源不能为空且不能超过 300 字符"), { status: 400 });
  if (/[\s"'`<>$;&|\\{}[\]]/.test(source)) throw Object.assign(new Error("包源包含非法字符"), { status: 400 });
  const npmRest = /^npm:(.*)$/i.exec(source);
  if (npmRest) {
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[\w.~^><=|-]+)?$/i.test(npmRest[1]))
      throw Object.assign(new Error("npm 包源格式不正确，示例：npm:pi-web-access 或 npm:@scope/pkg@1.2.0"), { status: 400 });
    return source;
  }
  const gitRest = /^git:(.*)$/i.exec(source);
  if (gitRest) {
    const v = gitRest[1];
    if (!/^[a-z0-9.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+(?:@[\w./-]+)?$/i.test(v) &&
        !/^https:\/\/[a-z0-9.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+(?:\.git)?(?:@[\w./-]+)?$/i.test(v))
      throw Object.assign(new Error("git 包源格式不正确，示例：git:github.com/owner/repo@v1"), { status: 400 });
    return source;
  }
  if (/^https:\/\//i.test(source)) {
    if (!/^https:\/\/[a-z0-9.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+(?:\.git)?(?:@[\w./-]+)?$/i.test(source))
      throw Object.assign(new Error("URL 包源格式不正确（按 git 源处理）"), { status: 400 });
    return source;
  }
  throw Object.assign(new Error("仅支持 npm: / git: / https: 包源；本地目录请在 Pi 中手动安装"), { status: 400 });
}

function displayName(source) {
  const s = String(source || "");
  const rest = s.replace(/^(npm|git):/i, "").replace(/^https:\/\//i, "");
  const withoutRef = rest.split("@")[0];
  const parts = withoutRef.split("/").filter(Boolean);
  return parts[parts.length - 1] || s;
}

function sourceType(source) {
  if (/^npm:/i.test(source)) return "npm";
  if (/^git:/i.test(source)) return "git";
  if (/^https:/i.test(source)) return "url";
  return "local";
}

/** 从 pi list 文本里提取 source → installedPath */
function parseListPaths(text) {
  const map = new Map();
  const lines = stripAnsi(text).split("\n");
  let current = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    const src = /^  (\S.*?)(?: \(filtered\))?$/.exec(line);
    if (src) { current = src[1]; continue; }
    const path = /^    (\/[^ ]+)$/.exec(line);
    if (path && current) { map.set(current, path[1]); current = null; }
  }
  return map;
}

export function createPiPackageManager({ cliPath = "pi", settingsPath, adminDir }) {
  const statePath = join(adminDir, ".pi-packages-state.json");
  const auditFile = join(adminDir, "pi-packages-audit.jsonl");
  const targetSettings = settingsPath || join(homedir(), ".pi", "agent", "settings.json");

  const readJson = (file, fallback) => {
    try { return JSON.parse(readFileSync(file, "utf8")); } catch { return fallback; }
  };
  const readSettings = () => readJson(targetSettings, {});
  const readState = () => readJson(statePath, { disabled: {} });

  function backupSettings() {
    if (!existsSync(targetSettings)) return null;
    try {
      const dir = join(adminDir, ".backups", new Date().toISOString().replace(/[:.]/g, "-"));
      mkdirSync(dir, { recursive: true });
      const dest = join(dir, "pi-agent-settings.json");
      copyFileSync(targetSettings, dest);
      return dest;
    } catch { return null; }
  }

  function writeSettings(settings) {
    mkdirSync(dirname(targetSettings), { recursive: true });
    const tmp = `${targetSettings}.pi-admin-${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, targetSettings);
  }

  function writeState(state) {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  }

  function audit(action, source, ok, detail = "") {
    try {
      appendFileSync(auditFile, `${JSON.stringify({ at: now(), action, source, ok, detail: String(detail || "").slice(0, 800) })}\n`);
    } catch {}
  }

  /** 取某个包的白名单配置定义；不在白名单里直接拒绝，避免任意文件读写 */
  function configOf(source) {
    const src = String(source || "").trim();
    const def = PACKAGE_CONFIGS[src];
    if (!def) throw Object.assign(new Error("这个插件没有可管理的配置项"), { status: 400 });
    return { src, def };
  }

  function normalizeConfigValue(field, value) {
    if (field.type === "bool") {
      if (typeof value === "boolean") return value;
      if (value === "true" || value === 1 || value === "1") return true;
      if (value === "false" || value === 0 || value === "0" || value === "" || value === null || value === undefined) return false;
      throw Object.assign(new Error(`${field.label} 只能是 true / false`), { status: 400 });
    }
    if (field.type === "enum") {
      const v = String(value ?? "");
      if (!field.options.includes(v)) throw Object.assign(new Error(`${field.label} 只能是 ${field.options.join(" / ")}`), { status: 400 });
      return v;
    }
    throw Object.assign(new Error(`不支持的配置类型：${field.type}`), { status: 400 });
  }

  async function run(args, timeoutMs = 60000) {
    const isScript = cliPath && cliPath !== "pi" && /\.(js|mjs|cjs)$/i.test(cliPath);
    const cmd = isScript ? process.execPath : (cliPath || "pi");
    const argv = isScript ? [cliPath, ...args] : args;
    return await new Promise((resolve) => {
      let child;
      try {
        child = spawn(cmd, argv, { cwd: homedir(), env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] });
      } catch (e) {
        resolve({ code: -1, out: "", err: String(e && e.message || e) });
        return;
      }
      let out = "", err = "", killed = false;
      const timer = setTimeout(() => { killed = true; try { child.kill("SIGTERM"); } catch {} }, timeoutMs);
      child.stdout.on("data", (d) => { out += d.toString("utf8"); if (out.length > 200000) { out = out.slice(0, 200000); try { child.kill("SIGTERM"); } catch {} } });
      child.stderr.on("data", (d) => { err += d.toString("utf8"); if (err.length > 200000) err = err.slice(0, 200000); });
      child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out: stripAnsi(out).slice(0, 20000), err: String(e && e.message || e) }); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          code: killed ? -2 : code,
          out: stripAnsi(out).slice(0, 20000),
          err: stripAnsi(err).slice(0, 20000),
        });
      });
    });
  }

  function normalize(entries, paths, disabled) {
    const seen = new Set();
    const out = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
      const source = entrySource(entry);
      if (!source || seen.has(source)) continue;
      seen.add(source);
      const obj = typeof entry === "object" ? entry : {};
      const emptyFilters = ["extensions", "skills", "prompts", "themes"].every((k) => Array.isArray(obj[k]) && obj[k].length === 0);
      const filters = ["extensions", "skills", "prompts", "themes"]
        .filter((k) => Array.isArray(obj[k]) && obj[k].length)
        .map((k) => `${k}:${obj[k].length}`);
      out.push({
        source,
        name: displayName(source),
        type: sourceType(source),
        enabled: disabled[source] !== true && !emptyFilters,
        installedPath: paths.get(source) || "",
        installed: paths.size > 0 ? paths.has(source) : true,
        filters,
        autoload: obj.autoload !== false,
        configurable: !!PACKAGE_CONFIGS[source],
      });
    }
    // 禁用状态但配置里已移除的包也展示，避免「卸载后找不到」
    for (const source of Object.keys(disabled)) {
      if (seen.has(source)) continue;
      seen.add(source);
      out.push({ source, name: displayName(source), type: sourceType(source), enabled: false, installedPath: paths.get(source) || "", installed: false, filters: [], autoload: true, orphan: true, configurable: !!PACKAGE_CONFIGS[source] });
    }
    return out;
  }

  return {
    auditFile,
    settingsPath: targetSettings,

    async list() {
      const settings = readSettings();
      const state = readState();
      const res = await run(["list"], 12000);
      const paths = res.code === 0 ? parseListPaths(res.out) : new Map();
      return {
        ok: true,
        packages: normalize(settings.packages, paths, state.disabled || {}),
        cliAvailable: res.code === 0,
        warning: res.code === 0 ? "" : (res.err || res.out || "Pi CLI 不可用，安装路径未知").slice(0, 500),
        settingsPath: targetSettings,
        auditFile,
      };
    },

    async install(source) {
      const src = validateSource(source);
      const res = await run(["install", src], 240000);
      const ok = res.code === 0;
      const state = readState();
      if (ok) { if (state.disabled) delete state.disabled[src]; writeState(state); }
      audit("install", src, ok, ok ? res.out : `${res.err || ""}\n${res.out || ""}`.trim());
      const settings = readSettings();
      return { ok, output: (ok ? res.out : `${res.err || ""}\n${res.out || ""}`).trim().slice(0, 3000), packages: normalize(settings.packages, new Map(), (readState()).disabled || {}) };
    },

    async remove(source) {
      const src = validateSource(source);
      const settings = readSettings();
      const known = (settings.packages || []).some((p) => entrySource(p) === src);
      const state = readState();
      if (!known && !(state.disabled || {})[src])
        throw Object.assign(new Error("配置中没有这个包，未执行卸载"), { status: 400 });
      const res = await run(["remove", src], 180000);
      const ok = res.code === 0;
      if (ok && state.disabled) { delete state.disabled[src]; writeState(state); }
      audit("remove", src, ok, ok ? res.out : `${res.err || ""}\n${res.out || ""}`.trim());
      return { ok, output: (ok ? res.out : `${res.err || ""}\n${res.out || ""}`).trim().slice(0, 3000) };
    },

    async update(source) {
      const src = source ? validateSource(source) : "";
      const args = src ? ["update", src] : ["update", "--extensions"];
      const res = await run(args, 300000);
      const ok = res.code === 0;
      audit(src ? "update-one" : "update-all", src || "*", ok, ok ? res.out : `${res.err || ""}\n${res.out || ""}`.trim());
      return { ok, output: (ok ? res.out : `${res.err || ""}\n${res.out || ""}`).trim().slice(0, 3000) };
    },

    /** 读取插件配置：只返回白名单字段，缺失时用插件默认值补齐 */
    getConfig(source) {
      const { src, def } = configOf(source);
      const stored = readJson(def.configPath, {});
      const fields = def.fields.map((f) => {
        const raw = Object.prototype.hasOwnProperty.call(stored, f.key) ? stored[f.key] : f.defaultValue;
        let value = raw;
        try { value = normalizeConfigValue(f, raw); } catch { value = f.defaultValue; }
        return { ...f, value };
      });
      return { ok: true, source: src, label: def.label, fields, configPath: def.configPath, exists: existsSync(def.configPath) };
    },

    /** 保存插件配置：只写白名单字段，其余字段原样保留；写前备份并审计 */
    setConfig(source, values) {
      const { src, def } = configOf(source);
      if (!values || typeof values !== "object" || Array.isArray(values))
        throw Object.assign(new Error("配置内容格式不正确"), { status: 400 });
      const unknown = Object.keys(values).filter((k) => !def.fields.some((f) => f.key === k));
      if (unknown.length) throw Object.assign(new Error(`不允许修改字段：${unknown.join(", ")}`), { status: 400 });

      const stored = readJson(def.configPath, {});
      if (stored && typeof stored !== "object") throw Object.assign(new Error("现有配置文件格式异常，未做修改"), { status: 400 });
      const next = { ...(stored || {}) };
      const changed = [];
      for (const f of def.fields) {
        if (!Object.prototype.hasOwnProperty.call(values, f.key)) continue;
        const v = normalizeConfigValue(f, values[f.key]);
        if (next[f.key] !== v) changed.push(f.key);
        next[f.key] = v;
      }
      if (!changed.length) return { ok: true, source: src, changed: [], configPath: def.configPath, backup: "" };

      mkdirSync(dirname(def.configPath), { recursive: true });
      let backup = "";
      if (existsSync(def.configPath)) {
        try {
          const dir = join(adminDir, ".backups", new Date().toISOString().replace(/[:.]/g, "-"));
          mkdirSync(dir, { recursive: true });
          const dest = join(dir, "package-config.json");
          copyFileSync(def.configPath, dest);
          backup = dest;
        } catch {}
      }
      const tmp = `${def.configPath}.pi-admin-${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, def.configPath);
      audit("config", src, true, changed.join(","));
      return { ok: true, source: src, changed, configPath: def.configPath, backup };
    },

    async toggle(source, enabled) {
      const src = validateSource(source);
      const settings = readSettings();
      const list = Array.isArray(settings.packages) ? settings.packages : [];
      const idx = list.findIndex((p) => entrySource(p) === src);
      if (idx < 0) throw Object.assign(new Error("配置中没有这个包"), { status: 400 });
      const state = readState();
      state.disabled = state.disabled || {};
      const backup = backupSettings();
      let entry;
      if (!enabled) {
        state.disabled[src] = JSON.parse(JSON.stringify(list[idx]));
        entry = { source: src, extensions: [], skills: [], prompts: [], themes: [] };
      } else {
        entry = state.disabled[src] || src;
        delete state.disabled[src];
      }
      list[idx] = entry;
      settings.packages = list;
      writeSettings(settings);
      writeState(state);
      audit(enabled ? "enable" : "disable", src, true, backup || "");
      return { ok: true, entry, backup, output: enabled ? "已恢复全部资源加载" : "已停用全部资源（配置保留，不会执行卸载）" };
    },
  };
}
