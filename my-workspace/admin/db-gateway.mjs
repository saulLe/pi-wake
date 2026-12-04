#!/usr/bin/env node
/**
 * Pi Admin 数据库网关（独立模块）
 *
 * 设计目标：把"AI 自己连生产库"这件事收口到一个受控入口。
 *  - 凭据只存在服务端配置里，不进员工 prompt / 会话 / MCP 配置
 *  - 数据源必须逐条审核通过才能查询；配置一变自动回到待审
 *  - 只允许只读 SQL；生产库可配表白名单、行数上限、超时
 *  - 每次查询都落盘审计（谁 / 何时 / 哪个数据源 / 什么 SQL / 多少行）
 *
 *  Supported: sqlite (node:sqlite), clickhouse (HTTP), mysql / postgres (动态驱动，缺失时给安装提示)
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";

const DS_TYPES = ["sqlite", "clickhouse", "mysql", "postgres"];
const DS_ENVS = ["dev", "test", "prod"];
const DS_STATUS = ["pending", "approved", "rejected"];
const READONLY_HEADS = ["SELECT", "WITH", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"];
const WRITE_KEYWORDS = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|GRANT|REVOKE|EXEC|EXECUTE|CALL|ATTACH|DETACH|PRAGMA|COPY|MERGE|LOAD|SET|USE|VACUUM|REINDEX)\b/i;
// 只读查询里也不该出现的文件/命令类函数（不同方言）：防止用 SELECT 读服务器文件
const DANGEROUS_FUNCS = /\b(LOAD_FILE|INTO\s+OUTFILE|INTO\s+DUMPFILE|COPY\s+FROM|COPY\s+TO|PG_READ_FILE|PG_LS_DIR|READFILE|WRITEFILE|DBG_SOURCE|FILE)\s*\(/i;
const SECRET_NAME = ".db-gateway-secret.json";
const AUDIT_NAME = "db-query-audit.jsonl";

function nowIso() { return new Date().toISOString(); }
function readJsonSafe(file, fallback) {
  try {
    const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim();
    if (!raw) return fallback;
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch { return fallback; }
}
function writeJsonSafe(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}
function shortId(prefix) { return `${prefix}_${String(randomUUID()).replace(/-/g, "").slice(0, 10)}`; }
function clamp(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

/** 凭据展示时一律脱敏；数据库密码不进前端、不进审计、不进 prompt */
function maskConfig(ds) {
  if (!ds) return {};
  const cfg = { ...(ds.config || {}) };
  if (cfg.password) cfg.password = "••••••（已配置）";
  if (cfg.passwordRef) cfg.passwordRef = String(cfg.passwordRef);
  return cfg;
}
export function publicDataSource(ds) {
  if (!ds) return null;
  return {
    id: ds.id, name: ds.name, type: ds.type, env: ds.env,
    description: ds.description || "", status: ds.status,
    autoAllow: !!ds.autoAllow, notify: ds.notify !== false,
    notifySeconds: clamp(ds.notifySeconds, 1, 300, 10),
    whitelistTables: ds.whitelistTables || [],
    maxRows: ds.maxRows, timeoutMs: ds.timeoutMs,
    config: maskConfig(ds),
    review: ds.review || null,
    createdAt: ds.createdAt || "", updatedAt: ds.updatedAt || "",
  };
}

/** 连接指纹：用于识别"改了连接信息必须重审"，放行开关等审核属性不计入 */
function connFingerprint(type, config = {}) {
  const keys = type === "sqlite" ? ["file", "path"] : ["host", "port", "database", "user", "password", "passwordRef", "secure"];
  return `${type}|${keys.map((k) => String(config?.[k] ?? "")).join("|")}`;
}

