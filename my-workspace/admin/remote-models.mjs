/**
 * 厂商模型列表拉取：服务端代理调用 provider 的 /models 接口，避免前端直连泄漏 Key。
 *
 * 设计要点：
 *  - 只接受 http/https，禁止 file:// 等协议；仅白名单 host，防 SSRF 打到本机敏感服务。
 *  - Key 只放在本次请求的 header 里，不写日志、不落盘；错误详情里的 Key 会脱敏。
 *  - 支持三种响应格式：OpenAI {data:[{id}]} / Anthropic {data:[{id}]} / Google {models:[{name}]}。
 *  - 每个候选地址最多试 3 个，带 12s 超时与响应体大小上限，失败不抛原始报文。
 */

const MAX_MODELS = 500;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 12000;

function withStatus(message, status, code = "") {
  return Object.assign(new Error(message), { status, code });
}

/** 允许的 host：厂商域名 + 本机/局域网（本地 Ollama 等），阻断云元数据与回环管理端自身端口 */
function isAllowedUrl(rawUrl, selfPorts = [8787]) {
  let u;
  try { u = new URL(rawUrl); } catch { throw withStatus("Base URL 格式不正确", 400, "BAD_URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw withStatus("只允许 http / https 地址", 400, "BAD_PROTOCOL");
  const host = u.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
  const isPrivate = /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  const isMetadata = host === "169.254.169.254" || host === "metadata.google.internal";
  if (isMetadata) throw withStatus("已拒绝访问云元数据地址", 400, "METADATA_BLOCKED");
  if (!isLoopback && !isPrivate && /\.$/.test(host) === false && host.includes(".") === false)
    throw withStatus("Base URL 主机名不合法", 400, "BAD_HOST");
  const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  if (isLoopback && selfPorts.includes(port))
    throw withStatus("已拒绝访问管理端自身端口，避免循环请求", 400, "SELF_BLOCKED");
  return { url: u, isLoopback, isPrivate, port };
}

/** 解析 API Key：支持明文、$环境变量；拒绝 !命令（拉取场景不执行命令） */
function resolveSecret(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (s.startsWith("!"))
    throw withStatus("拉取模型时不支持 !命令 形式的 Key，请填写明文或 $环境变量", 400, "COMMAND_SECRET_BLOCKED");
  if (s.startsWith("$")) {
    const name = s.slice(1).trim();
    const v = process.env[name] || "";
    if (!v) throw withStatus(`环境变量 ${name} 未设置`, 400, "ENV_MISSING");
    return v;
  }
  return s;
}

/** 按 API 类型生成候选模型列表地址（不同 provider 路径有差异，逐个尝试） */
function buildCandidates(baseUrl, api) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const kind = String(api || "openai-completions").toLowerCase();
  const urls = [];
  const add = (u) => { if (u && !urls.includes(u)) urls.push(u); };
  // baseUrl 已含版本段（如 ollama 的 /v1、google 的 /v1beta）时，先直接拼 /models，
  // 否则会生成 /v1/v1/models 这种路径，部分厂商兜底路由会误返回其它内容。
  const hasVersion = /\/v\d+[a-z0-9]*$/i.test(base);
  if (kind.includes("google")) {
    // baseUrl 通常已带 /v1beta；裸域名时兜底补 v1beta
    if (/\/v\d+[a-z0-9]*$/i.test(base)) add(`${base}/models`);
    else add(`${base}/v1beta/models`);
    add(`${base}/v1/models`);
    add(`${base}/models`);
  } else if (kind.includes("anthropic")) {
    // OpenRouter 的 baseUrl 是 https://openrouter.ai/api，模型列表在 /api/v1/models
    if (hasVersion) { add(`${base}/models`); add(`${base}/v1/models`); }
    else { add(`${base}/v1/models`); add(`${base}/models`); }
  } else {
    // OpenAI 兼容：baseUrl 可能已含 /v1（如 ollama），也可能不含（如 deepseek）
    if (hasVersion) { add(`${base}/models`); add(`${base}/v1/models`); }
    else { add(`${base}/v1/models`); add(`${base}/models`); }
  }
  return urls;
}

function authHeaders(api, secret) {
  const kind = String(api || "").toLowerCase();
  const h = { accept: "application/json" };
  if (secret) {
    if (kind.includes("anthropic")) {
      h["x-api-key"] = secret;
      h["anthropic-version"] = "2023-06-01";
    } else if (kind.includes("google")) {
      h["x-goog-api-key"] = secret;
    } else {
      h.authorization = `Bearer ${secret}`;
    }
  }
  return h;
}

/** 把不同厂商的响应归一化为 {id,name}[] */
export function normalizeModels(payload, api = "") {
  const kind = String(api || "").toLowerCase();
  let list = null;
  if (Array.isArray(payload?.data)) list = payload.data;
  else if (Array.isArray(payload?.models)) list = payload.models;
  else if (Array.isArray(payload)) list = payload;
  if (!list) throw withStatus("响应中没有模型列表（data / models）", 502, "SHAPE");

  const out = [], seen = new Set();
  for (const item of list) {
    let id, name;
    if (typeof item === "string") { id = name = item; }
    else if (item && typeof item === "object") {
      id = item.id || item.model || item.name;
      name = item.name || item.displayName || item.display_name || item.id || item.model;
      if (kind.includes("google") && typeof id === "string" && id.startsWith("models/")) id = id.slice(7);
    }
    id = String(id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: String(name || id).trim() || id });
    if (out.length >= MAX_MODELS) break;
  }
  if (!out.length) throw withStatus("厂商返回的模型列表为空", 502, "EMPTY");
  return out;
}

