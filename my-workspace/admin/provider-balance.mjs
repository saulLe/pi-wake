/**
 * 厂商账户余额查询（只读代理）
 *
 * 设计要点：
 *  - 目前只支持 DeepSeek 官方 GET /user/balance，endpoint 固定，不接受前端传入 URL（防 SSRF）。
 *  - API Key 只在服务端内存里使用，不写日志、不落盘、不回传前端；错误详情里的 Key 会脱敏。
 *  - 60 秒短缓存避免频繁刷新；同一 Key 的缓存只存脱敏后的查询结果（缓存键是 Key 的哈希）。
 *  - 10 秒超时、响应体大小上限，失败返回结构化错误，不把原始报文抛给页面。
 */

import { createHash } from "node:crypto";

const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance";
const TIMEOUT_MS = 10000;
const MAX_BYTES = 16 * 1024;
const CACHE_TTL_MS = 60_000;

/** provider -> 短时缓存（键为 Key 的哈希，值里不含密钥） */
const balanceCache = new Map();

function withStatus(message, status, code = "") {
  return Object.assign(new Error(message), { status, code });
}

/** 解析配置里的 Key：支持 $环境变量；拒绝 !命令，避免代理被当成任意命令执行器 */
export function resolveBalanceKey(provider, raw) {
  if (String(provider || "") !== "deepseek")
    throw withStatus("目前只支持查询 DeepSeek 余额", 400, "UNSUPPORTED_PROVIDER");
  const s = String(raw ?? "").trim();
  if (!s) throw withStatus("未配置 DeepSeek API Key，请先在「模型与认证」中保存", 400, "NO_KEY");
  if (s.startsWith("!"))
    throw withStatus("不支持命令形式的 Key，请填写明文或 $环境变量", 400, "COMMAND_SECRET_BLOCKED");
  if (s.startsWith("$")) {
    const name = s.slice(1).trim();
    const v = process.env[name] || "";
    if (!v) throw withStatus(`环境变量 ${name} 未设置`, 400, "ENV_MISSING");
    return v;
  }
  return s;
}

function sanitizeError(text, secret) {
  let s = String(text || "");
  if (secret) s = s.split(secret).join("***");
  return s.replace(/[\r\n]+/g, " ").slice(0, 200);
}

/**
 * 查询余额。
 * @returns {{ok:true, provider:string, available:boolean, currency:string, total:string, granted:string, toppedUp:string, at:number, latencyMs:number, cached:boolean}}
 */
export async function fetchProviderBalance({ provider = "deepseek", apiKey = "", force = false } = {}) {
  const key = resolveBalanceKey(provider, apiKey);
  const cacheKey = createHash("sha256").update(key).digest("hex").slice(0, 16);
  const hit = balanceCache.get(cacheKey);
  if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS)
    return { ...hit.value, cached: true };

  const started = Date.now();
  let res;
  try {
    res = await fetch(DEEPSEEK_BALANCE_URL, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error",
    });
  } catch (e) {
    throw withStatus(`请求 DeepSeek 余额接口失败：${sanitizeError(e?.message, key)}`, 502, "NETWORK");
  }

  const text = await res.text().catch(() => "");
  if (text.length > MAX_BYTES)
    throw withStatus("DeepSeek 余额接口响应过长", 502, "TOO_LARGE");
  let payload = null;
  try { payload = JSON.parse(text); } catch { /* 下面统一处理 */ }
  if (!payload || typeof payload !== "object")
    throw withStatus("DeepSeek 余额接口返回格式异常", 502, "BAD_JSON");

  if (!res.ok) {
    const msg = payload?.error?.message || payload?.message || `HTTP ${res.status}`;
    const status = res.status === 401 || res.status === 403 ? 401 : 502;
    throw withStatus(`DeepSeek 余额查询失败：${sanitizeError(msg, key)}`, status, "API_ERROR");
  }

  const list = Array.isArray(payload.balance_infos) ? payload.balance_infos : [];
  const info = list.find((x) => String(x?.currency || "").toUpperCase() === "CNY") || list[0];
  if (!info) throw withStatus("DeepSeek 余额接口未返回余额信息", 502, "SHAPE");

  const value = {
    ok: true,
    provider: "deepseek",
    available: !!payload.is_available,
    currency: String(info.currency || "CNY").toUpperCase(),
    total: String(info.total_balance ?? "—"),
    granted: String(info.granted_balance ?? "—"),
    toppedUp: String(info.topped_up_balance ?? "—"),
    at: Date.now(),
    latencyMs: Date.now() - started,
    cached: false,
  };
  balanceCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

/** 仅供测试/配置轮换后清理缓存 */
export function clearBalanceCache() {
  balanceCache.clear();
}