/** 数据源配置：修改连接信息后自动回到待审，避免"改了配置绕过审核" */
function normalizeDataSource(input = {}, existing = null) {
  const now = nowIso();
  const type = DS_TYPES.includes(input.type) ? input.type : (existing?.type || "sqlite");
  const env = DS_ENVS.includes(input.env) ? input.env : (existing?.env || "dev");
  const cfgIn = input.config && typeof input.config === "object" ? input.config : {};
  const cfg = { ...(existing?.config || {}) };
  const CFG_KEYS = ["host", "port", "database", "user", "password", "passwordRef", "file", "secure", "path"];
  for (const k of CFG_KEYS) if (k in cfgIn && cfgIn[k] !== undefined && cfgIn[k] !== "") cfg[k] = cfgIn[k];

  // 连接信息是否变化：变化则重新审核
  const configChanged = existing ? (connFingerprint(type, cfg) !== connFingerprint(existing.type, existing.config) || env !== existing.env) : true;

  const whitelist = Array.isArray(input.whitelistTables)
    ? input.whitelistTables.map((t) => String(t).trim().replace(/^[\w]+\./, "")).filter(Boolean).slice(0, 200)
    : (existing?.whitelistTables || []);

  return {
    id: existing?.id || String(input.id || "").trim() || shortId("ds"),
    name: String(input.name || existing?.name || "未命名数据源").trim().slice(0, 80),
    description: String(input.description || existing?.description || "").slice(0, 300),
    type, env, config: cfg,
    status: configChanged ? "pending" : (DS_STATUS.includes(input.status) ? input.status : (existing?.status || "pending")),
    autoAllow: typeof input.autoAllow === "boolean" ? input.autoAllow : !!existing?.autoAllow,
    // 监控展示：顶层字段，不计入 connFingerprint，改它不会触发重新审核
    notify: typeof input.notify === "boolean" ? input.notify : (existing?.notify !== false),
    notifySeconds: clamp(input.notifySeconds, 1, 300, existing?.notifySeconds || 10),
    whitelistTables: whitelist,
    maxRows: clamp(input.maxRows, 1, 10000, existing?.maxRows || 1000),
    timeoutMs: clamp(input.timeoutMs, 1000, 120000, existing?.timeoutMs || 30000),
    review: configChanged ? null : (existing?.review || null),
    createdAt: existing?.createdAt || now, updatedAt: now,
  };
}