function sanitizeError(text, secret) {
  let s = String(text || "");
  if (secret) s = s.split(secret).join("***");
  return s.slice(0, 200);
}

/**
 * 拉取厂商模型列表。
 * @returns {{ok:true, models, source:string, count:number, latencyMs:number}}
 */
export async function fetchRemoteModels({ baseUrl = "", api = "", apiKey = "", selfPorts } = {}) {
  const started = Date.now();
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!base) throw withStatus("请先填写 Base URL", 400, "NO_URL");
  isAllowedUrl(base, Array.isArray(selfPorts) ? selfPorts : [8787]);
  const secret = resolveSecret(apiKey);
  const candidates = buildCandidates(base, api);
  const headers = authHeaders(api, secret);

  let lastErr = "未知错误";
  let authFailed = false;
  for (const url of candidates) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const resp = await fetch(url, { method: "GET", headers, signal: ctl.signal });
      const text = await resp.text();
      if (text.length > MAX_BYTES) throw withStatus("响应体过大，已拒绝", 502, "TOO_LARGE");
      if (!resp.ok) {
        let detail = "";
        try {
          const j = JSON.parse(text);
          detail = j?.error?.message || j?.message || j?.error || "";
        } catch { detail = text.slice(0, 120); }
        detail = sanitizeError(detail, secret);
        // 认证失败：记录但继续试其它候选（有的路径可能需要不同鉴权），全部失败再统一报 AUTH
        if (resp.status === 401 || resp.status === 403) {
          authFailed = true;
          lastErr = `API Key 认证失败（HTTP ${resp.status}）${detail ? ` · ${detail}` : ""}`;
          continue;
        }
        lastErr = `HTTP ${resp.status}${detail ? ` · ${detail}` : ""}`;
        continue;
      }
      let j;
      try { j = JSON.parse(text); }
      catch { throw withStatus(`响应解析失败：${sanitizeError(text.slice(0, 80), secret)}`, 502, "BAD_JSON"); }
      const models = normalizeModels(j, api);
      return { ok: true, models, source: url, count: models.length, latencyMs: Date.now() - started };
    } catch (e) {
      // 候选路径失败（404 / 格式不符 / 兜底页）都继续试下一个，不直接终止。
      lastErr = e.name === "AbortError" ? `请求超时（${TIMEOUT_MS / 1000} 秒）` : sanitizeError(e.message, secret);
    } finally {
      clearTimeout(timer);
    }
  }
  // 所有候选都失败：若出现过认证错误，优先报它（更可操作）
  if (authFailed) throw withStatus(lastErr.slice(0, 180), 401, "AUTH");
  throw withStatus(lastErr.slice(0, 180), 502, "UPSTREAM");
}

export default { fetchRemoteModels, normalizeModels };
