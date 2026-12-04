#!/usr/bin/env node
/**
 * Pi 数据库网关 MCP server（stdio）
 *
 * Pi 子进程（普通聊天会话 / 派发任务会话）通过 mcp__pi-db__db_query /
 * db_list_sources 调用管理端网关。工具本身不持有任何数据库凭据，只转发
 * SQL 到管理端受控接口；审核、白名单、只读限制和审计全在服务端。
 *
 * 环境变量：
 *   PI_ADMIN_DB_URL（默认 http://127.0.0.1:8787）
 *   PI_ADMIN_DB_TOKEN（可选，任务令牌；有则审计为 task:xxx）
 *   PI_ADMIN_DB_ACTOR（无令牌时的审计身份，默认 chat）
 */
const BASE = String(process.env.PI_ADMIN_DB_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const TOKEN = String(process.env.PI_ADMIN_DB_TOKEN || "");
const ACTOR = String(process.env.PI_ADMIN_DB_ACTOR || "chat").trim() || "chat";

const TOOLS = [
  {
    name: "db_list_sources",
    description: "列出当前任务可用的已审核数据源（只有数据源 ID、名称、环境、类型，不含连接信息）。查库前先调用它确认 dataSourceId。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "db_query",
    description: "通过 Pi 数据库网关执行一条只读 SQL。禁止 INSERT/UPDATE/DELETE/DDL、禁止多条语句；生产库仅允许白名单表。结果最多 1000 行，超出会标记 truncated。凭据由管理端持有，工具不会返回连接串。",
    inputSchema: {
      type: "object",
      properties: {
        dataSourceId: { type: "string", description: "数据源 ID，先通过 db_list_sources 获取" },
        sql: { type: "string", description: "单条只读 SQL，例如 SELECT id, name FROM orders LIMIT 20" },
      },
      required: ["dataSourceId", "sql"],
      additionalProperties: false,
    },
  },
];

let seq = 0;
function send(obj) { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: seq++, ...obj })}\n`); }
function notify(obj) { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`); }

async function callAdmin(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, unlocked: true }),
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`网关返回非 JSON (${res.status}): ${text.slice(0, 200)}`); }
  if (!res.ok || data.ok === false) throw new Error(data.error || data.message || `网关错误 ${res.status}`);
  return data;
}

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

async function handleToolsCall(params = {}) {
  const name = String(params.name || "");
  const args = params.arguments || {};
  try {
    if (name === "db_list_sources") {
      const data = await callAdmin("/api/db/sources", { taskToken: TOKEN, actor: ACTOR });
      const list = data.sources || [];
      if (!list.length) return textResult("当前没有已审核可用的数据源。请联系管理员在「数据源管理」里添加并审核。" );
      return textResult(list.map((s) => `- ${s.id} · ${s.name} · ${s.env} · ${s.type}${s.whitelistTables?.length ? ` · 白名单表: ${s.whitelistTables.join(", ")}` : ""}`).join("\n"));
    }
    if (name === "db_query") {
      const dataSourceId = String(args.dataSourceId || "").trim();
      const sql = String(args.sql || "").trim();
      if (!dataSourceId || !sql) return textResult("缺少 dataSourceId 或 sql", true);
      const data = await callAdmin("/api/db/query", { dataSourceId, sql, taskToken: TOKEN, actor: ACTOR });
      const head = `数据源：${data.dataSourceName}（${data.env}） · ${data.rowCount} 行${data.truncated ? "（已截断）" : ""} · 耗时 ${data.durationMs}ms`;
      const table = data.rows?.length
        ? `\n列：${(data.columns || []).join(" | ")}\n${data.rows.map((r) => JSON.stringify(r)).join("\n")}`
        : "\n（无结果）";
      return textResult(`${head}${table}\n\n说明：这是只读查询结果，请在结论中说明数据来源与行数，不要把连接信息写进产物。`);
    }
    return textResult(`未知工具：${name}`, true);
  } catch (e) {
    return textResult(`查询失败：${e.message}`, true);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const id = msg.id;
    const method = String(msg.method || "");
    if (method === "initialize") {
      send({ id, result: { protocolVersion: String(msg.params?.protocolVersion || "2024-11-05"), capabilities: { tools: {} }, serverInfo: { name: "pi-db-gateway", version: "1.0.0" } } });
    } else if (method === "notifications/initialized" || method === "initialized") {
      // no reply
    } else if (method === "tools/list") {
      send({ id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      handleToolsCall(msg.params || {}).then((result) => send({ id, result })).catch((e) => send({ id, result: textResult(`工具执行失败：${e.message}`, true) }));
    } else if (method === "ping") {
      send({ id, result: {} });
    } else if (id !== undefined) {
      send({ id, result: {} });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
notify({ method: "notifications/tools/list_changed", params: {} });