/** SQL 只读校验：先剥离注释与字符串字面量，再检查语句头、多语句、写关键词、表白名单 */
export function checkReadOnlySql(sql, ds = {}) {
  const raw = String(sql || "").trim();
  if (!raw) throw Object.assign(new Error("SQL 不能为空"), { status: 400, code: "EMPTY_SQL" });
  const stripped = raw.replace(/;\s*$/, "");
  if (stripped.includes(";"))
    throw Object.assign(new Error("禁止一次提交多条 SQL 语句"), { status: 400, code: "MULTI_STMT" });
  // 统一把「字符串字面量」替换成占位符：单引号用 '' 转义，双引号（SQLite/PG 也作标识符）按 "" 转义。
  // 这样 WHERE name = "DROP TABLE x" 这类合法查询不会被误判，也仍能从清洗后的 SQL 里识别真实语句结构。
  const cleaned = stripped
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""')
    .trim();
  const head = cleaned.split(/\s+/)[0]?.toUpperCase() || "";
  if (!READONLY_HEADS.includes(head))
    throw Object.assign(new Error(`只允许只读查询（${READONLY_HEADS.join(" / ")}），当前是 ${head || "空"}`), { status: 400, code: "NOT_READONLY" });
  if (DANGEROUS_FUNCS.test(cleaned) || /\bINTO\s+(OUTFILE|DUMPFILE)\b/i.test(cleaned))
    throw Object.assign(new Error("检测到读取/写入服务器文件的危险函数，已拒绝"), { status: 400, code: "DANGEROUS_FUNC" });
  if (head !== "EXPLAIN" && WRITE_KEYWORDS.test(cleaned))
    throw Object.assign(new Error("检测到写操作关键词，已拒绝"), { status: 400, code: "WRITE_KEYWORD" });

  const allow = ds.whitelistTables || [];
  if (allow.length && /^(SELECT|WITH|EXPLAIN)$/.test(head)) {
    const tables = [...cleaned.matchAll(/\b(?:FROM|JOIN|TABLE)\s+([`"[]?[\w.]+[`"\]]?)/gi)]
      .map((m) => m[1].replace(/[`"\[\]]/g, "").split(".").pop().toLowerCase())
      .filter((t) => t && t !== "dual");
    const allowed = allow.map((t) => String(t).toLowerCase());
    const bad = [...new Set(tables.filter((t) => !allowed.includes(t)))];
    if (bad.length)
      throw Object.assign(new Error(`表 ${bad.join("、")} 不在该数据源白名单内`), { status: 403, code: "TABLE_NOT_ALLOWED" });
  }
  return stripped;
}

/** 凭据解析：优先环境变量引用（passwordRef），避免明文写在配置里 */
function resolvePassword(cfg = {}) {
  if (cfg.passwordRef) {
    const v = process.env[String(cfg.passwordRef)];
    if (!v) throw new Error(`环境变量 ${cfg.passwordRef} 未设置，无法连接`);
    return v;
  }
  return cfg.password || "";
}

/** 连接错误脱敏：去掉密码与 URL basic-auth，保留 host/库名便于排查 */
function sanitizeConnError(message, cfg = {}) {
  let s = String(message || "").slice(0, 600);
  const secrets = [];
  if (cfg.password) secrets.push(String(cfg.password));
  if (cfg.passwordRef && process.env[String(cfg.passwordRef)]) secrets.push(String(process.env[String(cfg.passwordRef)]));
  for (const sec of secrets) if (sec.length >= 3) s = s.split(sec).join("***");
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/[^:/\s]+):[^@\s/]+@/gi, "$1:***@");
  return s;
}

/** 执行只读查询：sqlite 内置；clickhouse 走 HTTP；mysql/postgres 动态 import 驱动 */
async function runQuery(ds, sql, maxRows, timeoutMs) {
  const started = Date.now();
  const signal = AbortSignal.timeout(timeoutMs || 30000);
  let columns = [], rows = [], truncated = false;

  if (ds.type === "sqlite") {
    let DatabaseSync;
    try { ({ DatabaseSync } = await import("node:sqlite")); }
    catch { throw new Error("当前 Node 版本不支持内置 node:sqlite，请升级到 Node 22+"); }
    const file = ds.config?.file || ds.config?.path || "";
    if (!file) throw new Error("SQLite 数据源缺少文件路径");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const stmt = db.prepare(sql);
      columns = (stmt.columns() || []).map((c) => c.name || String(c));
      const all = stmt.all() || [];
      truncated = all.length > maxRows;
      rows = all.slice(0, maxRows).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, safeCell(v)])));
    } finally { db.close(); }
  } else if (ds.type === "clickhouse") {
    const base = String(ds.config?.host || "").replace(/\/$/, "");
    if (!/^https?:\/\//i.test(base)) throw new Error("ClickHouse 地址需以 http:// 或 https:// 开头");
    const url = new URL(base);
    url.searchParams.set("query", sql);
    url.searchParams.set("default_format", "JSON");
    url.searchParams.set("max_result_rows", String(maxRows + 1));
    const headers = { Accept: "application/json" };
    const user = ds.config?.user;
    if (user) {
      headers["X-ClickHouse-User"] = String(user);
      const pwd = resolvePassword(ds.config || {});
      if (pwd) headers["X-ClickHouse-Key"] = pwd;
    }
    const res = await fetch(url, { headers, signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`ClickHouse ${res.status}: ${text.slice(0, 300)}`);
    let data;
    try { data = JSON.parse(text); } catch { throw new Error(`ClickHouse 返回非 JSON: ${text.slice(0, 200)}`); }
    rows = (data.data || []).slice(0, maxRows).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, safeCell(v)])));
    truncated = (data.data || []).length > maxRows;
    columns = rows.length ? Object.keys(rows[0]) : (data.meta || []).map((m) => m.name);
  } else if (ds.type === "mysql") {
    let mysql;
    try { mysql = await import("mysql2/promise"); }
    catch { throw new Error("缺少 mysql2 驱动：请在 Pi 根目录执行 npm i mysql2（仅服务端使用，不进员工上下文）"); }
    const conn = await mysql.createConnection({
      host: ds.config?.host || "127.0.0.1", port: Number(ds.config?.port) || 3306,
      user: ds.config?.user || "", password: resolvePassword(ds.config || {}),
      database: ds.config?.database || "", connectTimeout: timeoutMs || 30000,
    });
    try {
      const [all, fields] = await conn.query(sql);
      columns = (fields || []).map((f) => f.name);
      truncated = Array.isArray(all) && all.length > maxRows;
      rows = (Array.isArray(all) ? all.slice(0, maxRows) : []).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, safeCell(v)])));
    } finally { await conn.end(); }
  } else if (ds.type === "postgres") {
    let pg;
    try { pg = await import("pg"); }
    catch { throw new Error("缺少 pg 驱动：请在 Pi 根目录执行 npm i pg（仅服务端使用，不进员工上下文）"); }
    const client = new pg.Client({
      host: ds.config?.host || "127.0.0.1", port: Number(ds.config?.port) || 5432,
      user: ds.config?.user || "", password: resolvePassword(ds.config || {}),
      database: ds.config?.database || "", connectionTimeoutMillis: timeoutMs || 30000,
    });
    await client.connect();
    try {
      const r = await client.query(sql);
      columns = (r.fields || []).map((f) => f.name);
      truncated = (r.rows || []).length > maxRows;
      rows = (r.rows || []).slice(0, maxRows).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, safeCell(v)])));
    } finally { await client.end(); }
  } else {
    throw new Error(`不支持的数据源类型：${ds.type}`);
  }
  return { columns, rows, rowCount: rows.length, truncated, durationMs: Date.now() - started };
}
/** 大对象/Buffer 不直接塞进 JSON，避免审计与响应膨胀 */
function safeCell(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return String(v);
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return `<binary ${v.length} bytes>`;
  if (typeof v === "object") return JSON.stringify(v)?.slice(0, 1000);
  if (typeof v === "string" && v.length > 10000) return `${v.slice(0, 10000)}…（已截断）`;
  return v;
}

export function createDbGateway({ orgDir, adminDir, onSqlEvent = null }) {
  const file = join(orgDir, "data-sources.json");
  const auditFile = join(adminDir, AUDIT_NAME);
  const secretFile = join(adminDir, SECRET_NAME);

  function listSources() {
    const all = readJsonSafe(file, []);
    return Array.isArray(all) ? all : [];
  }
  function saveSources(list) { writeJsonSafe(file, list); }
  function findSource(id) { return listSources().find((s) => s.id === id) || null; }

  function getSecret() {
    let s = readJsonSafe(secretFile, null);
    if (!s?.secret) { s = { secret: randomBytes(32).toString("hex"), createdAt: nowIso() }; writeJsonSafe(secretFile, s); }
    return String(s.secret);
  }
  function sign(payload) { return createHmac("sha256", getSecret()).update(payload).digest("hex").slice(0, 32); }
  function issueTaskToken(taskId, ttlMs = 10 * 60 * 1000) {
    const exp = Date.now() + clamp(ttlMs, 60000, 24 * 3600 * 1000, 600000);
    const payload = `${String(taskId)}:${exp}`;
    return `${payload}:${sign(payload)}`;
  }
  function verifyTaskToken(token) {
    const parts = String(token || "").split(":");
    if (parts.length !== 3) throw Object.assign(new Error("无效的数据库任务令牌"), { status: 401, code: "BAD_TOKEN" });
    const [taskId, exp, sig] = parts;
    if (!/^\d+$/.test(exp))
      throw Object.assign(new Error("无效的数据库任务令牌"), { status: 401, code: "BAD_TOKEN" });
    if (Date.now() > Number(exp))
      throw Object.assign(new Error("数据库任务令牌已过期，请重新派活"), { status: 401, code: "TOKEN_EXPIRED" });
    const expected = sign(`${taskId}:${exp}`);
    const a = Buffer.from(sig), b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b))
      throw Object.assign(new Error("数据库任务令牌校验失败"), { status: 401, code: "BAD_TOKEN" });
    return String(taskId);
  }

  function appendAudit(entry) {
    mkdirSync(dirname(auditFile), { recursive: true });
    appendFileSync(auditFile, `${JSON.stringify({ at: nowIso(), ...entry })}\n`, "utf8");
  }
  function listAudit(limit = 200) {
    if (!existsSync(auditFile)) return [];
    try {
      return readFileSync(auditFile, "utf8").split("\n").map((l) => l.trim()).filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean).slice(-clamp(limit, 1, 2000, 200)).reverse();
    } catch { return []; }
  }

  function addSource(input) {
    const list = listSources();
    const item = normalizeDataSource(input, null);
    if (list.some((s) => s.id === item.id)) throw Object.assign(new Error("数据源 ID 已存在"), { status: 409 });
    list.push(item); saveSources(list);
    return publicDataSource(item);
  }
  function updateSource(id, input) {
    const list = listSources();
    const idx = list.findIndex((s) => s.id === id);
    if (idx < 0) throw Object.assign(new Error("数据源不存在"), { status: 404 });
    const old = list[idx];
    const item = normalizeDataSource(input, old);
    item.id = id; item.createdAt = old.createdAt;
    // 放行开关只能在审核动作里改，普通编辑不能绕过审核
    item.autoAllow = !!old.autoAllow;
    // 连接/环境变更 → normalizeDataSource 已置 pending；未变更则保留原审核状态
    if (connFingerprint(item.type, item.config) === connFingerprint(old.type, old.config) && item.env === old.env)
      item.status = old.status;
    list[idx] = item; saveSources(list);
    return publicDataSource(item);
  }
  function reviewSource(id, decision, note = "", reviewer = "human", autoAllow) {
    const list = listSources();
    const idx = list.findIndex((s) => s.id === id);
    if (idx < 0) throw Object.assign(new Error("数据源不存在"), { status: 404 });
    if (!["approve", "reject"].includes(decision)) throw Object.assign(new Error("审核结果只能是 approve / reject"), { status: 400 });
    const item = list[idx];
    item.status = decision === "approve" ? "approved" : "rejected";
    if (typeof autoAllow === "boolean") item.autoAllow = autoAllow;
    item.review = { by: String(reviewer).slice(0, 40), at: nowIso(), note: String(note || "").slice(0, 300), decision, autoAllow: !!item.autoAllow };
    item.updatedAt = nowIso();
    list[idx] = item; saveSources(list);
    appendAudit({ event: "review", dataSourceId: id, name: item.name, env: item.env, decision, note: item.review.note, actor: reviewer });
    return publicDataSource(item);
  }
  function deleteSource(id) {
    const list = listSources();
    const next = list.filter((s) => s.id !== id);
    if (next.length === list.length) throw Object.assign(new Error("数据源不存在"), { status: 404 });
    saveSources(next);
    appendAudit({ event: "delete", dataSourceId: id, actor: "admin" });
    return { ok: true };
  }

  /** 执行查询：统一授权 + 只读校验 + 审计。token 由任务注入；无 token 视为管理端人工查询。 */
  async function query({ dataSourceId, sql, taskToken = "", autoAllow = false, actor = "admin", taskId = "" }) {
    const ds = findSource(String(dataSourceId || ""));
    if (!ds) throw Object.assign(new Error("数据源不存在"), { status: 404, code: "NO_SOURCE" });
    let realActor = actor;
    if (taskToken) {
      realActor = `task:${verifyTaskToken(taskToken)}`;
    }
    const sqlId = shortId("sql");
    const realTaskId = taskId || (realActor.startsWith("task:") ? realActor.slice(5) : "");
    const sqlText = String(sql || "").replace(/\s+/g, " ").slice(0, 300);
    const base = {
      type: "sql_event", sqlId, actor: realActor, taskId: realTaskId,
      dataSourceId: ds.id, dataSourceName: ds.name, env: ds.env, dbType: ds.type,
      notify: ds.notify !== false,
      notifySeconds: clamp(ds.notifySeconds, 1, 300, 10),
      sql: sqlText,
    };
    // 事件只带展示所需的脱敏字段，绝不带 config / password / 连接串
    const emit = (phase, extra = {}) => {
      if (typeof onSqlEvent === "function") {
        try { onSqlEvent({ ...base, phase, at: nowIso(), ...extra }); } catch {}
      }
    };

    if (ds.status !== "approved") {
      const msg = `数据源「${ds.name}」尚未审核通过（当前 ${ds.status}），禁止查询`;
      emit("rejected", { error: msg, durationMs: 0 });
      throw Object.assign(new Error(msg), { status: 403, code: "NOT_APPROVED" });
    }
    // 生产库：除了数据源审核，还要求显式 autoAllow（审核时勾选"自动放行"）
    if (ds.env === "prod" && !ds.autoAllow && !autoAllow) {
      const msg = "生产库需审核时勾选「查询自动放行」后才能查询";
      emit("rejected", { error: msg, durationMs: 0 });
      throw Object.assign(new Error(msg), { status: 403, code: "PROD_NOT_ALLOWED" });
    }
    let safeSql = "";
    let checkPassed = false; // 只读校验是否已通过：区分「安全拦截」与「执行失败」的关键标志
    const maxRows = clamp(ds.maxRows, 1, 10000, 1000);
    const timeoutMs = clamp(ds.timeoutMs, 1000, 120000, 30000);
    const started = Date.now();
    emit("start", { durationMs: 0 });
    try {
      // 校验失败（含越权/写操作尝试）同样要落盘审计，不能漏掉攻击痕迹
      safeSql = checkReadOnlySql(sql, ds);
      checkPassed = true; // 此后抛出的异常都来自连接/执行层，不是安全拦截
      const r = await runQuery(ds, safeSql, maxRows, timeoutMs);
      appendAudit({
        event: "query", dataSourceId: ds.id, name: ds.name, env: ds.env, type: ds.type,
        actor: realActor, taskId: realTaskId,
        sql: safeSql.slice(0, 1000), rowCount: r.rowCount, truncated: r.truncated,
        durationMs: r.durationMs, ok: true,
      });
      emit("done", { durationMs: r.durationMs, rowCount: r.rowCount });
      return { ...r, dataSourceId: ds.id, dataSourceName: ds.name, env: ds.env, readOnly: true };
    } catch (e) {
      const message = sanitizeConnError(e.message, ds.config || {});
      appendAudit({
        event: "query", dataSourceId: ds.id, name: ds.name, env: ds.env, type: ds.type,
        actor: realActor, taskId: realTaskId, sql: safeSql.slice(0, 1000), ok: false, error: message.slice(0, 500),
      });
      // 校验未通过 = 非法 SQL 被拦截（rejected）；校验通过后连接/语法/超时出错 = 执行失败（failed）。
      // 两者此前都发 rejected，导致合法的 SELECT 1 因连接失败被误报成「非法 SQL 已拦截」。
      emit(checkPassed ? "failed" : "rejected", { error: message.slice(0, 300), durationMs: Date.now() - started });
      throw e;
    }
  }

  /** 连接诊断：只跑固定 SELECT 1，不检查审核状态（配置后先验通再决定放行）；不取业务数据、不回传连接串 */
  async function testConnection(id) {
    const ds = findSource(String(id || ""));
    if (!ds) throw Object.assign(new Error("数据源不存在"), { status: 404, code: "NO_SOURCE" });
    const note = "连接测试（SELECT 1）";
    const started = Date.now();
    try {
      // 探针固定且不含任何用户 SQL；行数/超时收紧，避免诊断请求长期占用
      const r = await runQuery(ds, "SELECT 1", 1, Math.min(clamp(ds.timeoutMs, 1000, 120000, 30000), 15000));
      appendAudit({
        event: "test", dataSourceId: ds.id, name: ds.name, env: ds.env, type: ds.type,
        actor: "admin", note, ok: true, durationMs: r.durationMs,
      });
      return { ok: true, dataSourceId: ds.id, dataSourceName: ds.name, type: ds.type, env: ds.env, durationMs: r.durationMs, at: nowIso() };
    } catch (e) {
      const message = sanitizeConnError(e.message, ds.config || {});
      appendAudit({
        event: "test", dataSourceId: ds.id, name: ds.name, env: ds.env, type: ds.type,
        actor: "admin", note, ok: false, error: message.slice(0, 500), durationMs: Date.now() - started,
      });
      return { ok: false, dataSourceId: ds.id, dataSourceName: ds.name, type: ds.type, env: ds.env, error: message, durationMs: Date.now() - started, at: nowIso() };
    }
  }

  /** 给任务 prompt 用的数据源清单：只有 ID 与环境，绝不带连接信息 */
  function promptSources() {
    return listSources().filter((s) => s.status === "approved").map((s) => ({
      id: s.id, name: s.name, env: s.env, type: s.type,
      autoAllow: !!s.autoAllow, whitelistTables: s.whitelistTables || [],
    }));
  }

  /** 生成员工 Pi 子进程用的 MCP 配置：stdio 工具继承任务 token 环境变量 */
  function ensureMcpConfig(mcpServerPath, adminPort) {
    const dest = join(adminDir, ".pi-agent-runtime", "mcp.json");
    mkdirSync(dirname(dest), { recursive: true });
    let cfg = readJsonSafe(dest, {});
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) cfg = {};
    cfg.mcpServers = cfg.mcpServers && typeof cfg.mcpServers === "object" ? cfg.mcpServers : {};
    cfg.mcpServers["pi-db"] = {
      command: process.execPath,
      args: [mcpServerPath],
      env: { PI_ADMIN_DB_URL: `http://127.0.0.1:${Number(adminPort) || 8787}` },
      enabled: true,
      description: "Pi 数据库网关：只读查询已审核数据源（禁止直连数据库）",
    };
    writeJsonSafe(dest, cfg);
    return dest;
  }
  /** 兼容用户已有 mcp.json：把网关条目合并进去，不丢其它 server */
  function mergeUserMcpConfig(mcpServerPath, adminPort) {
    const userFile = join(adminDir, "mcp.json");
    const cfg = readJsonSafe(userFile, {});
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return null;
    if (!cfg.mcpServers || typeof cfg.mcpServers !== "object") return null;
    if (!cfg.mcpServers["pi-db"]) {
      cfg.mcpServers["pi-db"] = {
        command: process.execPath, args: [mcpServerPath],
        env: { PI_ADMIN_DB_URL: `http://127.0.0.1:${Number(adminPort) || 8787}` },
        enabled: true, description: "Pi 数据库网关",
      };
      writeJsonSafe(userFile, cfg);
    }
    return userFile;
  }

  function backupSourceFile() {
    if (!existsSync(file)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dest = join(adminDir, ".backups", stamp, "data-sources.json");
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(file, dest);
    return dest;
  }

  return {
    listSources: () => listSources().map(publicDataSource),
    findSource: (id) => publicDataSource(findSource(id)),
    addSource, updateSource, reviewSource, deleteSource, backupSourceFile,
    query, testConnection, checkReadOnlySql, promptSources,
    issueTaskToken, verifyTaskToken,
    listAudit, appendAudit,
    ensureMcpConfig, mergeUserMcpConfig,
    auditFile,
  };
}
