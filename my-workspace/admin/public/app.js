// Pi Admin — 前端交互
let unlocked = true; // 编辑锁已禁用：默认可直接修改
let currentResourceFilter = "all";
let resourcesCache = [];
let builtinProviders = [];
let orgData = null;
let employeesCache = [];
let currentEmployeeFilter = "all";
let editingEmployeeId = "";
let editingDepartmentId = "";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Pi 扩展（如 ponytail）会把终端 ANSI 彩色字符串塞进 setStatus/setWidget；Web 端必须先剥掉，否则显示成方框乱码
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-_])/g;
function stripAnsi(s) {
  return String(s ?? "")
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

// ---------- 富文本渲染（纯前端 Markdown 子集，零 token）----------
// 先把原文整体转义，再在转义后的文本上做安全替换，杜绝 XSS。
function richInline(text) {
  let s = esc(text);
  // 行内代码 `code`
  s = s.replace(/`([^`\n]+)`/g, '<code class="rt-code">$1</code>');
  // @提及 @name（中文/字母数字/下划线/短横线），支持已有 employees 名字高亮
  s = s.replace(/@([\u4e00-\u9fa5A-Za-z0-9_-]{1,40})/g, '<span class="rt-mention">@$1</span>');
  // 粗体 **text**
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong class="rt-strong">$1</strong>');
  return s;
}
/** 表格行：| a | b |；分隔行：| --- | :---: | */
const rtIsTableRow = (line) => /^\s*\|/.test(line) && (line.match(/\|/g) || []).length >= 2;
const rtIsTableSep = (line) => /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && /-{2,}/.test(line);

function richText(text) {
  const raw = String(text ?? "");
  if (!raw.trim()) return "";
  const lines = raw.split("\n");
  const out = [];
  let listBuf = [];
  let listType = "";
  let gapPending = false; // 连续空行只留一个间隔，首尾空行不产生间隔
  const emitGap = () => {
    if (gapPending && out.length) out.push('<div class="rt-gap"></div>');
    gapPending = false;
  };
  const flushList = () => {
    if (!listBuf.length) return;
    const tag = listType === "ol" ? "ol" : "ul";
    out.push(`<${tag} class="rt-list">${listBuf.map((x) => `<li>${x}</li>`).join("")}</${tag}>`);
    listBuf = []; listType = "";
  };

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].replace(/\s+$/, "");

    // 围栏代码块：```lang … ```
    if (/^\s*```/.test(t)) {
      flushList(); emitGap();
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { code.push(lines[i]); i++; }
      out.push(`<pre class="rt-pre"><code>${esc(code.join("\n"))}</code></pre>`);
      continue;
    }

    // 表格：表头行 + 分隔行 + 若干数据行
    if (rtIsTableRow(t) && i + 1 < lines.length && rtIsTableSep(lines[i + 1])) {
      flushList(); emitGap();
      const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const heads = cells(t);
      i += 2; // 跳过分隔行
      const rows = [];
      while (i < lines.length && rtIsTableRow(lines[i])) { rows.push(cells(lines[i])); i++; }
      i--; // 回退一格给外层 for 的 i++
      const headHtml = heads.map((h) => `<th>${richInline(h)}</th>`).join("");
      const bodyHtml = rows.map((r) => `<tr>${r.map((c) => `<td>${richInline(c)}</td>`).join("")}</tr>`).join("");
      out.push(`<div class="rt-table-wrap"><table class="rt-table"><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`);
      continue;
    }

    // 空行：挂起，遇到下一段内容时统一输出一个间隔
    if (!t.trim()) { flushList(); gapPending = true; continue; }
    emitGap();

    // 水平线 --- / *** / ___
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(t)) { flushList(); out.push('<div class="rt-hr"></div>'); continue; }

    // 标题：# / ## / ###（结尾的 ## 也去掉）
    const h = t.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (h) { flushList(); out.push(`<div class="rt-h rt-h${h[1].length}">${richInline(h[2])}</div>`); continue; }

    // 引用：> text（连续行合并）
    if (/^\s*>\s?/.test(t)) {
      flushList();
      const quote = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { quote.push(lines[i].replace(/^\s*>\s?/, "")); i++; }
      i--;
      out.push(`<blockquote class="rt-quote">${quote.map((q) => richInline(q)).join("<br>")}</blockquote>`);
      continue;
    }

    // 无序列表：- / * / • 开头
    const ul = t.match(/^\s*[-*•]\s+(.+)$/);
    if (ul) { if (listType && listType !== "ul") flushList(); listType = "ul"; listBuf.push(richInline(ul[1])); continue; }
    // 有序列表：1. / 1) 开头
    const ol = t.match(/^\s*\d+[.)、]\s+(.+)$/);
    if (ol) { if (listType && listType !== "ol") flushList(); listType = "ol"; listBuf.push(richInline(ol[1])); continue; }
    flushList();
    // 结论/重点行：整行加粗或以"结论/总结/最终"开头 → 强调块
    const isKey = /^\s*(\*\*.{0,80}\*\*\s*$|(结论|总结|最终状态|关键|注意|重要)[:：])/.test(t);
    out.push(`<p class="rt-p${isKey ? " rt-key" : ""}">${richInline(t)}</p>`);
  }
  flushList();
  return out.join("");
}
/** 长回复折叠：字符数超过阈值时默认收起，点「展开全文」查看细节 */
function richMessage(text, opts = {}) {
  const raw = String(text ?? "");
  const html = richText(raw);
  if (!html) return "";
  const threshold = opts.threshold || 900;
  const id = `rm-${Math.random().toString(36).slice(2, 9)}`;
  if (raw.length <= threshold) return `<div class="rt-body">${html}</div>`;
  // 模板必须单行：气泡在 pre-wrap 下（流式结束前未加 rt-rendered）时，
  // HTML 里的换行/缩进会被当成正文渲染成顶部空行。
  return `<div class="rt-collapsible" data-rm="${id}"><div class="rt-body rt-clamped">${html}</div><button type="button" class="rt-expand" onclick="rtToggleExpand(this)">展开全文 ▾</button></div>`;
}
function rtToggleExpand(btn) {
  const body = btn.previousElementSibling;
  const on = body.classList.toggle("rt-clamped");
  btn.textContent = on ? "展开全文 ▾" : "收起 ▴";
}
/** 精简总结：展开/收起被隐藏的原文。按钮在摘要卡片内，原文是卡片所在 body 下的 .chat-msg-text/.gc-msg-text */
function rtToggleOrig(btn) {
  const card = btn.closest(".rt-summary");
  const body = card?.parentElement;
  const orig = body?.querySelector(".chat-msg-text, .gc-msg-text");
  if (!orig) return;
  const hidden = orig.classList.toggle("rt-orig-hidden");
  btn.textContent = hidden ? "展开原文 ▾" : "收起原文 ▴";
  btn.classList.toggle("expanded", !hidden);
}

// 会话级「精简总结」开关：按会话文件持久化，默认关闭；额外调用模型，需用户主动开启
const SUMMARY_KEY = "pi-admin-chat-summary";
// 精简总结使用哪个模型：全局偏好（会话中心 + 群聊共用）。
// 值 ""（默认）= 跟随聊天模型（群聊无单一聊天模型，回退服务端默认）；"provider|modelId" = 指定模型。
const SUMMARY_MODEL_KEY = "pi-admin-summary-model";
function summaryModelPref() {
  try { return localStorage.getItem(SUMMARY_MODEL_KEY) || ""; } catch { return ""; }
}
function summaryModelParts() {
  const v = summaryModelPref();
  return v.includes("|") ? v.split("|") : ["", ""];
}
/** 精简总结的模型参数：跟随聊天模型时传当前会话模型；指定模型时传固定模型；都没有则不传（服务端回退默认） */
function summaryModelParams() {
  const [provider, modelId] = summaryModelParts();
  if (provider && modelId) return { provider, modelId };
  return null;
}
/** 设置页下拉切换全局精简总结模型：立即生效，所有会话/群聊共用 */
function summaryGlobalModelChange() {
  const sel = $("#summaryGlobalModel");
  if (!sel) return;
  const v = sel.value;
  try { localStorage.setItem(SUMMARY_MODEL_KEY, v); } catch {}
  const hint = $("#summaryModelHint");
  if (hint) hint.textContent = v ? `当前：指定模型 ${v.replace("|", " / ")}` : "当前：跟随聊天模型";
  toast(v ? `精简总结已全局设为：${v.replace("|", " / ")}` : "精简总结已全局设为跟随聊天模型", "ok");
}
/** 加载设置页「精简总结全局模型」下拉（跟随聊天模型 + 所有已配置模型） */
let summaryModelsCache = null;
async function loadSummaryGlobalModel() {
  const sel = $("#summaryGlobalModel");
  if (!sel) return;
  if (!summaryModelsCache) {
    try { summaryModelsCache = await api("/api/models/configured"); } catch { summaryModelsCache = { providers: [] }; }
  }
  const opts = (summaryModelsCache.providers || []).map((p) =>
    `<optgroup label="${esc(p.label)}">${(p.models || []).map((m) =>
      `<option value="${esc(p.id)}|${esc(m.id)}" title="${esc(m.id)}">${esc(m.name || m.id)}</option>`).join("")}</optgroup>`).join("");
  sel.innerHTML = `<option value="">跟随聊天模型</option>${opts}`;
  const cur = summaryModelPref();
  // 指定模型若已从配置移除，仍保留一项避免偏好丢失
  if (cur && ![...sel.options].some((o) => o.value === cur)) {
    sel.insertAdjacentHTML("beforeend", `<option value="${esc(cur)}">${esc(cur.replace("|", " / "))}（已移除）</option>`);
  }
  sel.value = cur;
  const hint = $("#summaryModelHint");
  if (hint) hint.textContent = cur ? `当前：指定模型 ${cur.replace("|", " / ")}` : "当前：跟随聊天模型";
}
function summaryEnabled(file) {
  try { return !!(JSON.parse(localStorage.getItem(SUMMARY_KEY) || "{}")[file]); } catch { return false; }
}

// 精简结论缓存：存服务端 org/summaries.json，刷新后回填，避免重复调用 LLM。
// 不进 Pi 会话文件、不进入模型上下文；前端只保留一份只读镜像供渲染查表。
let summaryCache = {};
let summaryCacheLoaded = false;
async function summaryCacheEnsure() {
  if (summaryCacheLoaded) return summaryCache;
  try {
    const r = await api("/api/chat/summaries");
    summaryCache = r?.items && typeof r.items === "object" ? r.items : {};
  } catch { summaryCache = {}; }
  summaryCacheLoaded = true;
  return summaryCache;
}
function summaryCacheGet(id) {
  if (!id) return null;
  const hit = summaryCache[String(id)];
  return hit && typeof hit.summary === "string" ? hit : null;
}
async function summaryCachePut(id, summary, costCny, model, scope) {
  if (!id || !summary) return;
  const entry = { summary: String(summary).slice(0, 8000), cost: Number(costCny) || 0, model: String(model || ""), scope: String(scope || ""), at: Date.now() };
  summaryCache[String(id)] = entry; // 立即更新镜像，同会话内再次渲染即可命中
  try { await api("/api/chat/summaries", { method: "POST", body: JSON.stringify({ key: id, ...entry }) }); } catch {}
}
/** 正文指纹：给尚无会话 ID 的实时消息一个稳定 key，刷新后历史渲染也能命中 */
function summaryTextKey(scope, text) {
  const s = String(text || "").trim();
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (((h << 5) + h) ^ s.charCodeAt(i)) >>> 0;
  return `${scope}:${s.length}:${h.toString(36)}`;
}
/** 会话消息的摘要 key：统一用「会话文件 + 正文指纹」，实时与历史渲染命中同一份 */
function chatSummaryKey(text) {
  return summaryTextKey(`chat:${chatFile || ""}`, text);
}
function chatToggleSummary() {
  const on = $("#chatSummaryToggle")?.checked;
  if (!chatFile) { toast("请先打开一条会话", "err"); if ($("#chatSummaryToggle")) $("#chatSummaryToggle").checked = false; return; }
  try {
    const all = JSON.parse(localStorage.getItem(SUMMARY_KEY) || "{}");
    if (on) all[chatFile] = true; else delete all[chatFile];
    localStorage.setItem(SUMMARY_KEY, JSON.stringify(all));
  } catch {}
  toast(on ? "已开启精简总结：后续每条回复会额外调用模型生成结论（消耗 token）" : "已关闭精简总结", on ? "ok" : "info");
}
function syncSummaryToggle() {
  const el = $("#chatSummaryToggle");
  if (el && chatFile) el.checked = summaryEnabled(chatFile);
}

/**
 * 把一份已有精简结论注入消息气泡（生成完成与刷新回填共用）。
 * textSel 区分会话(.chat-msg-text)与群聊(.gc-msg-text)；cached=true 时标签显示「已存」。
 */
function injectSummaryCard(bubble, entry, textSel, cached = false) {
  if (!bubble) return null;
  const body = bubble.querySelector(".chat-msg-body, .gc-msg-body");
  if (!body) return null;
  // 重新注入：移除已有卡片并恢复原文，避免重复堆叠
  const old = body.querySelector(".rt-summary");
  if (old) old.remove();
  const orig = body.querySelector(textSel);
  if (orig) orig.classList.remove("rt-orig-hidden");
  const card = document.createElement("div");
  card.className = "rt-summary" + (textSel === ".gc-msg-text" ? " gc-summary" : "");
  const cost = entry.cost ? ` · ${fmtCost(entry.cost)}` : "";
  card.innerHTML = `<div class="rt-summary-head">${icon("sparkle")}<span>精简结论</span><span class="rt-summary-tag">${cached ? "已存" : "AI 精简"}${cost}</span></div><div class="rt-summary-body">${richText(entry.summary || "（无结果）")}</div><button type="button" class="rt-orig-btn" onclick="rtToggleOrig(this)">展开原文 ▾</button>`;
  body.insertBefore(card, orig);
  if (orig) orig.classList.add("rt-orig-hidden");
  return card;
}

/** 在指定消息气泡前插入精简总结卡片，并把原文折叠 */
async function renderSummary(bubble, text, entryId = "") {
  if (!bubble) return;
  const body = bubble.querySelector(".chat-msg-body");
  if (!body) return;
  // 生成中占位
  const old = body.querySelector(".rt-summary");
  if (old) old.remove();
  const orig = body.querySelector(".chat-msg-text");
  if (orig) orig.classList.remove("rt-orig-hidden");
  const card = document.createElement("div");
  card.className = "rt-summary";
  card.innerHTML = `<div class="rt-summary-head">${icon("sparkle")}<span>精简结论</span><span class="rt-summary-tag">生成中…</span></div><div class="rt-summary-body">正在生成精简结论…</div><button type="button" class="rt-orig-btn" onclick="rtToggleOrig(this)">展开原文 ▾</button>`;
  body.insertBefore(card, orig);
  if (orig) orig.classList.add("rt-orig-hidden");
  try {
    // 指定模型优先；否则跟随当前聊天模型（无则不传，服务端回退默认）
    const model = summaryModelParams() || chatCurrentModel || {};
    const r = await api("/api/chat/summarize", {
      method: "POST",
      body: JSON.stringify({ text, provider: model.provider || "", modelId: model.modelId || "" }),
    });
    const costCny = Number(r.cost?.cny) || 0;
    const cost = costCny ? ` · ${fmtCost(costCny)}` : "";
    card.querySelector(".rt-summary-body").innerHTML = richText(r.summary || "（无结果）");
    card.querySelector(".rt-summary-tag").textContent = `AI 精简${cost}`;
    // 成功即落服务端缓存：刷新后按消息 ID 回填，不再重复调用 LLM
    if (entryId) await summaryCachePut(entryId, r.summary || "", costCny, `${model.provider || ""}|${model.modelId || ""}`, `chat:${chatFile || ""}`);
  } catch (e) {
    card.querySelector(".rt-summary-body").textContent = `精简失败：${e.message}`;
    card.querySelector(".rt-summary-tag").textContent = "失败";
    // 总结失败时恢复原文、移除展开按钮，避免用户看不到内容
    if (orig) orig.classList.remove("rt-orig-hidden");
    card.querySelector(".rt-orig-btn")?.remove();
  }
}

/** 单条消息手动精简：点消息头的「精简」按钮触发，与会话级自动开关无关 */
async function manualSummary(btn) {
  const wrap = btn?.closest(".chat-msg, .gc-msg");
  if (!wrap) return;
  const role = btn.dataset.summaryRole || "chat";
  const text = String(wrap.dataset.rawText || "").trim();
  if (!text) { toast("这条消息没有可精简的正文", "warn"); return; }
  const roleScope = role === "group" ? `group:${gcState.groupId || ""}` : `chat:${chatFile || ""}`;
  const entryId = wrap.dataset.summaryId || summaryTextKey(roleScope, text);
  if (entryId) wrap.dataset.summaryId = entryId;
  const origBtn = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add("busy");
  btn.innerHTML = `${icon("refresh")}精简中`;
  try {
    if (role === "group") await gcRenderSummary(wrap, text, entryId);
    else await renderSummary(wrap, text, entryId);
    btn.innerHTML = `${icon("sparkle")}重新精简`;
    btn.title = "重新生成精简结论（会额外消耗 token）";
  } catch (e) {
    toast(`精简失败：${e.message}`, "err");
    btn.innerHTML = origBtn;
  } finally {
    btn.disabled = false;
    btn.classList.remove("busy");
  }
}

// 群聊「精简总结」：按群持久化，默认关闭；不传模型时由服务端回退到默认模型
function gcSummaryEnabled(gid) {
  try { return !!(JSON.parse(localStorage.getItem(SUMMARY_KEY) || "{}")[`group:${gid}`]); } catch { return false; }
}
function gcToggleSummary() {
  const on = $("#gcSummaryToggle")?.checked;
  const gid = gcState.groupId;
  if (!gid) { toast("请先打开一个群聊", "err"); if ($("#gcSummaryToggle")) $("#gcSummaryToggle").checked = false; return; }
  try {
    const all = JSON.parse(localStorage.getItem(SUMMARY_KEY) || "{}");
    if (on) all[`group:${gid}`] = true; else delete all[`group:${gid}`];
    localStorage.setItem(SUMMARY_KEY, JSON.stringify(all));
  } catch {}
  toast(on ? "已开启精简总结：本群每条员工回应会额外调用模型生成结论（消耗 token）" : "已关闭本群精简总结", on ? "ok" : "info");
}
function syncGcSummaryToggle() {
  const el = $("#gcSummaryToggle");
  if (el && gcState.groupId) el.checked = gcSummaryEnabled(gcState.groupId);
}

/** 群聊回应摘要：在指定消息气泡的 body 顶部插入摘要卡片并折叠原文 */
async function gcRenderSummary(wrap, text, entryId = "") {
  if (!wrap) return;
  const body = wrap.querySelector(".gc-msg-body");
  if (!body) return;
  const card = document.createElement("div");
  card.className = "rt-summary gc-summary";
  card.innerHTML = `<div class="rt-summary-head">${icon("sparkle")}<span>精简结论</span><span class="rt-summary-tag">生成中…</span></div><div class="rt-summary-body">正在生成精简结论…</div><button type="button" class="rt-orig-btn" onclick="rtToggleOrig(this)">展开原文 ▾</button>`;
  // 重新生成：移除旧卡片并恢复原文
  const old = body.querySelector(".rt-summary");
  if (old) old.remove();
  const orig = body.querySelector(".gc-msg-text");
  if (orig) orig.classList.remove("rt-orig-hidden");
  body.insertBefore(card, orig);
  if (orig) orig.classList.add("rt-orig-hidden");
  try {
    // 群聊：指定模型则传入；「跟随聊天」在群聊无单一聊天模型，不传 → 服务端回退默认
    const model = summaryModelParams() || {};
    const r = await api("/api/chat/summarize", { method: "POST", body: JSON.stringify({ text, provider: model.provider || "", modelId: model.modelId || "" }) });
    card.querySelector(".rt-summary-body").innerHTML = richText(r.summary || "（无结果）");
    const costCny = Number(r.cost?.cny) || 0;
    const cost = costCny ? ` · ${fmtCost(costCny)}` : "";
    card.querySelector(".rt-summary-tag").textContent = `AI 精简${cost}`;
    if (entryId) await summaryCachePut(entryId, r.summary || "", costCny, `${model.provider || ""}|${model.modelId || ""}`, `group:${gcState.groupId || ""}`);
  } catch (e) {
    card.querySelector(".rt-summary-body").textContent = `精简失败：${e.message}`;
    card.querySelector(".rt-summary-tag").textContent = "失败";
    if (orig) orig.classList.remove("rt-orig-hidden");
    card.querySelector(".rt-orig-btn")?.remove();
  }
}

// ---------- 主题 ----------
const THEME_KEY = "pi-admin-theme";
const PALETTE_KEY = "pi-admin-palette";

// 统一图标助手
const icon = (name, cls = "") => `<svg class="icon ${cls}"><use href="#i-${name}"/></svg>`;

// 预设主题色板：深色/浅色各一套主色，配套色由主色派生。aurora 为内置默认（不覆盖变量）
const PALETTES = [
  { id: "aurora", name: "极光紫", dark: "#9189ff", light: "#6d5ef0" },
  { id: "ocean",  name: "海洋蓝", dark: "#60a5fa", light: "#2563eb" },
  { id: "teal",   name: "青碧",   dark: "#22d3ee", light: "#0891b2" },
  { id: "indigo", name: "靛蓝",   dark: "#818cf8", light: "#4f46e5" },
  { id: "rose",   name: "玫红",   dark: "#fb7185", light: "#e11d48" },
  { id: "amber",  name: "暖橙",   dark: "#fb923c", light: "#ea580c" },
];
let PALETTE_ID = "aurora";
const PALETTE_OVERRIDES = ["--accent", "--accent-2", "--accent-3", "--accent-soft", "--aurora", "--aurora-soft", "--shadow-glow"];

function hexRgb(hex) {
  const h = String(hex).replace("#", "");
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
}
function shadeHex(hex, pct) {
  const { r, g, b } = hexRgb(hex);
  const f = (v) => Math.max(0, Math.min(255, Math.round(pct >= 0 ? v + (255 - v) * pct : v * (1 + pct))));
  return "#" + [f(r), f(g), f(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function rgbaOf(hex, a) { const { r, g, b } = hexRgb(hex); return `rgba(${r}, ${g}, ${b}, ${a})`; }
function effectiveTheme() {
  const t = document.documentElement.getAttribute("data-theme") || "dark";
  if (t !== "auto") return t;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}
// 把当前色板 + 当前明暗解析成 CSS 变量覆盖；aurora 默认清除覆盖恢复内置配色
function applyPaletteTheme() {
  const root = document.documentElement;
  const p = PALETTES.find((x) => x.id === PALETTE_ID) || PALETTES[0];
  if (p.id === "aurora") {
    PALETTE_OVERRIDES.forEach((k) => root.style.removeProperty(k));
    return;
  }
  const light = effectiveTheme() === "light";
  const base = light ? p.light : p.dark;
  const deeper = shadeHex(base, light ? -0.12 : -0.15);
  const lighter = shadeHex(base, light ? 0.18 : 0.12);
  root.style.setProperty("--accent", base);
  root.style.setProperty("--accent-2", deeper);
  root.style.setProperty("--accent-3", lighter);
  root.style.setProperty("--accent-soft", rgbaOf(base, light ? 0.09 : 0.13));
  root.style.setProperty("--aurora", `linear-gradient(135deg, ${deeper} 0%, ${base} 52%, ${lighter} 100%)`);
  root.style.setProperty("--aurora-soft", `linear-gradient(135deg, ${rgbaOf(base, light ? 0.12 : 0.18)}, ${rgbaOf(lighter, light ? 0.05 : 0.06)})`);
  root.style.setProperty("--shadow-glow", `0 8px ${light ? "28px" : "30px"} ${rgbaOf(base, light ? 0.25 : 0.3)}`);
}
function setPalette(id) {
  PALETTE_ID = PALETTES.some((x) => x.id === id) ? id : "aurora";
  try { localStorage.setItem(PALETTE_KEY, PALETTE_ID); } catch {}
  applyPaletteTheme();
  renderPaletteUI();
}
function renderPaletteUI() {
  const list = $("#paletteList");
  if (list) {
    list.innerHTML = PALETTES.map((p) => `<button class="palette-item ${p.id === PALETTE_ID ? "active" : ""}" data-pal="${p.id}" title="${p.name}">
      <span class="palette-dot" style="background:${p.dark}"></span><span class="palette-name">${p.name}</span>
      ${p.id === PALETTE_ID ? `<svg class="icon"><use href="#i-check"/></svg>` : ""}
    </button>`).join("");
  }
  const swatch = $("#paletteSwatch");
  if (swatch) {
    const p = PALETTES.find((x) => x.id === PALETTE_ID) || PALETTES[0];
    swatch.style.background = p.id === "aurora" ? "linear-gradient(135deg,#9189ff,#b06ef0)" : p.dark;
  }
}
function openPalettePop() {
  const pop = $("#palettePop");
  if (!pop) return;
  pop.classList.remove("hidden");
  const btn = $("#paletteBtn");
  if (btn) btn.setAttribute("aria-expanded", "true");
  renderPaletteUI();
  renderBackdropUI();
  // 顺手收起其他浮层，避免叠加
  closeTaskStatePopover?.(); closeSessionUsage?.(); closeSessionMenu?.();
}
function closePalettePop() {
  const pop = $("#palettePop");
  if (!pop) return;
  pop.classList.add("hidden");
  const btn = $("#paletteBtn");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const sel = $("#themeSelect");
  if (sel) sel.value = theme;
  $$(".theme-seg button").forEach((b) => b.classList.toggle("active", b.dataset.themeValue === theme));
  try { localStorage.setItem(THEME_KEY, theme); } catch {}
  applyPaletteTheme();
  applyBackdropTheme?.();
  // 浮层开着时同步重绘色板：浅/深主题各显示适配的一组颜色
  if (!$("#palettePop")?.classList.contains("hidden")) renderBackdropUI?.();
}

function initTheme() {
  let saved = "dark";
  try { saved = localStorage.getItem(THEME_KEY) || "dark"; } catch {}
  // URL ?theme=light 可临时覆盖（方便分享指定主题的链接）
  const fromUrl = new URLSearchParams(location.search).get("theme");
  if (["dark", "light", "auto"].includes(fromUrl)) saved = fromUrl;
  if (!["dark", "light", "auto"].includes(saved)) saved = "dark";
  // 恢复保存的色板（在 applyTheme 之前，避免首次渲染用错色）
  try { PALETTE_ID = localStorage.getItem(PALETTE_KEY) || "aurora"; } catch {}
  if (!PALETTES.some((x) => x.id === PALETTE_ID)) PALETTE_ID = "aurora";
  applyTheme(saved);
  $$(".theme-seg button").forEach((b) => b.addEventListener("click", () => applyTheme(b.dataset.themeValue)));
  $("#themeSelect")?.addEventListener("change", (e) => applyTheme(e.target.value));
  // 色板入口：点按钮开关浮层，点色项应用
  $("#paletteBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const pop = $("#palettePop");
    if (pop?.classList.contains("hidden")) openPalettePop(); else closePalettePop();
  });
  $("#paletteList")?.addEventListener("click", (e) => {
    const item = e.target.closest("[data-pal]");
    if (!item) return;
    setPalette(item.dataset.pal);
  });
  document.addEventListener("click", (e) => {
    if (!$("#palettePop") || $("#palettePop").classList.contains("hidden")) return;
    if (e.target.closest("#palettePop") || e.target.closest("#paletteBtn")) return;
    closePalettePop();
  });
  // auto 模式下跟随系统变化（明暗与派生色都要跟着重算）
  window.matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", () => {
    if ($("#themeSelect")?.value === "auto") applyTheme("auto");
  });
  initBackdrop();
}

// ---------- 自定义背景：背景色 + 内置背景图 + 透明度 ----------
const BACKDROP_KEY = "pi-admin-backdrop";
const BD_DEFAULTS = { color: "", image: "", opacity: 32, surface: 16 };
let backdropCfg = { ...BD_DEFAULTS };

// 内置背景图：用 SVG / CSS 渐变生成，离线可用、无缓存问题。深浅主题各给一套配色。
const BACKDROPS = [
  { id: "", name: "无", thumb: "" },
  { id: "aurora", name: "极光", css: (light) => light
    ? "radial-gradient(1200px 620px at 78% -8%, rgba(109,94,240,.22), transparent 62%),radial-gradient(900px 520px at -6% 12%, rgba(34,211,238,.14), transparent 60%),radial-gradient(760px 520px at 50% 108%, rgba(240,120,200,.10), transparent 60%)"
    : "radial-gradient(1200px 620px at 78% -8%, rgba(109,94,240,.34), transparent 62%),radial-gradient(900px 520px at -6% 12%, rgba(34,211,238,.18), transparent 60%),radial-gradient(760px 520px at 50% 108%, rgba(240,120,200,.14), transparent 60%)" },
  { id: "grid", name: "网格", size: "40px 40px", css: (light) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'><path d='M40 0H0V40' fill='none' stroke='${light ? "#6d5ef0" : "#9189ff"}' stroke-opacity='.5' stroke-width='1'/></svg>`)}")` },
  { id: "dots", name: "星点", size: "24px 24px", css: (light) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24'><circle cx='12' cy='12' r='1.4' fill='${light ? "#6d5ef0" : "#a5a0ff"}' fill-opacity='.55'/></svg>`)}")` },
  { id: "waves", name: "波浪", size: "480px 220px", css: (light) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='480' height='220'><path d='M0 120 Q120 60 240 120 T480 120' fill='none' stroke='${light ? "#6d5ef0" : "#9189ff"}' stroke-opacity='.45' stroke-width='2'/><path d='M0 160 Q120 100 240 160 T480 160' fill='none' stroke='${light ? "#22a5c4" : "#22d3ee"}' stroke-opacity='.35' stroke-width='2'/></svg>`)}")` },
  { id: "topo", name: "等高线", size: "520px 520px", css: (light) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='520' height='520'><g fill='none' stroke='${light ? "#6d5ef0" : "#9189ff"}' stroke-opacity='.32' stroke-width='1'>${[60,110,160,210,260].map((r) => `<circle cx='260' cy='260' r='${r}'/>`).join("")}</g></svg>`)}")` },
  { id: "diagonal", name: "斜纹", size: "32px 32px", css: (light) => `repeating-linear-gradient(45deg, ${light ? "rgba(109,94,240,.08)" : "rgba(145,137,255,.10)"} 0 1px, transparent 1px 16px)` },
];

// 背景色预设：按明暗主题分组。浅色主题只给浅色系，深色主题只给深色系，
// 避免「浅色界面里摆一排深色块」的割裂感；第一项统一是「跟随主题」。
const BD_COLORS = {
  light: [
    ["", "跟随主题"],
    ["#f2f5fb", "云雾白"], ["#eef2f8", "冰川蓝"], ["#f4f1ec", "暖米"],
    ["#edf5f0", "薄荷绿"], ["#f5f0f9", "淡紫"], ["#fcf0ec", "暖杏"],
  ],
  dark: [
    ["", "跟随主题"],
    ["#0c0e15", "墨黑"], ["#0e1524", "午夜蓝"], ["#0d1a17", "深墨绿"],
    ["#171226", "暗紫"], ["#18181b", "炭灰"], ["#1c1318", "莓果棕"],
  ],
};

function loadBackdropCfg() {
  try {
    const raw = localStorage.getItem(BACKDROP_KEY);
    if (raw) {
      const j = JSON.parse(raw);
      const n = (v, def, max) => Number.isFinite(Number(v)) ? Math.max(0, Math.min(max, Number(v))) : def;
      backdropCfg = {
        color: typeof j.color === "string" ? j.color : "",
        image: BACKDROPS.some((b) => b.id === j.image) ? j.image : "",
        opacity: n(j.opacity, BD_DEFAULTS.opacity, 100),
        surface: n(j.surface, BD_DEFAULTS.surface, 60),
      };
    }
  } catch {}
}
function saveBackdropCfg() {
  try { localStorage.setItem(BACKDROP_KEY, JSON.stringify(backdropCfg)); } catch {}
}
/** 应用自定义背景：底色写在背景层，图片写在图片子层（透明度独立可调），默认空时两层透明沿用主题渐变。
    同时给 body 打标记：有自定义背景时，工作区面板转为半透明磨砂，让背景贯穿全局。 */
function applyBackdropTheme() {
  const layer = $("#appBackdrop"), img = $("#appBackdropImage");
  if (!layer || !img) return;
  const light = effectiveTheme() === "light";
  layer.style.background = backdropCfg.color || "transparent";
  const def = BACKDROPS.find((b) => b.id === backdropCfg.image);
  if (def?.css) {
    const css = def.css(light);
    img.style.backgroundImage = Array.isArray(css) ? css.join(",") : css;
    img.style.backgroundSize = def.size || "cover";
    img.style.backgroundRepeat = def.id === "aurora" ? "no-repeat" : "repeat";
    img.style.backgroundPosition = "center";
    img.style.opacity = String((Number(backdropCfg.opacity) || 0) / 100);
  } else {
    img.style.backgroundImage = "";
    img.style.opacity = "0";
  }
  const on = !!(backdropCfg.color || backdropCfg.image);
  document.body.classList.toggle("bd-custom", on);
  document.documentElement.style.setProperty("--bd-alpha", `${100 - (Number(backdropCfg.surface) || 0)}%`);
}
function renderBackdropUI() {
  const light = effectiveTheme() === "light";
  const colors = $("#bdColors");
  if (colors) {
    const presets = BD_COLORS[light ? "light" : "dark"];
    colors.innerHTML = presets.map(([v, name]) => `<button class="bd-color ${backdropCfg.color === v ? "active" : ""}" data-color="${esc(v)}" title="${name}" style="background:${v || "linear-gradient(135deg,#0c0e15 50%,#f6f7fb 50%)"}"></button>`).join("");
  }
  const custom = $("#bdCustomColor");
  if (custom && /^#[0-9a-fA-F]{6}$/.test(backdropCfg.color)) custom.value = backdropCfg.color;
  const imgs = $("#bdImages");
  if (imgs) {
    imgs.innerHTML = BACKDROPS.map((b) => {
      let preview = "var(--bg-3)";
      if (b.css) {
        const raw = b.css(light);
        preview = Array.isArray(raw) ? raw.join(",") : raw;
      }
      return `<button class="bd-image ${backdropCfg.image === b.id ? "active" : ""}" data-image="${esc(b.id)}" title="${b.name || "无背景图"}"><span class="bd-image-thumb" style="background-image:${esc(preview)};background-size:${b.size || "cover"};background-position:center"></span><span class="bd-image-name">${b.name}</span></button>`;
    }).join("");
  }
  const op = $("#bdOpacity"), opVal = $("#bdOpacityVal");
  if (op) op.value = String(backdropCfg.opacity);
  if (opVal) opVal.textContent = `${backdropCfg.opacity}%`;
  const sf = $("#bdSurface"), sfVal = $("#bdSurfaceVal");
  if (sf) sf.value = String(backdropCfg.surface);
  if (sfVal) sfVal.textContent = `${backdropCfg.surface}%`;
  const hint = $("#bdThemeHint");
  if (hint) hint.textContent = light ? "当前浅色主题 · 已切换为浅色系" : "当前深色主题 · 已切换为深色系";
}
function initBackdrop() {
  loadBackdropCfg();
  applyBackdropTheme();
  renderBackdropUI();
  // 外观浮层 tab 切换
  $$(".appearance-tab").forEach((tab) => tab.addEventListener("click", (e) => {
    e.stopPropagation();
    const which = tab.dataset.apTab;
    $$(".appearance-tab").forEach((t) => t.classList.toggle("active", t === tab));
    $$(".appearance-pane").forEach((p) => p.classList.toggle("hidden", p.dataset.apPane !== which));
  }));
  $("#bdColors")?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-color]");
    if (!b) return;
    backdropCfg.color = b.dataset.color;
    saveBackdropCfg(); applyBackdropTheme(); renderBackdropUI();
  });
  $("#bdCustomColor")?.addEventListener("input", (e) => {
    backdropCfg.color = e.target.value;
    saveBackdropCfg(); applyBackdropTheme(); renderBackdropUI();
  });
  $("#bdImages")?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-image]");
    if (!b) return;
    backdropCfg.image = b.dataset.image;
    saveBackdropCfg(); applyBackdropTheme(); renderBackdropUI();
  });
  $("#bdOpacity")?.addEventListener("input", (e) => {
    backdropCfg.opacity = Number(e.target.value) || 0;
    const v = $("#bdOpacityVal"); if (v) v.textContent = `${backdropCfg.opacity}%`;
    applyBackdropTheme();
  });
  $("#bdOpacity")?.addEventListener("change", () => saveBackdropCfg());
  $("#bdSurface")?.addEventListener("input", (e) => {
    backdropCfg.surface = Number(e.target.value) || 0;
    const v = $("#bdSurfaceVal"); if (v) v.textContent = `${backdropCfg.surface}%`;
    applyBackdropTheme();
  });
  $("#bdSurface")?.addEventListener("change", () => saveBackdropCfg());
  $("#bdReset")?.addEventListener("click", () => {
    backdropCfg = { ...BD_DEFAULTS };
    saveBackdropCfg(); applyBackdropTheme(); renderBackdropUI();
    toast("背景已恢复默认", "ok");
  });
}

// ---------- 通用 ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error || `HTTP ${res.status}`;
    if (res.status === 404 && path.startsWith("/api/org/") && msg === "未知 API")
      throw new Error("管理服务还是旧版本，请重启：bash start.sh");
    throw new Error(msg);
  }
  return data;
}

function toast(msg, type = "") {
  const t = $("#toast");
  const iconName = type === "ok" ? "circle-check" : type === "err" ? "circle-alert" : "info";
  t.querySelector(".toast-icon").innerHTML = `<use href="#i-${iconName}"/>`;
  $("#toastText").textContent = msg;
  t.className = `toast show ${type}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.className = "toast"), 3200);
}

// ---------- @ 提及员工：会话输入框与管家输入框共用 ----------
const mentionState = {
  input: null,      // 当前正在输入的 textarea
  start: -1,        // @ 字符在 value 中的位置
  query: "",        // @ 之后已输入的筛选词
  matches: [],      // 匹配到的员工
  index: 0,         // 键盘选中项
};

/** 取所有可选员工（排除归档，避免派活给离职员工）；兼容各页面数据源 */
function mentionEmployees() {
  let list = Array.isArray(employeesCache) && employeesCache.length ? employeesCache : [];
  if (!list.length && Array.isArray(companyData?.employees)) list = companyData.employees;
  return list.filter((e) => e.status !== "archived");
}

/** 在 input 的 value 中，从光标往前找最近的 @ 查询片段 */
function mentionDetect(input) {
  const pos = input.selectionStart;
  const before = input.value.slice(0, pos);
  // 匹配行内最后一个 @ 及其后不含空白的内容；@ 前必须是行首或空白，避免邮箱
  const m = /(?:^|[\s(（])@([^\s@]*)$/.exec(before);
  if (!m) { mentionHide(); return; }
  const query = m[1];
  const start = pos - query.length - 1; // @ 的索引
  const q = query.toLowerCase();
  const matches = mentionEmployees().filter((e) => {
    if (!q) return true;
    const hay = `${e.name || ""} ${e.id || ""} ${e.role || ""} ${e.department || ""}`.toLowerCase();
    return hay.includes(q);
  }).slice(0, 8);
  mentionState.input = input;
  mentionState.start = start;
  mentionState.query = query;
  mentionState.matches = matches;
  mentionState.index = 0;
  mentionRender();
}

function mentionRender() {
  const pop = $("#mentionPopup");
  if (!pop) return;
  const ms = mentionState.matches;
  if (!ms.length) {
    pop.innerHTML = `<div class="mention-empty">${mentionState.query ? `没有匹配「${esc(mentionState.query)}」的员工` : "暂无可选的在职员工"}</div>`;
  } else {
    pop.innerHTML = `<div class="mention-head"><b>提及员工</b><span>↑↓ 选择 · Enter 确认 · Esc 关闭</span></div>` +
      ms.map((e, i) => {
        const name = e.name || e.id;
        const sub = `${e.role || "员工"}${e.department ? " · " + e.department : ""}`;
        return `<div class="mention-item ${i === mentionState.index ? "active" : ""}" data-index="${i}" onmousedown="event.preventDefault();mentionPick(${i})" role="option">
          <span class="mention-avatar">${esc(String(name).slice(0, 1).toUpperCase())}</span>
          <span class="mention-meta"><b>${esc(name)}</b><small>${esc(sub)}</small></span>
          <span class="mention-status"></span>
        </div>`;
      }).join("");
  }
  pop.classList.remove("hidden");
  mentionReposition();
}

/** 把浮层定位到输入框上方（空间不足则下方），并限制在视口内 */
function mentionReposition() {
  const pop = $("#mentionPopup");
  const input = mentionState.input;
  if (!pop || !input || pop.classList.contains("hidden")) return;
  const r = input.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let top = r.top - ph - 8;
  if (top < 8) top = Math.min(r.bottom + 8, window.innerHeight - ph - 8);
  let left = r.left;
  left = Math.max(8, Math.min(left, window.innerWidth - pw - 8));
  pop.style.left = `${left}px`;
  pop.style.top = `${Math.max(8, top)}px`;
}

function mentionHide() {
  const pop = $("#mentionPopup");
  if (pop) pop.classList.add("hidden");
  mentionState.input = null;
  mentionState.start = -1;
  mentionState.query = "";
  mentionState.matches = [];
  mentionState.index = 0;
}

/** 选中员工：把光标前的 @query 替换为 @姓名 + 空格 */
function mentionPick(i) {
  const e = mentionState.matches[i];
  const input = mentionState.input;
  const start = mentionState.start;
  if (!e || !input || start < 0) return;
  const pos = input.selectionStart;
  const name = e.name || e.id;
  const insert = `@${name} `;
  input.value = input.value.slice(0, start) + insert + input.value.slice(pos);
  const caret = start + insert.length;
  mentionHide();
  input.focus();
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function mentionOnInput(e) {
  // # 引用优先：命中 # 查询时不触发 @ 提及，避免两个浮层互相打架
  if (!refDetect(e.target)) mentionDetect(e.target);
}

/** 失焦时延迟关闭，给鼠标点击浮层留时间（浮层用 onmousedown 已 preventDefault） */
function mentionOnBlur() { setTimeout(() => { mentionHide(); refHide(); }, 120); }

/** 在 keydown 里优先处理提及导航，返回 true 表示已消费该按键 */
function mentionKeydown(e) {
  const pop = $("#mentionPopup");
  if (!pop || pop.classList.contains("hidden") || !mentionState.input) return false;
  const ms = mentionState.matches;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    if (ms.length) mentionState.index = (mentionState.index + 1) % ms.length;
    mentionRender();
    return true;
  }
  if (e.key === "ArrowUp") {
    e.preventDefault();
    if (ms.length) mentionState.index = (mentionState.index - 1 + ms.length) % ms.length;
    mentionRender();
    return true;
  }
  if (e.key === "Enter" || e.key === "Tab") {
    if (ms.length) { e.preventDefault(); mentionPick(mentionState.index); return true; }
  }
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); mentionHide(); return true; }
  return false;
}

// ---------- # 引用会话：输入 # 选一条会话，把其最近内容作为历史参考注入本轮 ----------
// scope 区分输入框来源：会话中心用 chatRefs，群聊用 gcRefs，共用同一个浮层与候选逻辑
const refState = { input: null, start: -1, query: "", matches: [], index: 0, scope: "chat" };
let chatRefs = []; // 当前输入框已选的引用 [{ file, name }]
let gcRefs = [];   // 群聊输入框已选的引用 [{ file, name }]

/** 从光标前找最近的 # 查询片段（与 @ 提及互斥：同一位置只认一种） */
function refDetect(input) {
  const pos = input.selectionStart;
  const before = input.value.slice(0, pos);
  const m = /(?:^|[\s(（])#([^\s#]*)$/.exec(before);
  if (!m) { refHide(); return false; }
  const query = m[1];
  const start = pos - query.length - 1;
  const q = query.toLowerCase();
  // 候选：本归属的会话优先，排除当前会话，按最近活动排序（sessionsCache 已排序）
  const matches = (sessionsCache || [])
    .filter((s) => s.file !== chatFile && s.file)
    .filter((s) => {
      if (!q) return true;
      const label = sessionDisplayLabel(s.name || s.file);
      return `${label} ${s.employeeName || ""} ${s.file}`.toLowerCase().includes(q);
    })
    .slice(0, 8);
  refState.input = input;
  refState.scope = input.id === "gcInput" ? "gc" : "chat";
  refState.start = start;
  refState.query = query;
  refState.matches = matches;
  refState.index = 0;
  refRender();
  return true;
}

function refRender() {
  const pop = $("#refPopup");
  if (!pop) return;
  const ms = refState.matches;
  if (!ms.length) {
    pop.innerHTML = `<div class="mention-empty">${refState.query ? `没有匹配「${esc(refState.query)}」的会话` : "暂无可引用的会话"}</div>`;
  } else {
    pop.innerHTML = `<div class="mention-head"><b>引用会话</b><span>↑↓ 选择 · Enter 确认 · 取最近若干条作为参考</span></div>` +
      ms.map((s, i) => {
        const label = sessionDisplayLabel(s.name || s.file);
        const sub = `${s.employeeName || (s.employeeId ? "员工会话" : "普通会话")} · ${s.messageCount || 0} 条`;
        return `<div class="mention-item ${i === refState.index ? "active" : ""}" data-ref-i="${i}" onmousedown="event.preventDefault();refPick(${i})" role="option">
          <span class="mention-avatar">#</span>
          <span class="mention-meta"><b>${esc(label)}</b><small>${esc(sub)}</small></span>
        </div>`;
      }).join("");
  }
  pop.classList.remove("hidden");
  refReposition();
}

function refReposition() {
  const pop = $("#refPopup");
  const input = refState.input;
  if (!pop || !input || pop.classList.contains("hidden")) return;
  const r = input.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let top = r.top - ph - 8;
  if (top < 8) top = Math.min(r.bottom + 8, window.innerHeight - ph - 8);
  let left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 8));
  pop.style.left = `${left}px`;
  pop.style.top = `${Math.max(8, top)}px`;
}

function refHide() {
  $("#refPopup")?.classList.add("hidden");
  refState.input = null;
  refState.start = -1;
  refState.query = "";
  refState.matches = [];
  refState.index = 0;
}

/** 选中会话：把光标前 #query 替换为引用标签，并登记到 chatRefs */
function refPick(i) {
  const s = refState.matches[i];
  const input = refState.input;
  const start = refState.start;
  const scope = refState.scope;
  if (!s || !input || start < 0) return;
  const pos = input.selectionStart;
  const label = sessionDisplayLabel(s.name || s.file);
  const tag = `[#引用:${label}] `;
  input.value = input.value.slice(0, start) + tag + input.value.slice(pos);
  if (scope === "gc") gcRefs.push({ file: s.file, name: label });
  else chatRefs.push({ file: s.file, name: label });
  const caret = start + tag.length;
  refHide();
  input.focus();
  input.setSelectionRange(caret, caret);
  if (scope === "gc") gcRenderRefs(); else renderChatRefs();
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** 在输入框上方渲染已选引用 chips（可移除） */
function renderChatRefs() {
  let box = $("#chatRefs");
  if (!box) {
    box = document.createElement("div");
    box.id = "chatRefs";
    box.className = "chat-refs hidden";
    const shell = $("#chatInputShell");
    shell?.insertBefore(box, shell.firstChild);
  }
  if (!box) return;
  if (!chatRefs.length) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  box.classList.remove("hidden");
  box.innerHTML = chatRefs.map((r, i) => `<span class="chat-ref-chip"># ${esc(r.name)}<button type="button" onclick="removeChatRef(${i})" title="移除引用" aria-label="移除引用">×</button></span>`).join("");
}
function removeChatRef(i) {
  chatRefs.splice(i, 1);
  renderChatRefs();
}
/** 群聊输入框的已选引用 chips：挂到 gcInputShell，与会话中心互不干扰 */
function gcRenderRefs() {
  let box = $("#gcRefs");
  if (!box) {
    box = document.createElement("div");
    box.id = "gcRefs";
    box.className = "chat-refs hidden";
    const shell = $("#gcInputShell");
    shell?.insertBefore(box, shell.firstChild);
  }
  if (!box) return;
  if (!gcRefs.length) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  box.classList.remove("hidden");
  box.innerHTML = gcRefs.map((r, i) => `<span class="chat-ref-chip"># ${esc(r.name)}<button type="button" onclick="removeGcRef(${i})" title="移除引用" aria-label="移除引用">×</button></span>`).join("");
}
function removeGcRef(i) {
  gcRefs.splice(i, 1);
  gcRenderRefs();
}

/** keydown：# 浮层的导航优先于 @；返回 true 表示已消费 */
function refKeydown(e) {
  const pop = $("#refPopup");
  if (!pop || pop.classList.contains("hidden") || !refState.input) return false;
  const ms = refState.matches;
  if (e.key === "ArrowDown") { e.preventDefault(); if (ms.length) refState.index = (refState.index + 1) % ms.length; refRender(); return true; }
  if (e.key === "ArrowUp") { e.preventDefault(); if (ms.length) refState.index = (refState.index - 1 + ms.length) % ms.length; refRender(); return true; }
  if (e.key === "Enter" || e.key === "Tab") { if (ms.length) { e.preventDefault(); refPick(refState.index); return true; } }
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); refHide(); return true; }
  return false;
}

// ---------- 通用确认弹框：替代浏览器原生 confirm ----------
// 用法：if (!(await appConfirm({ title, message, detail, tone, okText, icon }))) return;
let confirmResolver = null;
let confirmResolverInput = false;
function appConfirm(opts = {}) {
  const o = typeof opts === "string" ? { message: opts } : opts;
  const modal = $("#confirmModal");
  if (!modal) return Promise.resolve(false);
  const tone = o.tone || "danger"; // danger | warn | info
  modal.className = `modal ${tone}`;
  const iconName = o.icon || (tone === "danger" ? "trash" : tone === "warn" ? "alert" : "info");
  $("#confirmIcon").innerHTML = `<svg class="icon"><use href="#i-${iconName}"/></svg>`;
  $("#confirmTitle").textContent = o.title || "确认操作";
  $("#confirmSubtitle").textContent = o.subtitle || "请确认后继续";
  $("#confirmMessage").textContent = o.message || "";
  $("#confirmDetail").textContent = o.detail || "";
  $("#confirmSafeText").textContent = o.safe || "原文件会先自动备份";
  $("#confirmSafe").style.visibility = o.safe === false ? "hidden" : "visible";
  $("#confirmOkText").textContent = o.okText || (tone === "danger" ? "确认删除" : "确认");
  // 可选输入框：传 input:{label,placeholder,value} 时，resolve 返回输入字符串；否则返回 boolean
  const row = $("#confirmInputRow"), input = $("#confirmInput");
  if (row && input) {
    if (o.input) {
      row.classList.remove("hidden");
      $("#confirmInputLabel").textContent = o.input.label || "输入";
      input.placeholder = o.input.placeholder || "";
      input.value = o.input.value || "";
      input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); resolveConfirm(true); } };
    } else {
      input.onkeydown = null;
      row.classList.add("hidden");
      input.value = "";
    }
  }
  modal.classList.remove("hidden");
  setTimeout(() => { (o.input ? input : $("#confirmOkBtn"))?.focus(); }, 0);
  return new Promise((resolve) => { confirmResolver = resolve; confirmResolverInput = !!o.input; });
}
function resolveConfirm(ok) {
  const modal = $("#confirmModal");
  if (!modal || modal.classList.contains("hidden")) return;
  const input = $("#confirmInput");
  const value = input ? input.value.trim() : "";
  const withInput = !!confirmResolverInput;
  modal.classList.add("hidden");
  const r = confirmResolver;
  confirmResolver = null;
  confirmResolverInput = false;
  if (r) r(ok ? (withInput ? value : true) : false);
}

// 空状态组件
function emptyState(iconName, title, desc, actionHtml = "") {
  return `<tr><td colspan="99"><div class="empty-state">
    <div class="empty-illustration">${icon(iconName)}</div>
    <h3>${title}</h3><p>${desc}</p>${actionHtml}
  </div></td></tr>`;
}

function fmtNum(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(n);
}
function fmtTime(ts) {
  if (!ts) return "—";
  try {
    const d = new Date(ts);
    return d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch { return String(ts); }
}
// 费用统一按人民币展示。Pi 内部的 usage.cost 是 USD，服务端会带上实时汇率。
let adminFx = { usdCny: 7, date: "", source: "fallback" };
function fmtTokensFull(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v).toLocaleString("zh-CN") : "0";
}
function fmtTokens(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "0";
  const units = [[1e8, "亿"], [1e6, "百万"], [1e4, "万"], [1e3, "千"]];
  for (const [step, unit] of units) {
    if (v < step * 0.995) continue;
    const x = v / step;
    const digits = x < 10 ? 2 : x < 100 ? 1 : 0;
    const compact = x.toFixed(digits).replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
    return `${compact}${unit}`;
  }
  return String(Math.round(v));
}
function fmtCost(cny) {
  const n = Number(cny);
  if (!Number.isFinite(n) || n <= 0) return "¥0";
  if (n < 0.01) return `¥${n.toFixed(4)}`;
  if (n < 1) return `¥${n.toFixed(3)}`;
  if (n < 100) return `¥${n.toFixed(2)}`;
  return `¥${n.toFixed(1)}`;
}

function activeFx(fx) {
  const r = fx || adminFx || {};
  return {
    usdCny: Number.isFinite(Number(r.usdCny)) && Number(r.usdCny) > 0 ? Number(r.usdCny) : 7,
    date: r.date || "",
    source: r.source || "fallback",
  };
}

function normUsage(u) {
  if (!u || typeof u !== "object") return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const c = u.cost && typeof u.cost === "object" ? u.cost : {};
  return {
    input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite),
    reasoning: num(u.reasoning), totalTokens: num(u.totalTokens),
    cost: {
      input: num(c.input), output: num(c.output), cacheRead: num(c.cacheRead), cacheWrite: num(c.cacheWrite),
      total: num(c.total), totalFromProvider: c.totalFromProvider === true,
    },
  };
}

function mergeUsages(a, b) {
  const x = normUsage(a), y = normUsage(b);
  if (!x) return y;
  if (!y) return x;
  const sum = (k) => x[k] + y[k];
  return {
    input: sum("input"), output: sum("output"), cacheRead: sum("cacheRead"), cacheWrite: sum("cacheWrite"),
    reasoning: sum("reasoning"), totalTokens: sum("totalTokens"),
    cost: {
      input: x.cost.input + y.cost.input, output: x.cost.output + y.cost.output,
      cacheRead: x.cost.cacheRead + y.cost.cacheRead, cacheWrite: x.cost.cacheWrite + y.cost.cacheWrite,
      total: x.cost.total + y.cost.total,
      totalFromProvider: x.cost.totalFromProvider === true && y.cost.totalFromProvider === true,
    },
  };
}

/** 用量摘要：token 是模型真实返回；金额优先服务端按原生人民币/峰谷价算出的 costCny */
function usageInfo(u, fx, cnyOverride, labelOverride) {
  const n = normUsage(u);
  if (!n || (!n.totalTokens && !n.cost.total && !(Number(cnyOverride) > 0))) return null;
  const f = activeFx(fx);
  const hasOverride = cnyOverride !== undefined && cnyOverride !== null && Number.isFinite(Number(cnyOverride));
  const cny = hasOverride ? Number(cnyOverride) : n.cost.total * f.usdCny;
  const source = labelOverride || (n.cost.totalFromProvider ? "服务商账单" : "按真实 token 与模型单价计算");
  return {
    tokens: n.totalTokens,
    costCny: cny,
    source,
    short: `${fmtTokens(n.totalTokens)} tok · ${fmtCost(cny)}`,
    long: `真实用量 ${fmtTokensFull(n.totalTokens)} tokens · ${fmtCost(cny)}（${source}）`,
  };
}

// 自动生成的会话名会带一个创建时间后缀，和卡片里的「最后活动」时间并列时容易误读。
// 只清理 Pi Admin 自己生成的三类名字，用户改过的名字保持原样。
function sessionDisplayLabel(name) {
  const s = String(name || "").trim();
  const m = s.match(/^(与.+对话|新会话|任务)\s*·\s*\d{1,2}:\d{2}$/)
    || s.match(/^(群聊\s*·\s*.+)\s*·\s*\d{1,2}:\d{2}$/);
  return m ? m[1] : (s || "未命名会话");
}
function fmtSessionTime(ts) {
  if (!ts) return "时间未知";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const now = new Date();
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const hhmm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  if (sameDay(d, now)) return `今天 ${hhmm}`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(d, yesterday)) return `昨天 ${hhmm}`;
  return d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

// ---------- 侧栏分组：可折叠 + 记住展开状态 ----------
// 只保存 UI 偏好（哪组展开），不存任何业务正文。系统设置/快捷操作默认折叠，降低首屏噪音。
const NAV_GROUP_KEY = "pi-admin-nav-groups";
const NAV_GROUP_DEFAULT = { workbench: true, org: true, assets: true, system: false, quick: false };
function readNavGroups() {
  try { return { ...NAV_GROUP_DEFAULT, ...(JSON.parse(localStorage.getItem(NAV_GROUP_KEY) || "{}") || {}) }; }
  catch { return { ...NAV_GROUP_DEFAULT }; }
}
let navGroupState = readNavGroups();
function saveNavGroups() { try { localStorage.setItem(NAV_GROUP_KEY, JSON.stringify(navGroupState)); } catch {} }
function setNavGroup(group, open, persist = true) {
  const sec = $(`.nav-section[data-group="${group}"]`);
  if (!sec) return;
  sec.classList.toggle("collapsed", !open);
  const head = sec.querySelector(".nav-section-head");
  if (head) head.setAttribute("aria-expanded", open ? "true" : "false");
  if (persist) { navGroupState[group] = open; saveNavGroups(); }
}
function initNavGroups() {
  for (const [group, open] of Object.entries(navGroupState)) setNavGroup(group, !!open, false);
}
/** 从折叠分组里跳进某个 tab 时自动展开该组（hash 直达 / switchTab 也走这里） */
function expandNavGroupOf(btn) {
  const group = btn?.closest(".nav-section")?.dataset.group;
  if (group && !navGroupState[group]) setNavGroup(group, true);
}
$$(".nav-section-head").forEach((head) => {
  head.addEventListener("click", () => {
    const group = head.closest(".nav-section")?.dataset.group;
    if (!group) return;
    setNavGroup(group, !navGroupState[group]);
  });
});
initNavGroups();

// ---------- 导航 ----------
const TAB_TITLES = { overview: "概览", resources: "资源管理", skilllib: "技能库", soptpl: "SOP 模板", org: "组织概览", employees: "员工管理", groups: "团队 Group", tasks: "任务看板", collab: "协作中心", autonomous: "自主工作", knowledge: "知识库", datasources: "数据源管理", packages: "插件包管理", memoryCenter: "记忆中心", settings: "设置编辑", shortcuts: "快捷键", notifications: "通知设置", sessions: "会话中心", models: "模型与认证" };
$$(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    // 管家/命令面板/专注模式/休眠等无 data-tab 的按钮交给各自 onclick，不切主视图
    if (!tab) return;
    expandNavGroupOf(btn);
    $$(".nav-item[data-tab]").forEach((b) => b.classList.toggle("active", b === btn));
    $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${tab}`));
    $("#pageTitle").textContent = TAB_TITLES[tab];
    if (location.hash !== `#${tab}`) history.replaceState(null, "", `#${tab}`);
    if (tab === "resources") loadResources();
    if (tab === "skilllib") loadSkillLib();
    if (tab === "soptpl") loadSopTemplates();
    if (tab === "org") loadOrgOverview();
    if (tab === "employees") loadEmployees();
    if (tab === "groups") loadGroups();
    if (tab === "tasks") loadTasks();
    if (tab === "collab") loadCollab();
    if (tab === "autonomous") loadTriggers();
    if (tab === "knowledge") loadKnowledge();
    if (tab === "datasources") loadDataSources();
    if (tab === "packages") loadPiPackages();
    if (tab === "memoryCenter") loadMemoryCenter();
    if (tab === "sessions") loadSessions();
    if (tab === "models") loadModels();
    if (tab === "shortcuts") renderShortcutList();
    if (tab === "notifications") { renderNotifUI(); loadNativeCfg(); }
    if (tab === "settings") {
      if (!$("#settingsEditor").value) loadSettings();
      loadRetention();
      loadBackupScan();
      loadSummaryGlobalModel();
    }
  });
});

// ---------- 编辑锁已禁用 ----------
// 保留 syncUnlockUI 兼容旧调用：所有写操作始终可用，解锁入口已在界面移除。
function syncUnlockUI() {
  unlocked = true;
  const b = $("#unlockBtn");
  if (b) b.style.display = "none";
  const title = $("#modeTitle");
  if (title) title.textContent = "编辑已开启";
  const sub = $("#modeSub");
  if (sub) sub.textContent = "无需解锁，直接修改";
  $$(".switch").forEach((s) => (s.disabled = false));
  [$("#saveSettingsBtn"), $("#saveRetentionBtn"), $("#runRetentionBtn")].forEach((el) => {
    if (el) el.disabled = false;
  });
}

// ---------- 概览 ----------
let overviewData = null;
const USAGE_COLORS = ["#38bdf8", "#f59e0b", "#a78bfa", "#34d399", "#f472b6", "#60a5fa", "#fb7185", "#2dd4bf", "#facc15", "#818cf8"];
const USAGE_TOTAL_KEY = "__total__";
const USAGE_KINDS = ["tokens", "cost"]; // 同一张图同时显示，实线 Token / 虚线 费用
let usageHidden = new Set();
try { usageHidden = new Set(JSON.parse(localStorage.getItem("pi-admin-usage-hidden") || "[]")); } catch {}

function persistUsageHidden() {
  try { localStorage.setItem("pi-admin-usage-hidden", JSON.stringify([...usageHidden])); } catch {}
}
function usageSeries() {
  const models = Array.isArray(overviewData?.usageByModel) ? overviewData.usageByModel : [];
  const out = [{ key: USAGE_TOTAL_KEY, label: "合计", color: "var(--text-2)", total: true }];
  models.forEach((m, i) => {
    const key = `${m.provider}|${m.model}`;
    out.push({ key, label: m.label || `${m.provider}/${m.model}`, color: USAGE_COLORS[i % USAGE_COLORS.length], model: m });
  });
  return out;
}
function usageSeriesColor(key) {
  return usageSeries().find((s) => s.key === key)?.color || "var(--text-2)";
}
function usageSeriesValue(r, key, kind) {
  if (key === USAGE_TOTAL_KEY) return kind === "cost" ? Number(r?.totalCostCny) || 0 : Number(r?.totalTokens) || 0;
  const b = r?.models?.[key];
  return kind === "cost" ? Number(b?.totalCostCny) || 0 : Number(b?.totalTokens) || 0;
}
function usagePointKey(key, kind) { return `${key}|${kind}`; }
function usageValueLabel(v, kind) { return kind === "cost" ? fmtCost(v) : fmtTokens(v); }
function toggleUsageSeries(key) {
  key = String(key);
  if (usageHidden.has(key)) usageHidden.delete(key); else usageHidden.add(key);
  persistUsageHidden();
  renderUsageChart();
}

function usageDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function usageRangeRows() {
  const raw = Array.isArray(overviewData?.usageTimeline) ? overviewData.usageTimeline : [];
  const sel = $("#usageDays")?.value || "14";
  if (sel === "all") return raw;
  const n = Number(sel) || 14;
  const map = new Map(raw.map((r) => [r.date, r]));
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - n + 1);
  const rows = [];
  for (let i = 0; i < n; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    const key = usageDateKey(d);
    rows.push(map.get(key) || { date: key, totalTokens: 0, totalCostCny: 0, messages: 0, models: {} });
  }
  return rows;
}
function usageNiceMax(v) {
  if (!Number.isFinite(v) || v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  const f = v / base;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * base;
}
function bindUsageChartHover(box, points, W, H, visible) {
  const svg = box?.querySelector("svg");
  const guide = box?.querySelector("#usageGuide");
  const tip = box?.querySelector(".usage-tooltip");
  if (!svg || !guide || !tip) return;
  const dots = [...box.querySelectorAll(".usage-hover-dot")];
  const hide = () => {
    guide.style.display = "none";
    dots.forEach((d) => { d.style.display = "none"; });
    tip.classList.add("hidden");
  };
  const show = (i) => {
    const p = points[i];
    if (!p) return;
    guide.setAttribute("x1", p.x);
    guide.setAttribute("x2", p.x);
    guide.style.display = "";
    dots.forEach((d) => {
      const y = p.ys[d.dataset.key];
      if (!Number.isFinite(y)) { d.style.display = "none"; return; }
      d.setAttribute("cx", p.x);
      d.setAttribute("cy", y);
      d.style.display = "";
    });
    let html = `<b>${esc(p.r.date)}</b>`;
    visible.forEach((s) => {
      const tok = usageSeriesValue(p.r, s.key, "tokens");
      const cost = usageSeriesValue(p.r, s.key, "cost");
      html += `<div class="usage-tip-row"><i style="background:${s.color}"></i><span title="${esc(s.label)}">${esc(s.label)}</span><b>${esc(fmtTokens(tok))} · ${esc(fmtCost(cost))}</b></div>`;
    });
    html += `<div class="usage-tip-foot">${Number(p.r.messages) || 0} 次模型回应 · 实线 Token / 虚线 费用</div>`;
    tip.innerHTML = html;
    tip.classList.remove("hidden");
    const ys = Object.values(p.ys).filter((y) => Number.isFinite(y));
    const yTop = ys.length ? Math.min(...ys) : T;
    const rect = svg.getBoundingClientRect();
    const left = p.x / W * rect.width;
    const top = yTop / H * rect.height;
    const tw = tip.offsetWidth || 190;
    const th = tip.offsetHeight || 80;
    tip.style.left = `${Math.max(tw / 2 + 4, Math.min(rect.width - tw / 2 - 4, left))}px`;
    tip.style.top = `${Math.max(th + 4, top - 12)}px`;
  };
  box.querySelectorAll(".usage-hit").forEach((hit) => {
    const i = Number(hit.dataset.i);
    hit.addEventListener("pointerenter", () => show(i));
    hit.addEventListener("pointermove", () => show(i));
    hit.addEventListener("pointerleave", hide);
  });
  svg.addEventListener("pointerleave", hide);
}

function renderUsageLegend(series) {
  const box = $("#usageLegend");
  if (!box) return;
  box.innerHTML = series.map((s) => `<button class="usage-legend-item ${usageHidden.has(s.key) ? "off" : ""}" data-key="${esc(s.key)}" title="${esc(s.label)}：点击显示/隐藏该模型的 Token 与费用曲线"><i style="background:${s.color}"></i><span>${esc(s.label)}</span></button>`).join("")
    + `<span class="usage-legend-hint">实线 Token · 虚线 费用 · 左轴 Token / 右轴 费用</span>`;
  box.querySelectorAll(".usage-legend-item").forEach((btn) => {
    btn.addEventListener("click", () => toggleUsageSeries(btn.dataset.key));
  });
}

function renderUsageChart() {
  const box = $("#usageChart");
  if (!box) return;
  const source = $("#usageSource");
  if (source) source.textContent = `${overviewData?.usageSource || "按消息时间归入自然日"} · 员工累计重置不影响 · 左轴 Token / 右轴 费用`;
  const rows = usageRangeRows();
  const allSeries = usageSeries();
  const visible = allSeries.filter((s) => !usageHidden.has(s.key));
  renderUsageLegend(allSeries);
  const hasData = rows.some((r) => visible.some((s) => USAGE_KINDS.some((k) => usageSeriesValue(r, s.key, k) > 0)));
  if (!rows.length || !visible.length || !hasData) {
    box.innerHTML = `<div class="usage-empty">${visible.length ? "所选时间范围内暂无用量记录" : "已隐藏全部曲线，点击上方图例显示"}</div>`;
    renderUsageModelTable();
    return;
  }
  const W = 920, H = 230, L = 58, R = 62, T = 18, B = 32;
  const maxTokens = usageNiceMax(Math.max(...rows.flatMap((r) => visible.map((s) => usageSeriesValue(r, s.key, "tokens")))));
  const maxCost = usageNiceMax(Math.max(...rows.flatMap((r) => visible.map((s) => usageSeriesValue(r, s.key, "cost")))));
  const px = (i) => L + (rows.length === 1 ? (W - L - R) / 2 : i * (W - L - R) / (rows.length - 1));
  const pyTokens = (v) => T + (1 - v / maxTokens) * (H - T - B);
  const pyCost = (v) => T + (1 - v / maxCost) * (H - T - B);
  const points = rows.map((r, i) => ({
    x: px(i), r,
    ys: Object.fromEntries(visible.flatMap((s) => USAGE_KINDS.map((k) => [
      usagePointKey(s.key, k), (k === "cost" ? pyCost : pyTokens)(usageSeriesValue(r, s.key, k)),
    ]))),
  }));
  const total = visible.find((s) => s.total);
  const gradColor = total ? "#94a3b8" : visible[0].color;
  const grids = [0, 1, 2, 3, 4].map((i) => {
    const y = T + (1 - i / 4) * (H - T - B);
    return `<line class="usage-grid-line" x1="${L}" y1="${y}" x2="${W - R}" y2="${y}"/>
      <text class="usage-axis-label" x="${L - 8}" y="${y + 3}" text-anchor="end">${esc(usageValueLabel(maxTokens * i / 4, "tokens"))}</text>
      <text class="usage-axis-label usage-axis-right" x="${W - R + 8}" y="${y + 3}" text-anchor="start">${esc(usageValueLabel(maxCost * i / 4, "cost"))}</text>`;
  }).join("");
  const labelEvery = Math.max(1, Math.ceil(rows.length / 7));
  const labels = rows.map((r, i) => {
    if (i % labelEvery !== 0 && i !== rows.length - 1) return "";
    return `<text class="usage-axis-label" x="${px(i).toFixed(1)}" y="${H - 10}" text-anchor="middle">${esc(r.date.slice(5))}</text>`;
  }).join("");
  const seriesPaths = visible.map((s) => USAGE_KINDS.map((kind) => {
    const pk = usagePointKey(s.key, kind);
    const d = points.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.ys[pk].toFixed(1)}`).join(" ");
    const area = kind === "tokens" && s.total
      ? `<path d="${d} L${points[points.length - 1].x.toFixed(1)},${H - B} L${points[0].x.toFixed(1)},${H - B} Z" fill="url(#usageAreaGrad)"/>`
      : "";
    const dots = kind === "tokens" && rows.length <= 31 ? points.map((p) => `<circle class="usage-series-dot" cx="${p.x.toFixed(1)}" cy="${p.ys[pk].toFixed(1)}" r="2.2" style="stroke:${s.color}"><title>${esc(p.r.date)} · ${esc(s.label)} · ${esc(fmtTokens(usageSeriesValue(p.r, s.key, "tokens")))} · ${esc(fmtCost(usageSeriesValue(p.r, s.key, "cost")))}</title></circle>`).join("") : "";
    return `${area}<path class="usage-line ${kind === "cost" ? "usage-line-cost" : ""} ${s.total ? "usage-line-total" : ""}" style="stroke:${s.color}" d="${d}"/>${dots}`;
  }).join("")).join("");
  const hits = points.map((p, i) => {
    const left = i === 0 ? L : (points[i - 1].x + p.x) / 2;
    const right = i === points.length - 1 ? W - R : (p.x + points[i + 1].x) / 2;
    return `<rect class="usage-hit" x="${left.toFixed(1)}" y="${T}" width="${(right - left).toFixed(1)}" height="${H - T - B}" data-i="${i}"></rect>`;
  }).join("");
  const hoverDots = visible.flatMap((s) => USAGE_KINDS.map((kind) => `<circle class="usage-hover-dot" data-key="${esc(usagePointKey(s.key, kind))}" r="${s.total ? 4.5 : 3.8}" style="stroke:${s.color};display:none"/>`)).join("");
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="每日 Token 与费用用量趋势（按模型分线，双轴）">
    <defs><linearGradient id="usageAreaGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${gradColor}" stop-opacity=".22"/><stop offset="100%" stop-color="${gradColor}" stop-opacity="0"/></linearGradient></defs>
    ${grids}${seriesPaths}${labels}
    <line id="usageGuide" class="usage-guide" x1="0" y1="${T}" x2="0" y2="${H - B}" style="display:none"/>
    ${hoverDots}${hits}
  </svg><div class="usage-tooltip hidden"></div>`;
  bindUsageChartHover(box, points, W, H, visible);
  renderUsageModelTable();
}
function renderUsageModelTable() {
  const box = $("#usageModelTable");
  if (!box) return;
  const models = Array.isArray(overviewData?.usageByModel) ? overviewData.usageByModel : [];
  if (!models.length) { box.innerHTML = `<div class="usage-empty" style="min-height:90px">暂无模型用量记录</div>`; return; }
  const total = models.reduce((s, m) => s + (Number(m.totalTokens) || 0), 0);
  box.innerHTML = models.map((m) => {
    const tokens = Number(m.totalTokens) || 0;
    const pct = total ? (tokens / total * 100) : 0;
    const key = `${m.provider}|${m.model}`;
    return `<div class="usage-model-row">
      <div class="usage-model-name"><i class="usage-model-dot" style="background:${usageSeriesColor(key)}"></i><div class="usage-model-text"><b title="${esc(m.label || m.model)}">${esc(m.label || m.model)}</b><small title="${esc(`${m.provider}/${m.model}`)}">${esc(m.provider || "-")}/${esc(m.model || "-")}</small></div></div>
      <div class="mono" title="${Number(m.messages) || 0} 次模型回应">${fmtNum(m.messages || 0)} 次</div>
      <div class="mono" title="${esc(fmtTokensFull(tokens))} tokens">${fmtTokens(tokens)} tok</div>
      <div class="mono" title="${esc(fmtCost(m.totalCostCny || 0))}">${fmtCost(m.totalCostCny || 0)}</div>
      <div class="usage-share"><div class="usage-share-track"><div class="usage-share-fill" style="width:${pct.toFixed(1)}%"></div></div><span class="mono">${pct.toFixed(1)}%</span></div>
    </div>`;
  }).join("");
}

async function loadOverview() {
  const d = await api("/api/overview");
  overviewData = d;
  if (d.fx) adminFx = activeFx(d.fx);
  unlocked = true; // 忽略服务端的旧锁定状态
  syncUnlockUI();

  $("#brandVersion").textContent = `v${d.version}`;
  const fx = activeFx(d.fx);
  const hasOverseas = (d.stats.priceModes || []).some((m) => m === "provider" || m === "catalog");
  const fxSub = hasOverseas
    ? `海外账单汇率 1 USD = ${fx.usdCny} CNY${fx.date ? ` · ${fx.date}` : ""}`
    : "国内模型原生人民币 · DeepSeek 峰谷价";
  const stats = [
    { label: "资源总数", value: fmtNum(d.stats.resources), sub: `${d.stats.enabledResources} 个已启用`, icon: "plug", color: "var(--accent)", soft: "var(--accent-soft)" },
    { label: "历史会话", value: fmtNum(d.stats.sessions), sub: "个 JSONL 会话", icon: "clock", color: "var(--purple)", soft: "var(--purple-soft)" },
    { label: "累计 Token", value: fmtTokens(d.stats.totalTokens), title: `${fmtTokensFull(d.stats.totalTokens)} tokens`, sub: "跨所有会话 · 模型真实返回", icon: "activity", color: "var(--cyan)", soft: "var(--cyan-soft)" },
    { label: "今日实际费用", value: fmtCost(d.stats.todayCostCny), title: `${fmtTokensFull(d.stats.todayTokens)} tokens`, sub: `${fmtTokens(d.stats.todayTokens)} tokens · ${fxSub}`, icon: "zap", color: "var(--green)", soft: "var(--green-soft)" },
    { label: "累计费用", value: fmtCost(d.stats.totalCostCny), sub: "按真实用量折算人民币", icon: "coins", color: "var(--amber)", soft: "var(--amber-soft)" },
  ];
  $("#statGrid").innerHTML = stats.map((s) => `
    <div class="stat-card"${s.title ? ` title="${esc(s.title)}"` : ""}>
      <div class="stat-top"><span class="stat-label">${s.label}</span><span class="stat-icon" style="background:${s.soft};color:${s.color}">${icon(s.icon)}</span></div>
      <div class="stat-value">${s.value}</div>
      <div class="stat-sub">${icon("arrow-right")}${s.sub}</div>
    </div>`).join("");
  renderUsageChart();

  const kv = [
    ["Pi Admin 版本", `v${d.version}`],
    ["工作区", d.workspace],
    ["Agent 目录", d.agentDir],
    ["项目配置目录", d.projectPi],
    ["会话目录", d.sessionDir],
    ["项目已信任", d.trusted ? "是 ✓" : "否"],
    ["默认 Provider", d.defaults.provider],
    ["默认模型", d.defaults.model],
    ["主题", d.defaults.theme],
    ["数据时间", fmtTime(d.now)],
  ];
  $("#envInfo").innerHTML = kv.map(([k, v]) => `<div class="kv"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`).join("");
  window._envInfo = kv;
}

async function copyEnvInfo() {
  const txt = (window._envInfo || []).map(([k, v]) => `${k}: ${v}`).join("\n");
  try { await navigator.clipboard.writeText(txt); toast("环境信息已复制", "ok"); }
  catch { toast("复制失败，请手动选中", "err"); }
}

// ---------- 资源管理 ----------
async function loadResources() {
  const all = await api("/api/resources");
  resourcesCache = all;
  const types = ["all", "extensions", "skills", "prompts", "themes"];
  $("#resourceFilters").innerHTML = types.map((t) =>
    `<button class="filter-chip ${t === currentResourceFilter ? "active" : ""}" data-filter="${t}">${t === "all" ? "全部" : t}</button>`).join("");
  $$("#resourceFilters .filter-chip").forEach((c) => c.addEventListener("click", () => {
    currentResourceFilter = c.dataset.filter;
    $$("#resourceFilters .filter-chip").forEach((x) => x.classList.toggle("active", x === c));
    renderResources();
  }));
  $("#resourceSearch")?.addEventListener("input", renderResources);
  renderResources();
}

function renderResources() {
  const q = ($("#resourceSearch")?.value || "").toLowerCase().trim();
  const list = resourcesCache.filter((r) =>
    (currentResourceFilter === "all" || r.type === currentResourceFilter) &&
    (!q || `${r.name} ${r.pattern} ${r.type}`.toLowerCase().includes(q)));
  $("#resourceCount").textContent = `${list.length} 项`;
  const tbody = $("#resourceTable tbody");
  if (!list.length) {
    tbody.innerHTML = emptyState("inbox", "没有匹配的资源",
      q ? `没有找到与「${esc(q)}」匹配的资源，换个关键词试试。` : `该类型下暂无资源。在 <code>.pi/${currentResourceFilter}/</code> 或 <code>~/.pi/agent/${currentResourceFilter}/</code> 下放置文件后刷新。`);
    return;
  }
  tbody.innerHTML = list.map((r) => {
    const scopeTag = r.scope === "builtin" ? "builtin" : r.scope;
    const statusTag = r.scope === "builtin"
      ? `<span class="tag ${r.enabled ? "on" : "off"}">${r.enabled ? "默认启用" : "已禁用"}</span>`
      : `<span class="switch ${r.enabled ? "on" : ""}" data-id="${esc(r.id)}" title="${r.enabled ? "点击禁用" : "点击启用"}"></span>`;
    return `<tr>
      <td><span class="tag type">${esc(r.type)}</span></td>
      <td><b>${esc(r.name)}</b></td>
      <td><span class="tag scope-${scopeTag}">${esc(scopeTag)}</span></td>
      <td class="mono path-cell" title="${esc(r.pattern)}">${esc(r.pattern)}</td>
      <td>${statusTag}</td>
    </tr>`;
  }).join("");

  $$(".switch").forEach((sw) => {
    sw.disabled = !unlocked;
    sw.addEventListener("click", async () => {
      if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
      const r = resourcesCache.find((x) => x.id === sw.dataset.id);
      const newEnabled = !r.enabled;
      sw.classList.toggle("on", newEnabled);
      toast(`正在${newEnabled ? "启用" : "禁用"} ${r.name}...`);
      try {
        await api("/api/resources/toggle", {
          method: "POST",
          body: JSON.stringify({
            unlocked: true,
            resourceType: r.type,
            scope: r.scope,
            pattern: r.pattern,
            enabled: newEnabled,
            path: r.path,
          }),
        });
        r.enabled = newEnabled;
        toast(`已${newEnabled ? "启用" : "禁用"} ${r.name}，在 Pi 里 /reload 生效`, "ok");
      } catch (e) {
        sw.classList.toggle("on");
        toast(e.message, "err");
      }
    });
  });
}

// ---------- 技能库管理 ----------
let skillLibCache = [];
let skillScopeFilter = "all";
async function loadSkillLib() {
  try {
    skillLibCache = await api("/api/skills");
  } catch (e) { toast(e.message, "err"); skillLibCache = []; }
  const scopes = [["all", "全部"], ["user", "用户级"], ["project", "项目级"]];
  $("#skillScopeFilters").innerHTML = scopes.map(([k, v]) =>
    `<button class="filter-chip ${k === skillScopeFilter ? "active" : ""}" data-skill-scope="${k}">${v}</button>`).join("");
  $$("#skillScopeFilters .filter-chip").forEach((c) => c.addEventListener("click", () => {
    skillScopeFilter = c.dataset.skillScope;
    $$("#skillScopeFilters .filter-chip").forEach((x) => x.classList.toggle("active", x === c));
    renderSkillLib();
  }));
  $("#skillSearch")?.addEventListener("input", renderSkillLib);
  renderSkillLib();
}
function renderSkillLib() {
  const q = ($("#skillSearch")?.value || "").toLowerCase().trim();
  const list = skillLibCache.filter((s) =>
    (skillScopeFilter === "all" || s.scope === skillScopeFilter) &&
    (!q || `${s.name} ${s.description} ${s.slug}`.toLowerCase().includes(q)));
  $("#skillCount").textContent = `${list.length} 项`;
  const tbody = $("#skillTable tbody");
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="6">${emptyState("wand", "还没有技能", "点右上角「新建技能」创建第一个 SKILL.md，或从 QoderWake 导入。")}</td></tr>`;
    return;
  }
  tbody.innerHTML = list.map((s) => `<tr>
    <td><b>${esc(s.name)}</b><div class="cell-sub mono">${esc(s.slug)}</div>${s.description ? `<div class="cell-sub">${esc(s.description.slice(0, 60))}</div>` : ""}</td>
    <td><span class="tag scope-${s.scope}">${s.scope === "user" ? "用户级" : "项目级"}</span></td>
    <td>${s.files?.length ? `<span class="badge">${s.files.length}</span>` : "—"}</td>
    <td class="mono">${(s.size / 1024).toFixed(1)} KB</td>
    <td><span class="switch ${s.enabled ? "on" : ""}" data-skill-id="${esc(s.id)}" title="${s.enabled ? "点击禁用" : "点击启用"}"></span></td>
    <td><div class="row-actions">
      <button class="icon-btn" title="编辑" onclick="openSkillEditor('${esc(s.scope)}','${esc(s.slug)}')"><svg class="icon"><use href="#i-edit"/></svg></button>
      <button class="icon-btn" title="删除" onclick="deleteSkill('${esc(s.scope)}','${esc(s.slug)}','${esc(s.name)}')"><svg class="icon"><use href="#i-trash"/></svg></button>
    </div></td>
  </tr>`).join("");
  $$(".switch[data-skill-id]").forEach((sw) => sw.addEventListener("click", async () => {
    const s = skillLibCache.find((x) => x.id === sw.dataset.skillId);
    if (!s) return;
    const newEnabled = !s.enabled;
    sw.classList.toggle("on", newEnabled);
    try {
      await api("/api/resources/toggle", { method: "POST", body: JSON.stringify({ unlocked: true, resourceType: "skills", scope: s.scope, pattern: `skills/${s.slug}/SKILL.md`, enabled: newEnabled, path: s.path }) });
      s.enabled = newEnabled;
      toast(`已${newEnabled ? "启用" : "禁用"}「${s.name}」，Pi 内 /reload 生效`, "ok");
    } catch (e) { sw.classList.toggle("on"); toast(e.message, "err"); }
  }));
}
async function openSkillEditor(scope = "", slug = "") {
  const editing = !!slug;
  $("#skEditorTitle").textContent = editing ? "编辑技能" : "新建技能";
  $("#skScope").value = scope || "user";
  $("#skSlug").value = slug;
  $("#skSlug").disabled = editing;
  $("#skContent").value = "";
  if (editing) {
    try {
      const d = await api(`/api/skills/content?scope=${encodeURIComponent(scope)}&slug=${encodeURIComponent(slug)}`);
      $("#skContent").value = d.content;
    } catch (e) { toast(e.message, "err"); return; }
  }
  $("#skillEditorModal").classList.remove("hidden");
}
function closeSkillEditor() { $("#skillEditorModal").classList.add("hidden"); }
function fillSkillTemplate() {
  const name = $("#skSlug").value.trim() || "我的技能";
  $("#skContent").value = `---\nname: ${name}\ndescription: 这个技能解决什么问题、何时使用\n---\n\n# ${name}\n\n## 使用场景\n描述何时应该加载这个技能。\n\n## 操作步骤\n1. 第一步\n2. 第二步\n\n## 注意事项\n- 约束与边界\n`;
}
async function submitSkillEditor() {
  const scope = $("#skScope").value, slug = $("#skSlug").value.trim(), content = $("#skContent").value;
  if (!slug) { toast("请填写技能标识", "err"); return; }
  if (!content.trim()) { toast("SKILL.md 内容不能为空", "err"); return; }
  try {
    await api("/api/skills/save", { method: "POST", body: JSON.stringify({ unlocked: true, scope, slug, content }) });
    closeSkillEditor(); toast("技能已保存，Pi 内 /reload 生效", "ok");
    inheritOptionsCache = null; // 技能列表变了，继承选择器需刷新
    loadSkillLib();
  } catch (e) { toast(e.message, "err"); }
}
async function deleteSkill(scope, slug, name) {
  if (!await appConfirm({ title: "删除技能", message: `确认删除技能「${name}」？会删除整个技能目录及其附加文件，删除前会备份到 admin/.backups/。`, okText: "确认删除", tone: "danger" })) return;
  try {
    await api("/api/skills/delete", { method: "POST", body: JSON.stringify({ unlocked: true, scope, slug }) });
    toast("技能已删除（已备份）", "ok");
    inheritOptionsCache = null;
    loadSkillLib();
  } catch (e) { toast(e.message, "err"); }
}

// ---------- SOP 模板管理 ----------
let sopTplCache = [];
let sopEditingId = null;
let sopDraftSteps = [];
const SOP_ROLES = [["product", "产品"], ["developer", "研发"], ["tester", "测试"], ["manager", "管理"], ["ops", "运营"]];
async function loadSopTemplates() {
  try { sopTplCache = await api("/api/org/sops"); }
  catch (e) { toast(e.message, "err"); sopTplCache = []; }
  $("#sopTplSearch")?.addEventListener("input", renderSopTplGrid);
  renderSopTplGrid();
}
function renderSopTplGrid() {
  const q = ($("#sopTplSearch")?.value || "").toLowerCase().trim();
  const list = sopTplCache.filter((s) => !q || `${s.name} ${s.description} ${s.id}`.toLowerCase().includes(q));
  const grid = $("#sopTplGrid");
  if (!list.length) {
    grid.innerHTML = emptyState("layers", "没有模板", q ? "换个关键词试试。" : "点右上角「新建模板」创建第一个 SOP 流程。");
    return;
  }
  grid.innerHTML = list.map((s) => {
    const roleSet = [...new Set((s.steps || []).map((st) => st.role).filter(Boolean))];
    const skillSet = [...new Set((s.steps || []).map((st) => st.skill).filter(Boolean))];
    return `<div class="sop-tpl-card">
      <div class="stc-head"><div><h3>${esc(s.name)}</h3><div class="stc-id mono">${esc(s.id)}</div></div>
        <div class="stc-actions">
          <button class="icon-btn" title="复制模板" onclick="copySopTemplate('${esc(s.id)}')"><svg class="icon"><use href="#i-copy"/></svg></button>
          <button class="icon-btn" title="编辑" onclick="openSopTemplateModal('${esc(s.id)}')"><svg class="icon"><use href="#i-edit"/></svg></button>
          <button class="icon-btn" title="删除" onclick="deleteSopTemplate('${esc(s.id)}','${esc(s.name)}')"><svg class="icon"><use href="#i-trash"/></svg></button>
        </div>
      </div>
      <p class="stc-desc">${esc(s.description || "（无描述）")}</p>
      <div class="stc-flow">${(s.steps || []).map((st, i) => `<span class="stc-step">${i + 1}.${esc(st.name)}</span>`).join(`<svg class="icon stc-arrow"><use href="#i-arrow-right"/></svg>`)}</div>
      <div class="stc-meta">
        <span><svg class="icon"><use href="#i-layers"/></svg>${(s.steps || []).length} 阶段</span>
        ${roleSet.length ? `<span><svg class="icon"><use href="#i-users"/></svg>${roleSet.map((r) => SOP_ROLES.find((x) => x[0] === r)?.[1] || r).join("/")}</span>` : ""}
        ${skillSet.length ? `<span title="${esc(skillSet.join(", "))}"><svg class="icon"><use href="#i-wand"/></svg>${skillSet.length} 技能</span>` : ""}
      </div>
    </div>`;
  }).join("");
}
function openSopTemplateModal(id = "") {
  const t = id ? sopTplCache.find((x) => x.id === id) : null;
  sopEditingId = t?.id || null;
  $("#sopTplTitle").textContent = t ? "编辑模板" : "新建模板";
  $("#stId").value = t?.id || "";
  $("#stId").disabled = !!t;
  $("#stName").value = t?.name || "";
  $("#stDesc").value = t?.description || "";
  $("#stSource").value = t?.source || "";
  sopDraftSteps = t ? structuredClone(t.steps || []) : [];
  renderSopDraftSteps();
  $("#sopTplModal").classList.remove("hidden");
}
function closeSopTemplateModal() { $("#sopTplModal").classList.add("hidden"); }
function renderSopDraftSteps() {
  const box = $("#stSteps");
  if (!sopDraftSteps.length) { box.innerHTML = `<div class="board-empty">还没有阶段，点「添加阶段」开始。</div>`; return; }
  box.innerHTML = sopDraftSteps.map((st, i) => `<div class="sop-step-item" data-i="${i}">
    <div class="ssi-head"><span class="ssi-num">${i + 1}</span>
      <input class="ssi-name" value="${esc(st.name || "")}" placeholder="阶段名称" oninput="sopStepField(${i},'name',this.value)">
      <div class="ssi-btns">
        <button class="icon-btn" title="上移" ${i === 0 ? "disabled" : ""} onclick="sopStepMove(${i},-1)"><svg class="icon"><use href="#i-chevron" style="transform:rotate(-90deg)"/></svg></button>
        <button class="icon-btn" title="下移" ${i === sopDraftSteps.length - 1 ? "disabled" : ""} onclick="sopStepMove(${i},1)"><svg class="icon"><use href="#i-chevron" style="transform:rotate(90deg)"/></svg></button>
        <button class="icon-btn" title="删除阶段" onclick="sopStepRemove(${i})"><svg class="icon"><use href="#i-trash"/></svg></button>
      </div>
    </div>
    <div class="ssi-grid">
      <div class="form-row"><label>角色</label><select onchange="sopStepField(${i},'role',this.value)">${SOP_ROLES.map(([v, l]) => `<option value="${v}" ${st.role === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
      <div class="form-row"><label>技能<span>可选，skill 名</span></label><input value="${esc(st.skill || "")}" placeholder="例如 planning" oninput="sopStepField(${i},'skill',this.value)"></div>
    </div>
    <div class="form-row"><label>阶段指令<span>支持 {{goal}} 与 {{prev}} 占位符</span></label><textarea rows="3" placeholder="告诉员工这个阶段要做什么、产出什么" oninput="sopStepField(${i},'instruction',this.value)">${esc(st.instruction || "")}</textarea></div>
    <div class="form-row"><label>验收标准<span>可证伪的完成条件</span></label><textarea rows="2" placeholder="什么样的产出算通过" oninput="sopStepField(${i},'acceptance',this.value)">${esc(st.acceptance || "")}</textarea></div>
  </div>`).join("");
}
function sopStepField(i, key, val) { if (sopDraftSteps[i]) sopDraftSteps[i][key] = val; }
function sopStepAdd() {
  sopDraftSteps.push({ id: `s${Date.now().toString(36)}`, name: "新阶段", role: "developer", skill: "", instruction: "", acceptance: "" });
  renderSopDraftSteps();
}
function sopStepRemove(i) { sopDraftSteps.splice(i, 1); renderSopDraftSteps(); }
function sopStepMove(i, dir) {
  const j = i + dir;
  if (j < 0 || j >= sopDraftSteps.length) return;
  [sopDraftSteps[i], sopDraftSteps[j]] = [sopDraftSteps[j], sopDraftSteps[i]];
  renderSopDraftSteps();
}
async function submitSopTemplate() {
  const id = $("#stId").value.trim(), name = $("#stName").value.trim();
  if (!id || !name) { toast("模板 ID 和名称必填", "err"); return; }
  if (!sopDraftSteps.length) { toast("至少添加一个阶段", "err"); return; }
  if (sopDraftSteps.some((s) => !s.name?.trim())) { toast("每个阶段都要有名称", "err"); return; }
  const tpl = {
    id, name,
    description: $("#stDesc").value.trim(),
    source: $("#stSource").value.trim(),
    steps: sopDraftSteps.map((s, i) => ({
      id: s.id || `s${i + 1}`, name: s.name.trim(), role: s.role || "developer",
      skill: (s.skill || "").trim(), instruction: s.instruction || "", acceptance: s.acceptance || "",
    })),
  };
  const next = [...sopTplCache.filter((x) => x.id !== id), tpl];
  // 保持原顺序：编辑时原位替换，新建时追加
  if (sopEditingId) {
    const idx = sopTplCache.findIndex((x) => x.id === sopEditingId);
    if (idx >= 0) { next.pop(); next.splice(idx, 0, tpl); }
  }
  try {
    await api("/api/org/sops", { method: "POST", body: JSON.stringify({ unlocked: true, sops: next }) });
    closeSopTemplateModal(); toast("模板已保存（已备份原模板库）", "ok");
    inheritOptionsCache = null; // 工作流选项需刷新
    loadSopTemplates();
  } catch (e) { toast(e.message, "err"); }
}
async function copySopTemplate(id) {
  const t = sopTplCache.find((x) => x.id === id);
  if (!t) return;
  const copy = structuredClone(t);
  copy.id = `${t.id}_copy_${Date.now().toString(36)}`;
  copy.name = `${t.name}（副本）`;
  copy.steps = (copy.steps || []).map((s, i) => ({ ...s, id: `s${i + 1}` }));
  try {
    await api("/api/org/sops", { method: "POST", body: JSON.stringify({ unlocked: true, sops: [...sopTplCache, copy] }) });
    toast("模板已复制", "ok"); inheritOptionsCache = null; loadSopTemplates();
  } catch (e) { toast(e.message, "err"); }
}
async function deleteSopTemplate(id, name) {
  if (!await appConfirm({ title: "删除模板", message: `确认删除 SOP 模板「${name}」？已启动的流程不受影响，删除前会备份整个模板库。`, okText: "确认删除", tone: "danger" })) return;
  try {
    await api("/api/org/sops", { method: "POST", body: JSON.stringify({ unlocked: true, sops: sopTplCache.filter((x) => x.id !== id) }) });
    toast("模板已删除", "ok"); inheritOptionsCache = null; loadSopTemplates();
  } catch (e) { toast(e.message, "err"); }
}
function exportSops() {
  const blob = new Blob([JSON.stringify(sopTplCache, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `sops-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast("模板已导出", "ok");
}

// ---------- 设置编辑 ----------
async function loadSettings() {
  const scope = $("#settingScope").value;
  const file = $("#settingFile").value;
  try {
    const d = await api(`/api/settings?scope=${scope}&file=${file}`);
    $("#settingsTitle").textContent = `${file}.json`;
    $("#settingsPath").textContent = d.exists ? d.path : `${d.path}（尚不存在）`;
    $("#settingsEditor").value = d.exists ? JSON.stringify(d.data, null, 2) : "";
    if (!d.exists) toast("文件尚不存在，可直接编辑并保存创建", "");
  } catch (e) { toast(e.message, "err"); }
}

async function saveSettings() {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  let data;
  try { data = JSON.parse($("#settingsEditor").value); }
  catch (e) { toast(`JSON 格式错误：${e.message}`, "err"); return; }
  const scope = $("#settingScope").value;
  const file = $("#settingFile").value;
  try {
    const r = await api("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ unlocked: true, scope, file, data }),
    });
    toast(`已保存${r.backup ? "（原文件已备份）" : ""}，在 Pi 里 /reload 生效`, "ok");
    $("#settingsPath").textContent = r.path;
  } catch (e) { toast(e.message, "err"); }
}

async function copySettings() {
  const txt = $("#settingsEditor").value;
  try { await navigator.clipboard.writeText(txt); toast("已复制到剪贴板", "ok"); }
  catch { toast("复制失败，请手动选中", "err"); }
}

$("#settingScope").addEventListener("change", loadSettings);
$("#settingFile").addEventListener("change", loadSettings);

// ---------- 会话自动清理 ----------
let retentionData = null;
function retentionFmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

async function loadRetention() {
  try {
    retentionData = await api("/api/session/retention");
    const { cfg, candidates, expiredCount, expiredBytes, totalCount, totalBytes, recentRuns, autoCount, autoExpiredCount } = retentionData;
    $("#retentionEnabled").checked = cfg.enabled;
    $("#retentionDays").value = String(cfg.days);
    $("#retentionMinKeep").value = String(cfg.minKeep);
    $("#retentionAutoEnabled").checked = !!cfg.autoEnabled;
    $("#retentionAutoDays").value = String(cfg.autoDays);
    const autoField = $("#retentionAutoField");
    if (autoField) autoField.style.opacity = cfg.autoEnabled ? "1" : ".45";
    const autoNote = cfg.autoEnabled ? ` · 自主任务 ${cfg.autoDays} 天（${autoExpiredCount || 0} 条待清）` : "";
    $("#retentionSummary").textContent = cfg.enabled
      ? `${cfg.days} 天 · 保留 ${cfg.minKeep} 条 · ${expiredCount} 条待清理${autoNote}`
      : `未启用 · ${totalCount} 条 / ${retentionFmtBytes(totalBytes)}`;
    const expired = candidates.filter((c) => c.expired);
    $("#retentionCandidates").innerHTML = expired.length
      ? `<div class="retention-list-head">待清理 ${expired.length} 条 · 可释放 ${retentionFmtBytes(expiredBytes)}</div>`
        + expired.map((c) => `<div class="retention-row"><span class="retention-name" title="${esc(c.file)}">${c.isAuto ? '<span class="retention-tag-auto">自主</span> ' : ""}${esc(c.name)}</span><span class="retention-meta">闲置 ${c.idleDays} 天 · ${retentionFmtBytes(c.bytes)}</span></div>`).join("")
      : `<div class="retention-empty">${cfg.enabled ? "当前没有过期会话" : "自动清理未启用，暂无过期会话预览"}</div>`;
    const last = recentRuns[0];
    $("#retentionLastRun").innerHTML = last
      ? `上次清理：${esc(String(last.at || "").slice(0, 16).replace("T", " "))} · ${last.reason === "schedule" ? "自动" : "手动"} · 删除 ${last.deleted} 条 / 释放 ${retentionFmtBytes(last.freedBytes)}`
      : "尚未执行过清理";
  } catch (e) { toast(e.message, "err"); }
}

// 自主任务开关联动天数下拉的可用性（一次绑定）
(function bindRetentionAutoToggle() {
  document.addEventListener("change", (e) => {
    if (e.target?.id !== "retentionAutoEnabled") return;
    const f = $("#retentionAutoField");
    if (f) f.style.opacity = e.target.checked ? "1" : ".45";
  });
})();

async function saveRetention() {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  try {
    await api("/api/session/retention", {
      method: "PUT",
      body: JSON.stringify({
        unlocked: true,
        enabled: $("#retentionEnabled").checked,
        days: Number($("#retentionDays").value),
        minKeep: Number($("#retentionMinKeep").value),
        autoEnabled: $("#retentionAutoEnabled").checked,
        autoDays: Number($("#retentionAutoDays").value),
      }),
    });
    toast("清理策略已保存", "ok");
    await loadRetention();
  } catch (e) { toast(e.message, "err"); }
}

function openRetentionConfirm() {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  const d = retentionData;
  if (!d || !d.expiredCount) { toast("当前没有过期会话可清理", ""); return; }
  $("#retentionConfirmCount").textContent = `${d.expiredCount} 条`;
  $("#retentionConfirmBytes").textContent = retentionFmtBytes(d.expiredBytes);
  $("#retentionConfirmModal").classList.remove("hidden");
}
function closeRetentionConfirm() { $("#retentionConfirmModal").classList.add("hidden"); }

async function submitRetentionNow() {
  closeRetentionConfirm();
  try {
    const r = await api("/api/session/retention/run", { method: "POST", body: JSON.stringify({ unlocked: true }) });
    toast(r.skipped === "disabled" ? "自动清理未启用，未删除任何会话" : `已清理 ${r.deleted} 条，释放 ${retentionFmtBytes(r.freedBytes)}`, "ok");
    await loadRetention();
    if (chatFile) await loadSessions();
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 备份快照清理 ----------
let backupScanData = null;
function backupFmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

async function loadBackupScan() {
  try {
    backupScanData = await api("/api/backup/scan");
    const { days, totalDirs, totalFiles, totalBytes, oldest, newest } = backupScanData;
    $("#backupScanSummary").textContent = totalDirs
      ? `${totalDirs} 批 · ${totalFiles} 份 · ${backupFmtBytes(totalBytes)}`
      : "无备份";
    const rows = days.map((d) =>
      `<div class="retention-row"><span class="retention-name">${esc(d.date)}</span><span class="retention-meta">${d.dirs} 批 / ${d.files} 份 · ${backupFmtBytes(d.bytes)}</span></div>`
    ).join("");
    $("#backupScanList").innerHTML = rows
      ? `<div class="retention-list-head">共 ${totalDirs} 批 · ${backupFmtBytes(totalBytes)}${oldest ? ` · ${esc(oldest.slice(0, 10))} ~ ${esc(newest.slice(0, 10))}` : ""}</div>` + rows
      : `<div class="retention-empty">当前没有备份快照</div>`;
  } catch (e) { toast(e.message, "err"); }
}

// 计算当前选择对应的待删批次与可释放字节（与后端同口径：严格早于 cutoff 的日期）
function backupCleanupPlan() {
  const d = backupScanData;
  if (!d) return null;
  const sel = $("#backupCutoff").value;
  let cutoff = null;
  if (sel === "all") {
    return { sel, label: "全部备份", dirs: d.totalDirs, files: d.totalFiles, bytes: d.totalBytes };
  }
  const days = Number(sel);
  cutoff = backupCutoffDateLocal(days);
  const hit = d.days.filter((x) => x.date < cutoff);
  return {
    sel, days, cutoff,
    label: `${days} 天前（${cutoff} 之前）`,
    dirs: hit.reduce((s, x) => s + x.dirs, 0),
    files: hit.reduce((s, x) => s + x.files, 0),
    bytes: hit.reduce((s, x) => s + x.bytes, 0),
  };
}
function backupCutoffDateLocal(days) {
  const dt = new Date();
  dt.setDate(dt.getDate() - days);
  const p = (n) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}`;
}

function openBackupCleanupConfirm() {
  if (!backupScanData) { toast("请先刷新备份预览", ""); return; }
  const plan = backupCleanupPlan();
  if (!plan || !plan.dirs) { toast("所选范围内没有可清理的备份", ""); return; }
  $("#backupConfirmRange").textContent = `${plan.label} · ${plan.dirs} 批`;
  $("#backupConfirmBytes").textContent = backupFmtBytes(plan.bytes);
  $("#backupCleanupModal").dataset.sel = plan.sel;
  $("#backupCleanupModal").classList.remove("hidden");
}
function closeBackupCleanupConfirm() { $("#backupCleanupModal").classList.add("hidden"); }

async function submitBackupCleanup() {
  const sel = $("#backupCleanupModal").dataset.sel;
  closeBackupCleanupConfirm();
  try {
    const body = sel === "all" ? { cutoffDate: "all", unlocked: true } : { days: Number(sel), unlocked: true };
    const r = await api("/api/backup/cleanup", { method: "POST", body: JSON.stringify(body) });
    toast(r.deletedDirs ? `已删除 ${r.deletedDirs} 批备份，释放 ${backupFmtBytes(r.freedBytes)}` : "没有可删除的备份", "ok");
    await loadBackupScan();
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 会话中心：三栏联动（员工 / 群 / 会话 / 对话）----------
let sessionsCache = [];
let groupsCache = [];                 // 协作群（作为一类会话归属）
let groupChatsCache = [];             // 群聊会话：一群多条，按 groupId 归属
let groupPreviews = {};               // channel -> { preview, lastTs, count, sopStatus }
let sessionSelectedEmp = "__all__";   // 左侧筛选：__all__ | __me__ | group:<id> | emp-xxx
let sessionTaskTab = "chat";          // 会话类型：chat 对话任务 | auto 自动任务（触发器/群唤醒/SOP 派活）
let sessionActiveOwner = "";          // 当前打开会话的归属（与筛选独立）：__me__ | group:<id> | emp-xxx
let chatAgentId = "";                 // 当前助手消息对应的员工 id（普通会话为空），用于左侧实时工作状态
// 群聊状态：host = modal（团队页弹层） | session（会话中心右栏）
const gcState = { groupId: "", chatId: "main", sending: false, host: "modal", lastUserText: "" };
const gcPendingReplies = new Map();   // taskId -> 正在回应的占位气泡 DOM，正式回应到达时替换
const MAIN_CHAT_ID = "main";
/** 生成群聊会话频道（与后端 groupChatChannel 保持一致） */
function groupChatChannel(groupId, chatId) {
  const c = String(chatId || MAIN_CHAT_ID);
  return c === MAIN_CHAT_ID ? `group:${groupId}` : `group:${groupId}#${c}`;
}
function groupChatName(groupId, chatId) {
  const c = groupChatsCache.find((x) => x.groupId === groupId && x.id === String(chatId || MAIN_CHAT_ID));
  return c?.name || (groupsCache.find((g) => g.id === groupId)?.name || "群聊");
}
// 群 SOP：流程模板 + 当前运行实例
// runs：本群所有进行中的流程；activeRunId：面板当前查看的流程；run：由 runs 派生，兼容旧代码
const gcSopState = { runs: [], run: null, activeRunId: "", templates: [], collapsed: true, selectedTpl: "", selectedStep: null, busy: false, mode: "template", plan: null, planRisk: null };
let gcSopTraceTick = null; // 执行轨迹「执行中」实时行刷新定时器

/** 把群聊会话转换成会话卡片结构，和 Pi 会话混排展示（一个群可有多条） */
function groupSessions() {
  const out = [];
  for (const g of groupsCache) {
    const chats = groupChatsCache.filter((c) => c.groupId === g.id);
    const list = chats.length ? chats : [{ id: MAIN_CHAT_ID, groupId: g.id, name: "群聊", system: true }];
    for (const c of list) {
      const channel = groupChatChannel(g.id, c.id);
      const p = groupPreviews[channel] || {};
      out.push({
        isGroup: true,
        groupId: g.id,
        chatId: c.id,
        id: c.id,
        file: channel,
        // 子会话卡片已经嵌在所属群下，名称只留子会话名；群名另存用于搜索
        name: c.id === MAIN_CHAT_ID ? (g.name || g.id) : (c.name || "新子会话"),
        groupName: g.name || g.id,
        chatName: c.name,
        isMainChat: c.id === MAIN_CHAT_ID,
        preview: p.preview || (c.id === MAIN_CHAT_ID ? (g.description || "群聊 · 点击开始对话") : "新群聊 · 点击开始对话"),
        lastTs: p.lastTs || c.createdAt || g.updatedAt || g.createdAt,
        messages: p.count || 0,
        sopStatus: p.sopStatus || "",
        sopCount: p.sopCount || 0,
      });
    }
  }
  return out;
}
/** 某群下的群聊会话卡片（左栏归属筛选与群聊切换用） */
function groupChatSessionsFor(groupId) {
  const gid = String(groupId || "").replace(/^group:/, "");
  return groupSessions().filter((s) => s.groupId === gid);
}

/**
 * 自动任务判定：优先用后端 origin 标记；旧会话（服务未重启时也没有该字段）
 * 用会话名 / 首条 prompt 兜底，保证分类立即生效。
 */
function isAutoSession(s) {
  if (!s) return false;
  const name = String(s.name || "");
  // 任务会话一律按「是不是触发器那次扫描执行」判定：
  // 旧数据曾把派发工单、群聊唤醒、SOP 派活都标成 auto，这里统一纠正为对话任务
  if (/^任务\s*·\s*/.test(name)) return /^任务\s*·\s*Redmine 定时扫描派发/.test(name);
  return s.origin === "auto";
}

/** 群聊 @ 唤醒产生的任务会话：是群聊的执行记录，不再作为员工独立会话重复出现 */
function isGroupReplySession(s) {
  return /^任务\s*·\s*群聊回应\s*·/.test(String(s?.name || ""));
}
/** 群 SOP 阶段派活产生的会话：属于协作群流程，不是员工的个人对话 */
function isSopTaskSession(s) {
  return /^任务\s*·\s*SOP\s*·/.test(String(s?.name || ""));
}
/** 从首条 prompt「# 群聊发言：<群名>」反推归属群，兼容旧会话没有 adminGroupId 的情况 */
function groupReplyGroupId(s) {
  const m = String(s?.preview || "").match(/^#\s*群聊发言[：:]\s*([^\n]+)/m);
  if (!m) return "";
  const label = m[1].trim();
  const g = groupsCache.find((x) => label === (x.name || x.id) || label.startsWith(`${x.name || x.id} `));
  return g?.id || "";
}

/** 按指定「归属 + 会话类型」取会话；tab 计数与列表共用同一口径 */
function sessSessionsForTab(emp, tab) {
  // 群聊回应 / SOP 阶段派活都是「执行记录」：回复与结论都写在群里，
  // 完整会话在群聊的「执行记录」面板查看，会话列表（员工/群/全部/我的）一律不再列。
  const isExecRecord = (s) => isGroupReplySession(s) || isSopTaskSession(s);
  // 自动任务单独一类：触发器定时任务
  const sessions = tab === "auto"
    ? sessionsCache.filter((s) => isAutoSession(s) && !isExecRecord(s))
    : sessionsCache.filter((s) => !isAutoSession(s) && !isExecRecord(s));
  if (tab === "auto") {
    if (emp === "__all__") return sessions;
    if (emp === "__me__") return sessions.filter((s) => !s.employeeId && !s.groupId);
    if (emp.startsWith("group:")) return [];
    return sessions.filter((s) => s.employeeId === emp);
  }
  const owned = sessions;
  if (emp === "__all__") return [...owned, ...groupSessions()];
  if (emp === "__me__") return owned.filter((s) => !s.employeeId && !s.groupId);
  if (emp.startsWith("group:")) {
    const gid = emp.slice(6);
    // 该群所有群聊会话 + 手动新建的群归属 Pi 会话（执行记录不在这里）
    return [...groupSessions().filter((s) => s.groupId === gid), ...owned.filter((s) => s.groupId === gid)];
  }
  return owned.filter((s) => s.employeeId === emp);
}

function sessSessionsForEmp(emp) {
  return sessSessionsForTab(emp, sessionTaskTab);
}

/** 会话类型 tab 的计数与选中态 */
function renderSessionTaskTabs() {
  // 与列表同口径：只统计当前归属（全部/我的/某员工/某群）下的会话，切换员工时同步变化
  const chatN = sessSessionsForTab(sessionSelectedEmp, "chat").length;
  const autoN = sessSessionsForTab(sessionSelectedEmp, "auto").length;
  const $chat = $("#tabCountChat"), $auto = $("#tabCountAuto");
  if ($chat) $chat.textContent = chatN;
  if ($auto) $auto.textContent = autoN;
  for (const btn of $$("#sessionTaskTabs .sess-task-tab")) {
    const on = btn.dataset.tab === sessionTaskTab;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  }
  const search = $("#sessionSearch");
  if (search) search.placeholder = sessionTaskTab === "auto" ? "搜索自动任务…" : "搜索会话…";
}

/** 切换对话任务 / 自动任务：清掉当前对话，默认打开新分类第一条 */
function selectSessionTaskTab(tab) {
  if (tab !== "chat" && tab !== "auto") return;
  if (sessionTaskTab === tab) return;
  sessionTaskTab = tab;
  // 群归属只在对话任务里存在，切到自动任务时回到「全部会话」
  if (tab === "auto" && sessionSelectedEmp.startsWith("group:")) sessionSelectedEmp = "__all__";
  sessionActiveOwner = "";
  closeSessionMenu();
  if (chatES) { try { chatES.close(); } catch {} chatES = null; }
  chatFile = null;
  if (gcState.groupId && gcState.host === "session") closeGroupChat();
  $("#sessionDetailPanel").classList.add("hidden");
  $("#sessionChatEmpty").classList.remove("hidden");
  chatSetRunning(false);
  renderSessionTaskTabs();
  renderSessionEmpList();
  renderSessions();
  const first = filteredSessionsForEmp(sessionSelectedEmp)[0];
  if (first?.isGroup) viewGroupSession(first.groupId, first.chatId);
  else if (first) viewSession(first.file, first.name);
}

/** 当前归属 + 搜索框过滤后的会话列表（列表渲染与自动选中共用） */
function filteredSessionsForEmp(emp) {
  const q = ($("#sessionSearch")?.value || "").toLowerCase().trim();
  const list = sessSessionsForEmp(emp);
  if (!q) return list;
  return list.filter((s) => `${s.name} ${s.groupName || ""} ${s.cwd || ""} ${s.employeeId || ""} ${s.id}`.toLowerCase().includes(q));
}

/** 会话归属键：群会话 > 群聊回应执行记录 > 员工会话 > 我的会话 */
function sessionOwnerKey(s) {
  if (!s) return "";
  if (s.isGroup || s.groupId) return `group:${s.groupId}`;
  if (isGroupReplySession(s)) {
    const gid = groupReplyGroupId(s);
    if (gid) return `group:${gid}`;
  }
  if (s.employeeId) return s.employeeId;
  return "__me__";
}

/** 员工静态状态：在职 / 归档 / 空闲；实时「工作中」另算，避免把人事状态覆盖掉 */
function employeeStaticStatus(e) {
  if (!e) return "空闲";
  if (e.status === "archived") return "已归档";
  if (e.status === "active") return "在职";
  return "空闲";
}

/** 会话卡片/员工列表共用的归属名，供实时状态徽标使用 */
function sessionOwnerLabel(s) {
  const key = sessionOwnerKey(s);
  if (key === "__me__") return "我";
  if (key.startsWith("group:")) return groupsCache.find((g) => `group:${g.id}` === key)?.name || "群聊";
  return employeesCache.find((e) => e.id === key)?.name || key;
}

/** 左侧员工列表：只改写状态文案，不整栏重绘，避免聊天时列表滚动位置跳动 */
function chatUpdateOwnerStatus() {
  const emps = Array.isArray(employeesCache) ? employeesCache : [];
  $$("#sessionEmpList .sess-emp-item[data-owner-key]").forEach((el) => {
    const e = emps.find((x) => x.id === el.dataset.ownerKey);
    if (!e) return;
    const working = !!chatStreaming && chatAgentId === e.id;
    el.classList.toggle("working", working);
    const small = el.querySelector(".sess-emp-meta small");
    if (small) small.textContent = `${e.role || "员工"} · ${working ? "工作中" : employeeStaticStatus(e)}`;
  });
}

/** 中间会话卡片：当前正在生成的那条显示「归属 · 工作中」 */
function chatUpdateSessionOwnerStatus() {
  const list = Array.isArray(sessionsCache) ? sessionsCache : [];
  $$("#sessionConvList .sess-conv-item[data-file]").forEach((el) => {
    const chip = el.querySelector(".sess-conv-owner");
    if (!chip) return;
    const s = list.find((x) => x.file === el.dataset.file);
    if (!s) return;
    const working = !!chatStreaming && chatFile === s.file;
    const name = sessionOwnerLabel(s);
    chip.classList.toggle("working", working);
    chip.textContent = working ? `${name} · 工作中` : name;
  });
}

function renderSessionEmpList(revealOwner = false) {
  const emps = Array.isArray(employeesCache) ? employeesCache : [];
  const item = (id, name, sub, count, cls, ops = "") => {
    const isOwner = !!sessionActiveOwner && sessionActiveOwner === id;
    return `
    <div class="sess-emp-item ${cls || ""} ${count === 0 ? "zero" : ""} ${sessionSelectedEmp === id ? "active" : ""} ${isOwner ? "session-owner" : ""}" data-owner-key="${esc(id)}" role="button" tabindex="0"
      onclick='selectSessionEmp(${JSON.stringify(id)})'
      onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();selectSessionEmp(${JSON.stringify(id)})}">
      <span class="sess-emp-avatar">${esc(String(name || "?").slice(0, 1).toUpperCase())}${isOwner ? `<span class="sess-emp-owner-dot" title="当前打开的会话属于这里"></span>` : ""}</span>
      <span class="sess-emp-meta"><b>${esc(name || id)}</b><small>${esc(sub)}</small></span>
      ${ops}
      <span class="sess-emp-count">${count}</span>
    </div>`;
  };
  let html = item("__all__", "全部会话", sessionTaskTab === "auto" ? "所有自动任务会话" : "所有员工与我的会话", sessSessionsForEmp("__all__").length, "");
  html += `<div class="sess-emp-divider"></div><div class="sess-emp-label">我</div>`;
  html += item("__me__", "我的会话", "普通 / 非员工会话", sessSessionsForEmp("__me__").length, "me");
  html += `<div class="sess-emp-divider"></div><div class="sess-emp-label">数字员工</div>`;
  if (!emps.length) html += `<div style="padding:8px 10px;font-size:11px;color:var(--text-3)">还没有员工，可在「员工管理」创建</div>`;
  for (const e of emps) {
    const status = employeeStaticStatus(e);
    const ops = `<span class="sess-emp-ops">
      <button class="icon-btn" title="编辑员工" onclick='event.stopPropagation();openEmployeeModal(${JSON.stringify(e.id)})'>${icon("edit")}</button>
      <button class="icon-btn" title="员工工作台（记忆/技能/权限/任务/对话）" onclick='event.stopPropagation();openEmpDetail(${JSON.stringify(e.id)})'>${icon("sparkle")}</button>
    </span>`;
    html += item(e.id, e.name || e.id, `${e.role || "员工"} · ${status}`, sessSessionsForEmp(e.id).length, "", ops);
  }
  if (sessionTaskTab !== "auto") {
    html += `<div class="sess-emp-divider"></div><div class="sess-emp-label">协作群</div>`;
    if (!groupsCache.length) html += `<div style="padding:8px 10px;font-size:11px;color:var(--text-3)">还没有团队，可在「团队 Group」创建</div>`;
    for (const g of groupsCache) {
      const gid = `group:${g.id}`;
      const members = [...new Set([...(g.members || []), g.leader].filter(Boolean))];
      const ops = `<span class="sess-emp-ops">
        <button class="icon-btn" title="新建群聊会话" onclick='event.stopPropagation();openCreateGroupChat(${JSON.stringify(g.id)})'>${icon("plus")}</button>
        <button class="icon-btn" title="团队群聊（新窗口）" onclick='event.stopPropagation();openGroupChat(${JSON.stringify(g.id)})'>${icon("external")}</button>
      </span>`;
      const chatN = groupChatsCache.filter((c) => c.groupId === g.id).length || 1;
      html += item(gid, g.name || g.id, `${members.length} 名成员 · ${chatN} 条群聊`, sessSessionsForEmp(gid).length, "group", ops);
    }
  }
  $("#sessionEmpList").innerHTML = html;
  chatUpdateOwnerStatus();
  if (revealOwner && sessionActiveOwner) {
    const ownerEl = $$("#sessionEmpList .sess-emp-item").find((el) => el.dataset.ownerKey === sessionActiveOwner);
    ownerEl?.scrollIntoView({ block: "nearest" });
  }
}

/** 左栏「会话归属」标题旁的用量入口：平时只露金额，点击弹完整明细 */
function renderSessionUsage() {
  const btn = $("#sessionUsageToggle");
  if (!btn) return;
  const stats = overviewData?.stats || {};
  const brief = $("#sessionUsageBrief");
  const has = !!stats.todayTokens;
  btn.classList.toggle("empty", !has);
  if (brief) brief.textContent = stats.todayCostCny ? fmtCost(stats.todayCostCny) : "";
  btn.title = has
    ? `今日真实用量 ${fmtTokens(stats.todayTokens)} tok · ${fmtCost(stats.todayCostCny)}（点击查看明细）`
    : "暂无今日用量数据";
}

/** DeepSeek 账户余额（服务端代理查询，前端只见金额，不见 Key） */
let SESS_BALANCE = null;
let SESS_BALANCE_LOADING = false;

function sessBalanceText(b) {
  if (!b) return { text: "查询中…", cls: "loading", title: "正在查询 DeepSeek 账户余额" };
  if (!b.ok) return { text: "查询失败", cls: "err", title: b.error || "余额查询失败" };
  const symbol = b.currency === "CNY" ? "¥" : "";
  return {
    text: `${symbol}${b.total}`,
    cls: b.available === false ? "low" : "cny",
    title: `${b.currency} · 赠金 ${symbol}${b.granted} · 充值 ${symbol}${b.toppedUp} · ${new Date(b.at).toLocaleTimeString("zh-CN", { hour12: false })} 查询${b.cached ? "（缓存）" : ""}`,
  };
}

function sessionUsageBalanceHtml() {
  const b = sessBalanceText(SESS_BALANCE);
  return `<div class="sess-usage-pop-row sess-usage-balance-row">
    <span>DeepSeek 余额 <button class="sess-usage-refresh" title="刷新余额" onclick="event.stopPropagation();loadProviderBalance(true)">${icon("refresh")}</button></span>
    <b id="sessBalanceValue" class="${b.cls}" title="${esc(b.title)}">${esc(b.text)}</b>
  </div>`;
}

async function loadProviderBalance(force = false) {
  if (SESS_BALANCE_LOADING && !force) return;
  SESS_BALANCE_LOADING = true;
  $("#sessBalanceValue") && Object.assign($("#sessBalanceValue"), { textContent: "查询中…", className: "loading" });
  $(".sess-usage-refresh")?.classList.add("spinning");
  try {
    const d = await api(`/api/models/balance?provider=deepseek${force ? "&refresh=1" : ""}`);
    SESS_BALANCE = d;
    const b = sessBalanceText(d);
    const el = $("#sessBalanceValue");
    if (el) { el.textContent = b.text; el.className = b.cls; el.title = b.title; }
  } catch (e) {
    SESS_BALANCE = { ok: false, error: e.message };
    const b = sessBalanceText(SESS_BALANCE);
    const el = $("#sessBalanceValue");
    if (el) { el.textContent = b.text; el.className = b.cls; el.title = b.title; }
  } finally {
    SESS_BALANCE_LOADING = false;
    $(".sess-usage-refresh")?.classList.remove("spinning");
  }
}

function sessionUsageDetailHtml() {
  const stats = overviewData?.stats || {};
  const fx = activeFx(overviewData?.fx);
  const hasOverseas = (stats.priceModes || []).some((m) => m === "provider" || m === "catalog");
  const rows = stats.todayTokens ? `
    <div class="sess-usage-pop-row"><span>今日 tokens</span><b title="${esc(fmtTokensFull(stats.todayTokens))}">${esc(fmtTokens(stats.todayTokens))} tok</b></div>
    <div class="sess-usage-pop-row"><span>今日费用</span><b class="cny">${esc(fmtCost(stats.todayCostCny))}</b></div>`
    : `<div class="sess-usage-pop-empty">暂无今日用量数据</div>`;
  return `${rows}${sessionUsageBalanceHtml()}
    <div class="sess-usage-pop-foot">${hasOverseas ? `海外账单汇率 ${fx.usdCny}` : "国内模型原生人民币，无汇率折算"}</div>`;
}

function closeSessionUsage() {
  $("#sessionUsagePopover")?.remove();
}

function toggleSessionUsage(evt) {
  evt?.stopPropagation();
  if ($("#sessionUsagePopover")) { closeSessionUsage(); return; }
  const btn = $("#sessionUsageToggle");
  if (!btn) return;
  const pop = document.createElement("div");
  pop.id = "sessionUsagePopover";
  pop.className = "sess-usage-popover";
  pop.innerHTML = `<div class="sess-usage-pop-head">${icon("activity")}今日真实用量</div>${sessionUsageDetailHtml()}`;
  document.body.appendChild(pop);
  loadProviderBalance();
  const r = btn.getBoundingClientRect();
  const w = pop.offsetWidth;
  let left = r.right - w;
  if (left < 8) left = 8;
  if (left + w > window.innerWidth - 8) left = window.innerWidth - w - 8;
  pop.style.left = `${left}px`;
  pop.style.top = `${r.bottom + 8}px`;
}

function renderSessions() {
  const q = ($("#sessionSearch")?.value || "").toLowerCase().trim();
  const list = filteredSessionsForEmp(sessionSelectedEmp);
  $("#sessionCount").textContent = `${list.length} 个`;
  $("#sessionConvTitle").textContent = sessionSelectedEmp === "__all__"
    ? (sessionTaskTab === "auto" ? "自动任务" : "全部会话")
    : sessionSelectedEmp === "__me__" ? "我的会话"
    : sessionSelectedEmp.startsWith("group:") ? (groupsCache.find((g) => g.id === sessionSelectedEmp.slice(6))?.name || "群聊")
    : (employeesCache.find((e) => e.id === sessionSelectedEmp)?.name || "员工会话");
  renderSessionUsage();
  const box = $("#sessionConvList");
  const hasAny = sessionsCache.length + groupsCache.length;
  if (!list.length) {
    if (sessionTaskTab === "auto") {
      box.innerHTML = emptyState("clock", "还没有自动任务", "触发器定时任务、群聊 @ 唤醒、SOP 派活的会话会出现在这里；可在「自主工作」或任务看板发起。", "");
      return;
    }
    box.innerHTML = emptyState("clock", q ? "没有匹配的会话" : (hasAny ? "当前归属下暂无会话" : "还没有会话记录"),
      q ? `没有找到与「${esc(q)}」匹配的会话。` : (hasAny ? "可以切换左侧归属，或点右上角「新开会话」创建一条。" : "还没有会话。点右上角「新开会话」创建一条，或在 Pi 里开始对话后会话会自动保存在 <code>~/.pi/agent/sessions/</code>。"),
      hasAny ? "" : `<button class="btn primary" onclick="quickCreateSession()">${icon("plus")}新开会话</button>`);
    return;
  }
  box.innerHTML = list.map((s) => {
    if (s.isGroup) {
      const g = groupsCache.find((x) => x.id === s.groupId) || {};
      const members = [...new Set([...(g.members || []), g.leader].filter(Boolean))];
      const active = gcState.groupId === s.groupId && (gcState.chatId || MAIN_CHAT_ID) === s.chatId && !$("#sessionGroupHost")?.classList.contains("hidden");
      const sopN = s.sopCount > 1 ? ` ×${s.sopCount}` : "";
      const sopTag = s.sopStatus === "running" ? `<span class="sess-grp-sop live">SOP 进行中${sopN}</span>`
        : s.sopStatus === "blocked" ? `<span class="sess-grp-sop warn">SOP 暂停${sopN}</span>` : "";
      const gp = groupPreviews[s.file] || {};
      const groupUsage = gp.usageTokens || gp.usageCny
        ? `<div class="sess-conv-usage">${icon("activity")}<span>${fmtTokens(gp.usageTokens || 0)} tok · ${fmtCost(gp.usageCny || 0)}</span><em>${esc(gp.usageLabel || "群内回应累计")}</em></div>` : "";
      const chatTag = s.isMainChat ? "" : `<span class="sess-grp-chat-tag" title="独立群聊会话">子会话</span>`;
      const ops = s.isMainChat
        ? `<button class="sess-conv-more" title="新建群聊会话" aria-label="新建群聊会话" onclick='event.stopPropagation();openCreateGroupChat(${JSON.stringify(s.groupId)})'>${icon("plus")}</button>`
        : `<button class="sess-conv-more" title="重命名 / 删除会话" aria-label="会话操作" onclick='event.stopPropagation();toggleGroupChatMenu(event,this,${JSON.stringify(s.groupId)},${JSON.stringify(s.chatId)},${JSON.stringify(s.chatName)})'>${icon("more")}</button>`;
      return `<div class="sess-conv-item sess-group-item ${active ? "active" : ""} ${s.isMainChat ? "" : "sess-group-sub"}" data-file="${esc(s.file)}" title="${esc(s.preview || g.description || "团队群聊")}" onclick='viewGroupSession(${JSON.stringify(s.groupId)},${JSON.stringify(s.chatId)})'>
        <div class="sess-conv-head">
          <b title="${esc(s.name)}">${icon(s.isMainChat ? "users" : "inbox")} ${esc(s.name.slice(0, 36))}${s.name.length > 36 ? "…" : ""}</b>
          ${chatTag}${sopTag}${ops}
        </div>
        <div class="sess-conv-meta">
          <span class="sess-conv-preview">${esc(s.preview)}</span>
          <span class="sess-conv-time">${members.length}人 · ${fmtSessionTime(s.lastTs)}</span>
        </div>
        ${groupUsage}
      </div>`;
    }
    const label = sessionDisplayLabel(s.name);
    const preview = String(s.preview || "").trim();
    const basisLabel = s.priceLabel || (s.costBasis === "provider" ? "服务商账单" : s.costBasis === "mixed" ? "混合计价" : s.costBasis === "computed" ? "真实 token 计费" : "模型单价");
    const usage = (s.totalTokens || s.totalCostCny) ? usageInfo(
      { totalTokens: s.totalTokens, cost: { total: s.totalCost, totalFromProvider: s.costBasis === "provider" } },
      undefined, s.totalCostCny, basisLabel,
    ) : null;
    const detail = [
      s.messages ? `${s.messages} 条消息` : "空会话",
      s.totalTokens ? `${fmtTokensFull(s.totalTokens)} tok` : null,
      usage ? `${fmtCost(usage.costCny)}（${usage.source}）` : null,
    ].filter(Boolean).join(" · ");
    const usageLine = usage ? `<div class="sess-conv-usage">${icon("activity")}<span>${esc(usage.short)}</span><em>${esc(usage.source)}</em></div>` : "";
    return `<div class="sess-conv-item ${chatFile === s.file ? "active" : ""}" data-file="${esc(s.file)}" title="${esc(detail)}" onclick='viewSession(${JSON.stringify(s.file)},${JSON.stringify(s.name)})'>
      <div class="sess-conv-head">
        <b title="${esc(s.name)}">${esc(label.slice(0, 40))}${label.length > 40 ? "…" : ""}</b>
        ${sessStateDot(s)}
        <button class="sess-conv-more" title="更多操作" aria-label="更多操作" onclick='event.stopPropagation();toggleSessionMenu(event,this,${JSON.stringify(s.file)},${JSON.stringify(s.id)},${JSON.stringify(s.name)})'>${icon("more")}</button>
      </div>
      <div class="sess-conv-meta">
        <span class="sess-conv-owner">${esc(sessionOwnerLabel(s))}</span>
        <span class="sess-conv-preview">${preview ? esc(preview) : (s.messages ? "无文本预览" : "还没有消息，点击开始对话")}</span>
        <span class="sess-conv-time">${fmtSessionTime(s.lastTs)}</span>
      </div>
      ${usageLine}
    </div>`;
  }).join("");
  chatUpdateSessionOwnerStatus();
}

// 会话卡片「...」菜单：操作收进浮层，卡片更紧凑，也避免误点删除
function closeSessionMenu() {
  $("#sessActionMenu")?.remove();
}

function toggleSessionMenu(evt, btn, file, id, name) {
  evt.stopPropagation();
  const existing = $("#sessActionMenu");
  if (existing?.dataset.file === file) { closeSessionMenu(); return; }
  closeSessionMenu();
  const menu = document.createElement("div");
  menu.id = "sessActionMenu";
  menu.className = "sess-action-menu";
  menu.dataset.file = file;
  menu.dataset.id = id;
  menu.dataset.name = name;
  menu.innerHTML = `
    <button class="sess-menu-item" data-act="chat">${icon("zap")}对话</button>
    <button class="sess-menu-item" data-act="fork">${icon("git-branch")}分叉会话</button>
    <button class="sess-menu-item" data-act="export">${icon("download")}导出会话</button>
    <div class="sess-menu-divider"></div>
    <button class="sess-menu-item danger" data-act="delete">${icon("trash")}删除会话</button>`;
  menu.addEventListener("click", (e) => {
    const item = e.target.closest(".sess-menu-item");
    if (!item) return;
    e.stopPropagation();
    closeSessionMenu();
    const act = item.dataset.act;
    if (act === "chat") viewSession(menu.dataset.file, menu.dataset.name);
    else if (act === "fork") forkSessionFromMenu(menu.dataset.file, menu.dataset.name);
    else if (act === "export") exportSession(menu.dataset.file);
    else if (act === "delete") deleteSession(menu.dataset.file, menu.dataset.id, menu.dataset.name);
  });
  document.body.appendChild(menu);
  const r = btn.getBoundingClientRect();
  const w = menu.offsetWidth, h = menu.offsetHeight;
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = r.top - h - 6;
  menu.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`;
  menu.style.top = `${Math.max(8, top)}px`;
}

function selectSessionEmp(id) {
  sessionSelectedEmp = id;
  sessionActiveOwner = ""; // 切换归属 Filters 时不再标记旧会话
  closeSessionMenu();
  // 切换归属时关闭当前对话与群聊，避免展示不属于该归属的内容
  if (chatES) { try { chatES.close(); } catch {} chatES = null; }
  chatFile = null;
  if (gcState.groupId && gcState.host === "session") closeGroupChat();
  $("#sessionDetailPanel").classList.add("hidden");
  $("#sessionChatEmpty").classList.remove("hidden");
  chatSetRunning(false);
  renderSessionEmpList();
  renderSessionTaskTabs();
  renderSessions();
  // 切换归属后默认打开第一条会话，省去再点一次中栏
  const first = filteredSessionsForEmp(id)[0];
  if (first?.isGroup) viewGroupSession(first.groupId, first.chatId);
  else if (first) viewSession(first.file, first.name);
}

async function loadSessions() {
  const [sessions, emps, groups, groupChats, ov] = await Promise.all([
    api("/api/sessions"),
    api("/api/org/employees").catch(() => []),
    api("/api/org/groups").catch(() => []),
    api("/api/org/group-chats").catch(() => []),
    api("/api/overview").catch(() => null),
  ]);
  sessionsCache = Array.isArray(sessions) ? sessions : (sessions.sessions || []);
  employeesCache = Array.isArray(emps) ? emps : (emps.employees || []);
  groupsCache = Array.isArray(groups) ? groups : (groups.groups || []);
  groupChatsCache = Array.isArray(groupChats) ? groupChats : [];
  if (ov) {
    overviewData = ov;
    if (ov.fx) adminFx = activeFx(ov.fx);
  }
  await loadGroupPreviews();
  renderSessionTaskTabs();
  renderSessionEmpList();
  renderSessions();
  renderSessionUsage();
}

/** 拉取群聊会话频道最近消息，生成会话列表用的预览与时间（按 channel 隔离） */
async function loadGroupPreviews() {
  const next = {};
  try {
    const msgs = await api("/api/org/messages?limit=1000");
    const byChannel = {};
    for (const m of (Array.isArray(msgs) ? msgs : [])) {
      const channel = String(m.channel || "");
      if (!/^group:/.test(channel)) continue;
      (byChannel[channel] ||= []).push(m);
    }
    for (const [channel, list] of Object.entries(byChannel)) {
      const last = list[list.length - 1];
      let preview = String(last.body || "").replace(/\s+/g, " ").slice(0, 80);
      if (last.type === "sop_event") preview = `[流程] ${preview}`;
      let usageTokens = 0, usageCny = 0;
      const labels = new Set();
      for (const m of list) {
        if (!m.usage) continue;
        usageTokens += Number(m.usage.totalTokens) || 0;
        usageCny += m.costCny !== undefined && m.costCny !== null
          ? Number(m.costCny)
          : (Number(m.usage.cost?.total) || 0) * activeFx(overviewData?.fx).usdCny;
        if (m.priceLabel) labels.add(m.priceLabel);
      }
      next[channel] = {
        preview, lastTs: last.createdAt, count: list.length,
        usageTokens, usageCny, usageLabel: labels.size === 1 ? [...labels][0] : (labels.size > 1 ? "混合计价" : ""),
      };
    }
  } catch {}
  // SOP 运行状态按会话标注到卡片上
  try {
    const chats = groupChatsCache.length ? groupChatsCache : groupSessions().map((s) => ({ groupId: s.groupId, id: s.chatId }));
    await Promise.all(chats.map(async (c) => {
      const r = await api(`/api/org/groups/${encodeURIComponent(c.groupId)}/sop?chatId=${encodeURIComponent(c.id)}`).catch(() => null);
      const runs = r?.runs || [];
      const channel = groupChatChannel(c.groupId, c.id);
      (next[channel] ||= {}).sopStatus = runs.some((x) => x.status === "running") ? "running"
        : runs.some((x) => x.status === "blocked") ? "blocked" : "";
      (next[channel] ||= {}).sopCount = runs.length;
    }));
  } catch {}
  groupPreviews = next;
}

function switchTab(tab) {
  const btn = $(`.nav-item[data-tab="${tab}"]`);
  if (btn) btn.click();
}

// ---------- 记忆中心：待确认数量与侧栏角标 ----------
let memoryPendingCount = 0;
function refreshMemoryBadge() {
  const badge = $("#memNavBadge");
  if (!badge) return;
  const n = Number(memoryPendingCount) || 0;
  badge.textContent = n > 99 ? "99+" : String(n);
  badge.classList.toggle("hidden", n === 0);
  const btn = badge.closest(".nav-item");
  if (btn) btn.classList.toggle("has-pending", n > 0);
  // 有待确认记忆时自动展开所在分组，避免折叠状态下角标被藏起来
  if (n > 0 && navGroupState.assets === false) setNavGroup("assets", true);
}
/** 启动时补拉一次：SSE 只推连接之后产生的事件，刷新前已有的候选靠这里发现 */
async function bootstrapMemoryPending() {
  try {
    const d = await api("/api/org/memory/all");
    memoryPendingCount = Number(d.pending) || 0;
    refreshMemoryBadge();
    if (memoryPendingCount > 0) {
      mcPush({
        key: "memory:pending:summary",
        kind: "memory",
        title: `${memoryPendingCount} 条记忆待你确认`,
        body: "确认后才会注入员工执行上下文，点击直达记忆中心",
      });
    }
    return d;
  } catch { return null; }
}

// ---------- 专注模式：只显示会话中心，其余区域全部让出空间 ----------
function toggleFocusMode(force) {
  const on = typeof force === "boolean" ? force : !document.body.classList.contains("focus-mode");
  document.body.classList.toggle("focus-mode", on);
  try { localStorage.setItem("pi-admin-focus-mode", on ? "1" : "0"); } catch {}
  $$("[data-focus-toggle]").forEach((b) => {
    b.title = on ? "退出专注模式（Alt+F / Esc）" : "专注模式：只显示会话中心（Alt+F）";
    b.classList.toggle("active", on);
    const use = b.querySelector("use");
    if (use) use.setAttribute("href", on ? "#i-unfocus" : "#i-focus");
    const label = b.querySelector(".focus-label");
    if (label) label.textContent = on ? "退出专注" : "专注模式";
    if (b.hasAttribute("aria-label")) b.setAttribute("aria-label", on ? "退出专注模式" : "专注模式");
  });
  if (on && !$("#view-sessions").classList.contains("active")) switchTab("sessions");
  setTimeout(() => { try { chatScroll(); } catch {} }, 80);
}

// ===== 实时聊天（Pi RPC + SSE）=====
let chatES = null;            // 当前 EventSource
let chatFile = null;          // 当前会话文件
let chatStreaming = false;    // 模型是否正在回复
let chatStreamEl = null;      // 正在流式填充的 assistant 气泡
let chatStreamText = "";
let chatThinkingEl = null;    // 「正在思考」占位气泡：发出消息到首个正文之间显示，消除思考阶段空白感
let chatHistoryCount = 0;     // 已渲染的历史消息数（用于去重）
let chatCurrentModel = null;  // 当前会话使用的模型 {provider, modelId}
let chatAgentName = "Pi";     // 当前会话的助手显示名（员工会话显示员工名）
let chatRunTools = null;      // 本轮工具调用折叠条（聚合 start/end，避免逐条刷屏）
let chatToolRecords = [];     // 本轮工具记录 [{name, detail, phase, isError}]
let chatRunUsage = null;      // 本轮真实用量（多次工具调用会累加）
let chatRunCostCny = 0;       // 本轮人民币金额（服务端按原生计价/峰谷价算好）
let chatRunCostLabels = new Set();

function chatSetModelDisplay(model) {
  if (!model) return;
  const provider = model.provider || "";
  const modelId = model.id || model.name || "";
  if (!provider || !modelId) return;
  chatCurrentModel = { provider, modelId };
  const badge = $("#chatModelBadge");
  if (badge) badge.textContent = `${provider}/${modelId}`;
  const sel = $("#chatModelSelect");
  if (sel) {
    const val = `${provider}|${modelId}`;
    if ([...sel.options].some((o) => o.value === val)) sel.value = val;
  }
  chatSyncModelBadge();
}

/** 模型已在下拉框里显示时不再重复挂一个紫色徽标；只在「默认模型 / 模型不在配置列表」时补充提示 */
function chatSyncModelBadge() {
  const badge = $("#chatModelBadge");
  if (!badge) return;
  const txt = (badge.textContent || "").trim();
  if (!txt || txt === "连接中…") { badge.classList.add("hidden"); return; }
  const sel = $("#chatModelSelect");
  const val = chatCurrentModel ? `${chatCurrentModel.provider}|${chatCurrentModel.modelId}` : "";
  const matched = !!val && !!sel && [...sel.options].some((o) => o.value === val);
  badge.classList.toggle("hidden", matched);
}

function chatScroll() {
  const box = $("#chatMessages");
  if (box) box.scrollTop = box.scrollHeight;
}

/**
 * 「正在思考」占位气泡：用户点发送后立刻显示，让模型思考阶段（常 3-8 秒、无正文 delta）
 * 有可见进展，不再像卡住。首个正文 delta 到达时由 chatHideThinking 移除，正文另起气泡。
 * 幂等：重复调用不会叠加；已有正文气泡时不显示（ steer 排队场景）。
 */
function chatShowThinking() {
  if (chatThinkingEl?.isConnected) return;
  if (chatStreamEl) return; // 已有正在输出的气泡，不重复占位
  const el = chatBubble("assistant", "");
  if (!el) return;
  const textEl = el.querySelector(".chat-msg-text");
  textEl.classList.add("chat-thinking");
  textEl.innerHTML = `<span class="ct-dots"><i></i><i></i><i></i></span><span class="ct-label">正在思考…</span>`;
  chatThinkingEl = el;
  // 思考气泡属于员工侧：chatSetRunning(true) 在占位创建前调用时挂不到目标，
  // 这里补挂「统计中…」，让统计态出现在员工名那一行（幂等，内部先删后加）。
  chatAttachUsageChip({ short: "统计中…", long: "本轮结束后显示真实 token 与金额" });
  chatScroll();
}
/** 移除占位气泡（首个正文到达 / 结束 / 报错 / 切换会话） */
function chatHideThinking() {
  try { chatThinkingEl?.remove(); } catch {}
  chatThinkingEl = null;
}
/** 思考阶段若有工具调用，把占位文案切成「正在执行…」，让用户知道不是卡住 */
function chatThinkingStep(name) {
  if (!chatThinkingEl?.isConnected) return;
  const label = chatThinkingEl.querySelector(".ct-label");
  if (label) label.textContent = name ? `正在执行 ${name}…` : "正在思考…";
}

/**
 * 纯工具轮次：首个 tool 事件时把「正在思考」占位转正为助手气泡，
 * 保证工具步骤条上方始终有员工名 + 实时状态。若占位已被移除则新建一条。
 * 后续正文 delta 继续写入这只气泡，不会重复建壳。
 */
/** 工具阶段正文壳为空时显示轻量占位；不动 textContent，避免影响 run_start 的空白气泡判断 */
function chatToolPlaceholder(bubble, on = true) {
  const el = bubble && bubble.querySelector ? bubble.querySelector(".chat-msg-text") : null;
  if (el) el.classList.toggle("chat-tool-placeholder", !!on);
}
function chatEnsureToolBubble() {
  if (chatStreamEl?.isConnected) {
    const cur = chatStreamEl.querySelector(".chat-msg-text");
    if (cur && !cur.textContent.trim()) chatToolPlaceholder(chatStreamEl, true);
    return;
  }
  if (chatThinkingEl?.isConnected) {
    // 占位转正：保留员工名头与「工作中」状态，清掉思考动画文案
    chatStreamEl = chatThinkingEl;
    chatThinkingEl = null;
    const textEl = chatStreamEl.querySelector(".chat-msg-text");
    if (textEl) { textEl.classList.remove("chat-thinking"); textEl.innerHTML = ""; }
  } else {
    chatStreamEl = chatBubble("assistant", "");
  }
  if (!chatStreamEl) return;
  chatToolPlaceholder(chatStreamEl, true);
  // 已累积的工具步骤条归入气泡内员工名下方
  if (chatRunTools?.isConnected) chatMountProcessInBubble(chatStreamEl, chatRunTools);
  chatAttachUsageChip({ short: "统计中…", long: "本轮结束后显示真实 token 与金额" });
  chatScroll();
}

/** Pi 会在图片消息正文里插入坐标换算说明（形如 [Image: original 2312x1366, displayed at ...]），那是给模型看的，界面不展示 */
function stripImageMetaText(text) {
  return String(text ?? "")
    .replace(/[ \t]*\[Image:[^\]\n]*\][ \t]*/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function chatBubble(role, text, meta = "", rich = false, images = [], entryId = "") {
  text = stripImageMetaText(text);
  // 富文本气泡若正文全是空白（Pi 常把换行/空格当作一条 assistant 消息），
  // 不要建空壳——否则聊天区会出现一条带边框的空白气泡，看起来像没渲染完。
  // 流式占位气泡 rich=false，不受影响。
  if (rich && !String(text ?? "").trim()) return null;
  const wrap = document.createElement("div");
  const box = $("#chatMessages");
  // 自动派发的任务卡首条消息标成「任务指令」，不要显示成「你/我」发的消息
  const isTaskCard = role === "user" && box && !box.querySelector(".chat-msg")
    && /^#\s*任务卡[：:]/.test(String(text || ""));
  wrap.className = `chat-msg ${role}${isTaskCard ? " task-card-msg" : ""}`;
  const label = isTaskCard ? "任务指令" : role === "user" ? "你" : (role === "tool" ? "工具" : chatAgentName);
  const avatar = isTaskCard ? "务" : role === "user" ? "我" : (role === "tool" ? "⚙" : (chatAgentName || "P").slice(0, 1).toUpperCase());
  const stateTag = (role === "assistant" || role === "tool")
    ? `<span class="chat-live-state">${esc(chatLiveStatusText())}</span>` : "";
  // 历史用户消息可从此处分叉出独立会话（任务指令不分叉）
  const forkBtn = (role === "user" && !isTaskCard && entryId)
    ? `<button class="chat-fork-btn" data-fork-entry="${esc(entryId)}" title="从这条消息分叉出新会话" aria-label="从此消息分叉"><svg class="icon"><use href="#i-git-branch"/></svg>分叉</button>` : "";
  const extBtns = renderExtButtons(text, isTaskCard ? "task" : (role === "user" ? "user" : "assistant"));
  // 单条消息手动精简：只给有正文的 assistant 消息加按钮，点一次生成一次（不依赖会话级自动开关）
  const summaryBtn = (role === "assistant" && String(text || "").trim())
    ? `<button class="msg-ext-btn msg-summary-btn" data-summary-role="chat" onclick="manualSummary(this)" title="对这条消息单独生成精简结论（会额外消耗 token）">${icon("sparkle")}精简</button>` : "";
  wrap.innerHTML = `<div class="chat-avatar ${role}">${esc(avatar)}</div>
    <div class="chat-msg-body"><div class="chat-msg-head"><b>${esc(label)}</b>${stateTag}${meta ? `<span class="chat-msg-meta">${esc(meta)}</span>` : ""}${extBtns}${summaryBtn}${forkBtn}</div>
    <div class="chat-msg-text"></div></div>`;
  // 摘要 key 用正文指纹：实时与刷新后的历史渲染命中同一份，不依赖会话条目 ID
  const sid = summaryBtn ? chatSummaryKey(text) : "";
  if (sid) {
    wrap.dataset.summaryId = sid;
    wrap.dataset.rawText = String(text || "").slice(0, 20000);
    // 刷新后回填：命中缓存直接注入摘要卡片，不再调用 LLM
    const cached = summaryCacheGet(sid);
    if (cached) injectSummaryCard(wrap, cached, ".chat-msg-text", true);
    else if (!summaryCacheLoaded) summaryCacheEnsure().then(() => {
      const hit = summaryCacheGet(sid);
      if (hit && wrap.isConnected && !wrap.querySelector(".rt-summary")) injectSummaryCard(wrap, hit, ".chat-msg-text", true);
    });
  }
  const el = wrap.querySelector(".chat-msg-text");
  if (rich) { el.classList.add("rt-rendered"); el.innerHTML = richMessage(text); } else el.textContent = text;
  if (images?.length) {
    const gallery = document.createElement("div");
    gallery.className = "chat-msg-images";
    for (const src of images) {
      const a = document.createElement("a");
      a.href = src;
      a.className = "chat-image-thumb";
      a.title = "点击查看大图";
      a.setAttribute("data-image-preview", "1");
      const img = document.createElement("img");
      img.src = src;
      img.alt = "图片附件";
      a.appendChild(img);
      gallery.appendChild(a);
    }
    el.appendChild(gallery);
  }
  // 「正在思考」占位在 chatSend 里先落 DOM，用户消息则由稍后的 SSE user_echo 追加。
  // 若直接 append 到末尾，思考气泡就会排在「我」的消息上方——必须插到占位前面。
  if (role === "user" && chatThinkingEl?.isConnected && chatThinkingEl.parentNode === box) {
    box.insertBefore(wrap, chatThinkingEl);
  } else {
    box.appendChild(wrap);
  }
  chatScroll();
  return wrap;
}

/** 聊天图片点击查看大图：独立浮层，Esc / 点遮罩 / 关闭按钮都能退出 */
function chatImageLightbox(src, alt = "图片附件") {
  const prev = document.getElementById("chatImageLightbox");
  if (prev?._close) prev._close(); else prev?.remove();
  const ov = document.createElement("div");
  ov.id = "chatImageLightbox";
  ov.className = "chat-image-lightbox";
  ov.innerHTML = `<div class="chat-image-lightbox-backdrop"></div>
    <button type="button" class="chat-image-lightbox-close" title="关闭（Esc）" aria-label="关闭">×</button>
    <img class="chat-image-lightbox-img" alt="${esc(alt)}">`;
  ov.querySelector("img").src = src;
  const close = () => { ov.remove(); document.removeEventListener("keydown", onKey); };
  ov._close = close;
  const onKey = (e) => { if (e.key === "Escape") close(); };
  ov.querySelector(".chat-image-lightbox-backdrop").addEventListener("click", close);
  ov.querySelector(".chat-image-lightbox-close").addEventListener("click", close);
  document.addEventListener("keydown", onKey);
  document.body.appendChild(ov);
}
document.addEventListener("click", (e) => {
  const a = e.target?.closest?.("a[data-image-preview]");
  if (!a) return;
  e.preventDefault();
  chatImageLightbox(a.href, a.querySelector("img")?.alt || "图片附件");
});

/** 空会话引导：有内容可看、可点，不再是一片空白 */
function renderChatIntro() {
  const box = $("#chatMessages");
  if (!box) return;
  const who = chatAgentName || "Pi";
  const name = sessionDisplayLabel(chatSessionName);
  const model = chatCurrentModel ? `${chatCurrentModel.provider}/${chatCurrentModel.modelId}` : "默认模型";
  const suggestions = [
    "介绍一下你能做什么",
    "帮我梳理这个项目的当前状态",
    "给我三个下一步建议",
  ];
  box.innerHTML = `<div class="chat-intro">
    <div class="chat-intro-icon">${icon("sparkle")}</div>
    <h3>和 ${esc(who)} 开始对话</h3>
    <p>会话「${esc(name)}」还没有消息。发出第一条消息后，这个会话会自动保存完整上下文。</p>
    <div class="chat-intro-meta">${icon("zap")}<span class="chat-intro-model">${esc(model)}</span><span class="chat-intro-dot"></span><span>本地会话 · 自动保存</span></div>
    <div class="chat-suggestions">${suggestions.map((s) => `<button type="button" onclick="useChatSuggestion(this.dataset.text)" data-text="${esc(s)}">${esc(s)}</button>`).join("")}</div>
  </div>`;
}

function useChatSuggestion(text) {
  const input = $("#chatInput");
  if (!input) return;
  input.value = text;
  input.focus();
  input.setSelectionRange(text.length, text.length);
}

/**
 * 过程块折叠：把 thinking / 工具调用汇总成一条默认收起的细节条，
 * 不再把 [thinking]/[toolCall] 当正文一条条输出。
 * anchor 传入时挂到该条 assistant 气泡下方，否则独立成行。
 */
/**
 * 把工具步骤条挂进助手气泡内部、员工名头部下方。
 * 步骤条是这条回复的过程细节，不再作为独立节点夹在正文与输入框之间。
 */
function chatMountProcessInBubble(bubble, stepEl) {
  if (!bubble?.isConnected || !stepEl) return false;
  const body = bubble.querySelector(".chat-msg-body") || bubble;
  const head = body.querySelector(".chat-msg-head");
  if (head) head.insertAdjacentElement("afterend", stepEl);
  else body.prepend(stepEl);
  return true;
}

function chatProcessFold(blocks, anchor = null) {
  if (!blocks?.length) return;
  const details = document.createElement("details");
  details.className = "chat-process";
  const tools = blocks.filter((b) => b.kind === "tool");
  const thinkings = blocks.filter((b) => b.kind === "thinking");
  const results = blocks.filter((b) => b.kind === "toolResult");
  const steps = tools.length || results.length;
  const hasThink = thinkings.length > 0;
  const single = steps === 1 ? (tools[0] || results[0]) : null;
  let summary = "过程细节";
  let summaryIcon = "chevron";
  if (steps > 1 || (steps > 0 && hasThink)) {
    // 多轮工具调用合并成一条，只记步骤数，不再一条条列「1 次工具调用」
    summary = `${hasThink ? "深度思考 · " : ""}查看 ${steps} 个步骤`;
    summaryIcon = "eye";
  } else if (single) {
    summary = `已完成 ${single.name || "工具"}`;
    summaryIcon = "circle-check";
  } else if (hasThink) {
    summary = "深度思考";
    summaryIcon = "sparkle";
  }

  let body = "";
  if (thinkings.length) {
    body += thinkings.map((b) => `<div class="cp-thinking">${esc(b.text || "")}</div>`).join("");
  }
  if (tools.length) {
    body += tools.map((b) => `<div class="cp-tool"><b>${esc(b.name || "工具")}</b>${b.detail ? ` <span>${esc(b.detail)}</span>` : ""}</div>`).join("");
  }
  if (results.length) {
    body += results.map((b) => `<div class="cp-result"><b>${esc(b.name || "工具")}</b><pre>${esc(b.text || "")}</pre></div>`).join("");
  }

  details.title = "展开查看思考过程与工具步骤";
  // 步骤条已归入气泡内、员工名头部下方，不再重复渲染人名/状态/消耗
  details.innerHTML = `<summary><svg class="icon ${summaryIcon === "chevron" ? "cp-chevron" : ""}" style="width:13px;height:13px"><use href="#i-${summaryIcon}"/></svg><span class="cp-summary">${esc(summary)}</span></summary><div class="chat-process-body">${body}</div>`;
  if (anchor && anchor.parentElement && chatMountProcessInBubble(anchor, details)) {
    // 已归入助手气泡：员工名头部下方、正文上方
  } else {
    $("#chatMessages").appendChild(details);
  }
  chatScroll();
  return details;
}

/** 把本轮的工具调用聚合成一条默认收起的折叠条，就地更新而不是逐条刷屏 */
function chatRenderRunTools() {
  if (!chatToolRecords.length) return;
  const done = chatToolRecords.filter((r) => r.phase === "done").length;
  const running = chatToolRecords.length - done;
  const summary = running > 0
    ? `查看 ${chatToolRecords.length} 个步骤 · ${running} 进行中`
    : `查看 ${chatToolRecords.length} 个步骤`;
  let body = chatToolRecords.map((r) => {
    const mark = r.isError ? "✕" : (r.phase === "running" ? "…" : "✓");
    return `<div class="cp-tool ${r.isError ? "err" : ""}"><span class="cp-mark">${mark}</span><b>${esc(r.name)}</b>${r.detail ? ` <span>${esc(r.detail)}</span>` : ""}</div>`;
  }).join("");

  if (!chatRunTools || !chatRunTools.isConnected) {
    chatRunTools = document.createElement("details");
    chatRunTools.className = "chat-process live";
    chatRunTools.innerHTML = `<summary><svg class="icon" style="width:13px;height:13px"><use href="#i-eye"/></svg><span class="cp-summary"></span></summary><div class="chat-process-body"></div>`;
    // 若正文气泡已在（正文先于工具到达），步骤条归入气泡内；否则先追加，
    // 等 chatEnsureToolBubble() 建好员工气泡再移过去。
    if (!chatMountProcessInBubble(chatStreamEl, chatRunTools)) {
      $("#chatMessages").appendChild(chatRunTools);
    }
  }
  // run_start 可能保留了上一轮的空白过程气泡：工具一出现就给它补正文占位
  if (chatStreamEl) {
    const textEl = chatStreamEl.querySelector(".chat-msg-text");
    if (textEl && !textEl.textContent.trim()) chatToolPlaceholder(chatStreamEl, true);
  }
  chatRunTools.querySelector(".cp-summary").textContent = summary;
  chatRunTools.querySelector(".chat-process-body").innerHTML = body;
  chatScroll();
}

/** 开始新一轮：清空当前工具折叠条的引用与记录（已渲染的 DOM 保留在页面上） */
function chatResetRunTools() {
  chatRunTools = null;
  chatToolRecords = [];
}

/** 工具参数摘要：让「调用 bash」显示具体命令，避免只剩一个空气泡 */
function chatToolDetail(args) {
  if (!args) return "";
  if (typeof args === "string") return args.replace(/\s+/g, " ").slice(0, 120);
  for (const k of ["command", "path", "pattern", "file", "url", "query"]) {
    if (args[k]) return String(args[k]).replace(/\s+/g, " ").slice(0, 120);
  }
  try { return JSON.stringify(args).replace(/\s+/g, " ").slice(0, 120); } catch { return ""; }
}

/** 消息区显示的实时状态：正在生成叫「工作中」，其余统一「就绪」；休眠单独标注 */
function chatLiveStatusText() {
  if (typeof hibernating !== "undefined" && hibernating) return "休眠中";
  return chatStreaming ? "工作中" : "就绪";
}

/** 状态变化只改已有标签文案，不重绘消息流；同时同步左侧两栏的归属状态 */
function chatRefreshLiveStatus() {
  const text = chatLiveStatusText();
  $$("#chatMessages .chat-live-state").forEach((el) => { el.textContent = text; });
  chatUpdateOwnerStatus();
  chatUpdateSessionOwnerStatus();
}

function chatSetStatus(kind, text) {
  const el = $("#chatStatus");
  el.className = `chat-status ${kind || ""}`;
  el.textContent = text || "";
  chatRefreshLiveStatus();
}

function chatSetRunning(running) {
  chatStreaming = running;
  $("#chatSendBtn").style.display = running ? "none" : "";
  $("#chatStopBtn").style.display = running ? "" : "none";
  $("#chatInput").disabled = false; // 允许排队（steer），不锁输入
  chatSetStatus(running ? "busy" : "", running ? "生成中…" : "就绪");
  if (running) chatAttachUsageChip({ short: "统计中…", long: "本轮结束后显示真实 token 与金额" });
}

/** 插队反馈：生成中再次发送会以 steer 排队，明确告诉用户消息不会丢、会在本轮结束后处理 */
let chatSteerTimer = null;
function chatShowSteerNotice() {
  const el = $("#chatSteerNotice");
  if (!el) return;
  $("#chatSteerNoticeText").textContent = "已插队，本轮结束后优先处理";
  el.classList.remove("hidden");
  clearTimeout(chatSteerTimer);
  // 兜底：即使没收到 run_start（如 steer 未被接受），也自动收起，避免长期占位
  chatSteerTimer = setTimeout(chatHideSteerNotice, 12000);
}
function chatHideSteerNotice() {
  clearTimeout(chatSteerTimer);
  $("#chatSteerNotice")?.classList.add("hidden");
}

/** 真正执行分叉：确认 → 调后端截断复制 → 刷新列表 → 打开新会话。气泡按钮与列表菜单共用 */
async function doFork(file, entryId, preview) {
  if (!file || !entryId) return;
  const ok = await appConfirm({
    title: "从此消息分叉新会话",
    message: `将以这条消息（${preview}…）为起点创建一个独立新会话。原会话及其后续消息保持不变，无需备份。`,
    tone: "info",
    icon: "git-branch",
    okText: "创建分叉",
    safe: false,
  });
  if (!ok) return;
  try {
    const name = `分叉 · ${preview.slice(0, 20)}`;
    const d = await api("/api/session/fork", {
      method: "POST",
      body: JSON.stringify({ file, entryId, name }),
    });
    toast("已从该消息分叉出新会话", "ok");
    await loadSessions();
    await viewSession(d.file, name);
  } catch (e) {
    toast(`分叉失败：${e.message}`, "err");
  }
}

/** 从指定历史消息分叉出新会话（气泡上的「分叉」按钮） */
async function chatForkFrom(entryId, btn) {
  if (!chatFile || !entryId) return;
  const msgText = btn?.closest(".chat-msg")?.querySelector(".chat-msg-text")?.textContent?.trim() || "";
  await doFork(chatFile, entryId, msgText.replace(/\s+/g, " ").slice(0, 40));
}

/** 从会话列表「…」菜单分叉：自动取最后一条可分叉的用户消息作为起点 */
async function forkSessionFromMenu(file, name) {
  if (!file) return;
  try {
    const d = await api(`/api/session?file=${encodeURIComponent(file)}`);
    const users = (d.entries || []).filter((e) => e.role === "user" && e.id);
    if (!users.length) { toast("该会话没有可分叉的用户消息", "err"); return; }
    const last = users[users.length - 1];
    const preview = String(last.text || name || "历史消息").replace(/\s+/g, " ").slice(0, 40);
    await doFork(file, last.id, preview);
  } catch (e) {
    toast(`分叉失败：${e.message}`, "err");
  }
}
// 历史消息上的「分叉」按钮：事件委托（气泡是动态生成的）
document.addEventListener("click", (e) => {
  const btn = e.target.closest?.("[data-fork-entry]");
  if (!btn) return;
  e.stopPropagation();
  chatForkFrom(btn.dataset.forkEntry, btn);
});
// 技能包 UI 扩展按钮：事件委托
document.addEventListener("click", (e) => {
  const btn = e.target.closest?.("[data-ext-action]");
  if (!btn) return;
  e.stopPropagation();
  handleMsgExtClick(btn);
});

/** 会话大纲：从已渲染的消息气泡生成可点击目录，定位到对应消息（纯前端，只读 DOM） */
function chatToggleOutline(ev) {
  const pop = $("#chatOutline");
  if (!pop) return;
  if (pop.classList.contains("hidden")) chatOpenOutline(); else chatCloseOutline();
  ev?.stopPropagation?.();
}
function chatOpenOutline() {
  const pop = $("#chatOutline");
  const body = $("#chatOutlineBody");
  if (!pop || !body) return;
  const msgs = [...$$("#chatMessages .chat-msg")];
  if (!msgs.length) {
    body.innerHTML = `<div class="chat-outline-empty">当前会话还没有消息</div>`;
  } else {
    body.innerHTML = msgs.map((m, i) => {
      const isUser = m.classList.contains("user");
      const isTask = m.classList.contains("task-card-msg");
      const text = (m.querySelector(".chat-msg-text")?.textContent || "").replace(/\s+/g, " ").trim();
      const label = isTask ? "任务指令" : isUser ? "你" : (chatAgentName || "Pi");
      const summary = text.slice(0, 60) || (isUser ? "（图片）" : "（生成中）");
      return `<button class="chat-outline-item ${isUser ? "is-user" : "is-agent"}" data-outline-i="${i}" title="${esc(text.slice(0, 200))}">
        <span class="chat-outline-idx">${i + 1}</span>
        <span class="chat-outline-label">${esc(label)}</span>
        <span class="chat-outline-summary">${esc(summary)}</span>
      </button>`;
    }).join("");
    body.querySelectorAll("[data-outline-i]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.outlineI);
        const target = msgs[idx];
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "start" });
          target.classList.add("outline-flash");
          setTimeout(() => target.classList.remove("outline-flash"), 1200);
        }
        chatCloseOutline();
      });
    });
  }
  pop.classList.remove("hidden");
  setTimeout(() => document.addEventListener("click", chatOutlineOutside, { once: true }), 0);
}
function chatCloseOutline() {
  $("#chatOutline")?.classList.add("hidden");
  document.removeEventListener("click", chatOutlineOutside);
}
function chatOutlineOutside(e) {
  const pop = $("#chatOutline");
  const btn = $("#chatOutlineBtn");
  if (pop && !pop.contains(e.target) && btn && !btn.contains(e.target)) chatCloseOutline();
  else setTimeout(() => document.addEventListener("click", chatOutlineOutside, { once: true }), 0);
}

// ---------- 工作区文件浏览（只读） ----------
let chatFilesRel = ""; // 当前目录相对路径
function chatToggleFiles(ev) {
  const pop = $("#chatFiles");
  if (!pop) return;
  if (pop.classList.contains("hidden")) chatOpenFiles(); else chatCloseFiles();
  ev?.stopPropagation?.();
}
function chatOpenFiles() {
  if (!chatFile) { toast("请先打开一个会话", "warn"); return; }
  chatCloseOutline(); // 与大纲互斥
  const pop = $("#chatFiles");
  chatFilesRel = "";
  pop.classList.remove("hidden");
  chatFilesLoadDir("");
  $("#chatFilesView").innerHTML = `<div class="chat-files-empty">选择左侧文件预览</div>`;
  setTimeout(() => document.addEventListener("click", chatFilesOutside, { once: true }), 0);
}
function chatCloseFiles() {
  $("#chatFiles")?.classList.add("hidden");
  document.removeEventListener("click", chatFilesOutside);
}
function chatFilesOutside(e) {
  const pop = $("#chatFiles");
  const btn = $("#chatFilesBtn");
  if (pop && !pop.contains(e.target) && btn && !btn.contains(e.target)) chatCloseFiles();
  else setTimeout(() => document.addEventListener("click", chatFilesOutside, { once: true }), 0);
}
async function chatFilesLoadDir(rel) {
  chatFilesRel = rel || "";
  const tree = $("#chatFilesTree");
  const crumb = $("#chatFilesCrumb");
  if (!tree) return;
  tree.innerHTML = `<div class="chat-files-empty">加载中…</div>`;
  try {
    const q = new URLSearchParams({ file: chatFile, rel: chatFilesRel });
    const d = await api(`/api/files/list?${q}`);
    const parts = chatFilesRel.split("/").filter(Boolean);
    crumb.innerHTML = `<button data-crumb="" title="根目录">工作区</button>` +
      parts.map((p, i) => `<span>/</span><button data-crumb="${esc(parts.slice(0, i + 1).join("/"))}">${esc(p)}</button>`).join("");
    crumb.querySelectorAll("[data-crumb]").forEach((b) => b.addEventListener("click", () => chatFilesLoadDir(b.dataset.crumb)));
    if (!d.entries.length) {
      tree.innerHTML = `<div class="chat-files-empty">（空目录）</div>`;
      return;
    }
    tree.innerHTML = d.entries.map((e) => {
      const ico = e.type === "dir" ? "i-folder" : "i-file";
      const cls = e.type === "dir" ? "is-dir" : "is-file";
      const size = e.type === "file" ? formatBytes(e.size) : "";
      return `<button class="chat-files-item ${cls}" data-name="${esc(e.name)}" data-type="${e.type}" title="${esc(e.name)}">
        <svg class="icon"><use href="#${ico}"/></svg><span class="cf-name">${esc(e.name)}</span><span class="cf-size">${esc(size)}</span>
      </button>`;
    }).join("");
    tree.querySelectorAll("[data-name]").forEach((b) => b.addEventListener("click", () => {
      const name = b.dataset.name;
      const next = chatFilesRel ? `${chatFilesRel}/${name}` : name;
      if (b.dataset.type === "dir") chatFilesLoadDir(next);
      else chatFilesPreview(next, name);
    }));
  } catch (e) {
    tree.innerHTML = `<div class="chat-files-empty err">${esc(e.message)}</div>`;
  }
}
async function chatFilesPreview(rel, name) {
  const view = $("#chatFilesView");
  if (!view) return;
  view.innerHTML = `<div class="chat-files-empty">读取中…</div>`;
  $("#chatFilesTree")?.querySelectorAll(".chat-files-item").forEach((b) => b.classList.toggle("selected", b.dataset.name === name));
  try {
    const q = new URLSearchParams({ file: chatFile, rel });
    const d = await api(`/api/files/read?${q}`);
    if (d.kind === "binary") {
      const src = `data:${d.mime};base64,${d.data}`;
      view.innerHTML = `<div class="chat-files-preview-head"><span>${esc(name)}</span><span class="cf-size">${formatBytes(d.size)}</span></div>` +
        (d.mime === "application/pdf"
          ? `<object class="chat-files-pdf" data="${esc(src)}" type="application/pdf"></object>`
          : `<img class="chat-files-img" src="${esc(src)}" alt="${esc(name)}">`);
    } else {
      const ext = (d.ext || "").replace(".", "");
      const lang = esc(ext || "text");
      view.innerHTML = `<div class="chat-files-preview-head"><span>${esc(name)}</span><span class="cf-actions"><button class="icon-btn" id="cfDiffBtn" title="查看 Git diff"><svg class="icon"><use href="#i-git-branch"/></svg></button><span class="cf-size">${formatBytes(d.size)}</span></span></div>
        <pre class="chat-files-code"><code class="lang-${lang}">${esc(d.text)}</code></pre>`;
      $("#cfDiffBtn")?.addEventListener("click", () => chatFilesShowDiff(rel, name));
    }
  } catch (e) {
    view.innerHTML = `<div class="chat-files-empty err">${esc(e.message)}</div>`;
  }
}
async function chatFilesShowDiff(rel, name) {
  const view = $("#chatFilesView");
  try {
    const q = new URLSearchParams({ file: chatFile, rel });
    const d = await api(`/api/files/diff?${q}`);
    if (!d.hasDiff) { toast("该文件没有未提交的改动", "info"); return; }
    view.innerHTML = `<div class="chat-files-preview-head"><span>${esc(name)} · Git diff</span><button class="icon-btn" id="cfBackBtn" title="返回文件内容"><svg class="icon"><use href="#i-arrow-right"/></svg></button></div>
      <pre class="chat-files-code diff"><code>${esc(d.diff)}</code></pre>`;
    $("#cfBackBtn")?.addEventListener("click", () => chatFilesPreview(rel, name));
  } catch (e) { toast(e.message, "err"); }
}
function formatBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ---------- Pi 会话真实状态 + 扩展 UI（widget / status / title） ----------
const chatWidgets = new Map(); // id -> lines[]
const chatExtStatus = new Map(); // id -> text
let chatLastState = {}; // 最近一次 get_state 的真实字段，供扩展状态变化时用
/** 聊天头状态徽标：只显示 Pi RPC 真实提供的字段，不编造上下文占用 */
function chatUpdateStateBadge(d) {
  if (d && Object.keys(d).length) chatLastState = { ...chatLastState, ...d };
  d = chatLastState;
  const badge = $("#chatStateBadge");
  if (!badge) return;
  const parts = [];
  if (d.isCompacting) parts.push(`<span class="csb-item compacting">压缩中…</span>`);
  if (Number(d.pendingMessageCount) > 0) parts.push(`<span class="csb-item">排队 ${d.pendingMessageCount}</span>`);
  if (Number(d.messageCount) > 0) parts.push(`<span class="csb-item dim">${d.messageCount} 条</span>`);
  // 扩展状态（如 ponytail 的「🐴 ponytai: ⚡ FULL」）不再占头部空间：
  // 它由扩展随时推送，时有时无且很长，改为挂到「就绪」状态的 title 上，鼠标悬停仍可看。
  const extTips = [];
  for (const [, text] of chatExtStatus) {
    const clean = stripAnsi(text).slice(0, 120);
    if (clean) extTips.push(clean);
  }
  const statusEl = $("#chatStatus");
  if (statusEl) statusEl.title = extTips.length ? `扩展状态：${extTips.join(" · ")}` : "";
  if (parts.length) { badge.innerHTML = parts.join(""); badge.classList.remove("hidden"); }
  else badge.classList.add("hidden");
}
/** Pi 扩展 setWidget：在输入区上方显示/更新/移除（lines 为空即移除） */
function chatRenderWidgets() {
  const box = $("#chatWidgets");
  if (!box) return;
  const rows = [];
  for (const [id, lines] of chatWidgets) {
    if (!Array.isArray(lines) || !lines.length) continue;
    rows.push(`<div class="chat-widget" data-widget-id="${esc(id)}">${lines.map((l) => `<div>${esc(String(l))}</div>`).join("")}</div>`);
  }
  if (rows.length) { box.innerHTML = rows.join(""); box.classList.remove("hidden"); }
  else { box.innerHTML = ""; box.classList.add("hidden"); }
}
function chatSetWidget(id, lines) {
  const cleanId = stripAnsi(id);
  if (!Array.isArray(lines) || !lines.length) chatWidgets.delete(cleanId);
  else chatWidgets.set(cleanId, lines.map(stripAnsi));
  chatRenderWidgets();
}
function chatSetExtStatus(id, text) {
  const cleanId = stripAnsi(id);
  const clean = stripAnsi(text);
  if (clean) chatExtStatus.set(cleanId, clean); else chatExtStatus.delete(cleanId);
  chatUpdateStateBadge({}); // 用缓存的 state 刷新
}
function chatClearExtUI() {
  chatWidgets.clear();
  chatExtStatus.clear();
  chatLastState = {};
  chatRenderWidgets();
  $("#chatStateBadge")?.classList.add("hidden");
  const statusEl = $("#chatStatus");
  if (statusEl) statusEl.title = "";
}

// ---------- 技能包 UI 扩展点：为会话消息贡献按钮（声明式配置） ----------
let uiExtensionsCache = [];
async function loadUIExtensions() {
  try {
    const list = await api("/api/org/ui-extensions");
    uiExtensionsCache = Array.isArray(list) ? list.filter((x) => x && x.enabled === true && Array.isArray(x.actions) && x.actions.length) : [];
  } catch { uiExtensionsCache = []; }
}
/** 按消息正文与发送方匹配扩展点，返回可注入消息头的按钮 HTML */
function renderExtButtons(text, scope) {
  if (!uiExtensionsCache.length) return "";
  const body = String(text || "");
  const buttons = [];
  for (const ext of uiExtensionsCache) {
    if (ext.scope && ext.scope !== scope) continue;
    if (ext.match) {
      try { if (!new RegExp(ext.match).test(body)) continue; } catch { continue; }
    }
    for (const a of ext.actions) {
      const action = a.action;
      if (!["copy", "open", "send"].includes(action)) continue;
      let value = String(a.value || "");
      if (action === "open" && !/^https?:\/\//i.test(value)) continue; // 只放行 http(s)，杜绝 javascript:
      buttons.push(`<button class="msg-ext-btn" data-ext-action="${esc(action)}" data-ext-value="${esc(value)}" data-ext-text="${esc(body.slice(0, 4000))}" title="${esc(a.label || action)}"><svg class="icon"><use href="#i-${esc(a.icon || "zap")}"/></svg>${esc(a.label || action)}</button>`);
    }
  }
  return buttons.join("");
}
async function handleMsgExtClick(btn) {
  const action = btn.dataset.extAction;
  const value = btn.dataset.extValue || "";
  if (action === "copy") {
    const text = btn.dataset.extText || value;
    try { await navigator.clipboard.writeText(text); toast("已复制", "ok"); }
    catch { toast("复制失败：浏览器未授权剪贴板", "err"); }
  } else if (action === "open") {
    window.open(value, "_blank", "noopener");
  } else if (action === "send") {
    if (!chatFile) { toast("请先打开一个会话", "warn"); return; }
    const input = $("#chatInput");
    if (input) { input.value = value; input.focus(); toast("已填入输入框，确认后发送", "info"); }
  }
}

// ---------- Pi 扩展交互卡片（confirm / select / input / editor） ----------
const UI_METHOD_LABEL = { confirm: "需要确认", select: "请选择", input: "需要输入", editor: "编辑文本" };
/** 交互卡片正文：会话中心与群聊共用，保证两处的按钮与字段完全一致 */
function uiCardBodyHtml(d) {
  const method = d.method || "confirm";
  const id = String(d.id || "");
  if (method === "confirm") {
    return `<p class="ui-card-msg">${esc(d.message || d.title || "请确认操作")}</p>
      <div class="ui-card-actions">
        <button class="ui-card-btn primary" data-ui-answer="confirm" data-ui-id="${esc(id)}">确认</button>
        <button class="ui-card-btn" data-ui-answer="cancel" data-ui-id="${esc(id)}">取消</button>
      </div>`;
  }
  if (method === "select") {
    const opts = Array.isArray(d.options) ? d.options : [];
    return `<p class="ui-card-msg">${esc(d.title || "请选择一个选项")}</p>
      <div class="ui-card-options">${opts.map((o, i) => `<button class="ui-card-option" data-ui-answer="value" data-ui-value="${esc(o)}" data-ui-id="${esc(id)}"><span class="ui-card-optidx">${i + 1}</span>${esc(o)}</button>`).join("")}</div>`;
  }
  if (method === "input") {
    return `<p class="ui-card-msg">${esc(d.title || "请输入内容")}</p>
      <div class="ui-card-input-row"><input class="ui-card-input" data-ui-input="${esc(id)}" placeholder="${esc(d.placeholder || "输入…")}" value="${esc(d.prefill || "")}"><button class="ui-card-btn primary" data-ui-answer="input" data-ui-id="${esc(id)}">提交</button></div>`;
  }
  if (method === "editor") {
    return `<p class="ui-card-msg">${esc(d.title || "编辑文本")}</p>
      <textarea class="ui-card-textarea" data-ui-input="${esc(id)}" rows="5">${esc(d.prefill || "")}</textarea>
      <div class="ui-card-actions"><button class="ui-card-btn primary" data-ui-answer="input" data-ui-id="${esc(id)}">提交</button></div>`;
  }
  return "";
}
/** 服务端 ui_resolved 的权威文案：区分主动应答与超时，两处通道共用 */
function uiResolvedLabel(d) {
  return d.byTimeout ? "已超时" : d.cancelled ? "已取消" : d.confirmed === true ? "已确认" : d.confirmed === false ? "已拒绝" : "已提交";
}
function chatRenderUICard(d) {
  const box = $("#chatMessages");
  if (!box) return;
  const method = d.method || "confirm";
  const id = String(d.id || "");
  const body = uiCardBodyHtml(d);
  const wrap = document.createElement("div");
  wrap.className = "ui-card";
  wrap.id = `ui-card-${CSS.escape(id)}`;
  wrap.dataset.uiId = id;
  wrap.innerHTML = `<div class="ui-card-head"><svg class="icon"><use href="#i-command"/></svg><b>${esc(UI_METHOD_LABEL[method] || "交互请求")}</b><span class="ui-card-wait">等待回应…</span></div>${body}`;
  box.appendChild(wrap);
  wrap.querySelectorAll("[data-ui-answer]").forEach((btn) => btn.addEventListener("click", () => {
    const answer = btn.dataset.uiAnswer;
    if (answer === "confirm") chatAnswerUI(id, { confirmed: true }, wrap);
    else if (answer === "cancel") chatAnswerUI(id, { cancelled: true }, wrap);
    else if (answer === "value") chatAnswerUI(id, { value: btn.dataset.uiValue }, wrap);
    else if (answer === "input") {
      const inp = wrap.querySelector(`[data-ui-input="${CSS.escape(id)}"]`);
      chatAnswerUI(id, { value: inp ? inp.value : "" }, wrap);
    }
  }));
  if (method === "input") {
    const inp = wrap.querySelector(`[data-ui-input="${CSS.escape(id)}"]`);
    inp?.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); chatAnswerUI(id, { value: inp.value }, wrap); } });
    inp?.focus();
  }
  chatScroll();
}
function chatMarkUICard(id, label) {
  const wrap = document.getElementById(`ui-card-${CSS.escape(String(id))}`);
  if (!wrap) return;
  wrap.classList.add("answered");
  const head = wrap.querySelector(".ui-card-wait");
  if (head) { head.textContent = label; head.className = "ui-card-wait done"; }
  wrap.querySelectorAll("button,input,textarea").forEach((el) => { el.disabled = true; });
}
async function chatAnswerUI(id, payload, wrap) {
  if (!chatFile) return;
  try {
    await api("/api/chat/ui-response", { method: "POST", body: JSON.stringify({ file: chatFile, id, ...payload }) });
    // 乐观更新一条；随后 SSE 的 ui_resolved 会用服务端权威文案覆盖（含超时区分）
    const label = payload.cancelled ? "已取消" : payload.confirmed === true ? "已确认" : payload.confirmed === false ? "已拒绝" : "已提交";
    chatMarkUICard(id, label);
  } catch (e) {
    toast(e.message, "err");
  }
}
function chatResolveUICard(d) {
  // 服务端权威：区分主动应答 / 超时。SSE 后到会覆盖乐观更新，避免正常应答被误标「已超时」
  chatMarkUICard(d.id, uiResolvedLabel(d));
}
function chatClearUICards() {
  $$("#chatMessages .ui-card").forEach((el) => el.remove());
}

// ---------- 群聊内的 Pi 交互卡片（组织 SSE 通道） ----------
// 群聊任务复用 getChatSession，但面板不订阅 chatES；后端把 ui_request 转发成
// group_ui_request 组织事件，这里就地渲染并应答，避免 Pi 的确认请求只能等超时。
const GC_UI_CARD_ID = (id) => `gc-ui-card-${CSS.escape(String(id))}`;
function gcRenderUICard(d) {
  const box = $("#gcMessages");
  if (!box || !d?.id) return;
  const id = String(d.id);
  if (document.getElementById(GC_UI_CARD_ID(id))) return;
  box.querySelector(".gc-welcome")?.remove();
  const who = empById(d.assignee)?.name || d.assignee || "任务";
  const holder = document.createElement("div");
  holder.className = "gc-ui-card-wrap";
  holder.innerHTML = `<div class="gc-ui-card-from">${esc(who)} · 等待你的回应</div>`;
  const wrap = document.createElement("div");
  wrap.className = "ui-card";
  wrap.id = GC_UI_CARD_ID(id);
  wrap.dataset.uiId = id;
  wrap.innerHTML = `<div class="ui-card-head"><svg class="icon"><use href="#i-command"/></svg><b>${esc(UI_METHOD_LABEL[d.method] || "交互请求")}</b><span class="ui-card-wait">等待回应…</span></div>${uiCardBodyHtml(d)}`;
  holder.appendChild(wrap);
  box.appendChild(holder);
  const answer = (payload) => gcAnswerUI(d.sessionFile, id, payload);
  wrap.querySelectorAll("[data-ui-answer]").forEach((btn) => btn.addEventListener("click", () => {
    const a = btn.dataset.uiAnswer;
    if (a === "confirm") answer({ confirmed: true });
    else if (a === "cancel") answer({ cancelled: true });
    else if (a === "value") answer({ value: btn.dataset.uiValue });
    else if (a === "input") answer({ value: wrap.querySelector(`[data-ui-input="${CSS.escape(id)}"]`)?.value || "" });
  }));
  if (d.method === "input") {
    const inp = wrap.querySelector(`[data-ui-input="${CSS.escape(id)}"]`);
    inp?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); answer({ value: inp.value }); }
    });
    inp?.focus();
  }
  gcScroll();
}
function gcMarkUICard(id, label) {
  const wrap = document.getElementById(GC_UI_CARD_ID(id));
  if (!wrap) return;
  wrap.classList.add("answered");
  const head = wrap.querySelector(".ui-card-wait");
  if (head) { head.textContent = label; head.className = "ui-card-wait done"; }
  wrap.querySelectorAll("button,input,textarea").forEach((el) => { el.disabled = true; });
}
async function gcAnswerUI(file, id, payload) {
  if (!file) { toast("会话已断开，无法回应", "err"); return; }
  try {
    await api("/api/chat/ui-response", { method: "POST", body: JSON.stringify({ file, id, ...payload }) });
    const label = payload.cancelled ? "已取消" : payload.confirmed === true ? "已确认" : payload.confirmed === false ? "已拒绝" : "已提交";
    gcMarkUICard(id, label);
  } catch (e) {
    toast(e.message, "err");
  }
}
/** 打开群聊时恢复仍挂起的卡片：后端按 groupId+chatId 聚合，不会串到其他群聊 */
async function gcLoadPendingUICards() {
  const gid = gcState.groupId, cid = gcState.chatId;
  if (!gid) return;
  try {
    const list = await api(`/api/chat/ui-pending?groupId=${encodeURIComponent(gid)}&chatId=${encodeURIComponent(cid)}`);
    if (gcState.groupId !== gid || gcState.chatId !== cid) return; // 已切换群聊，丢弃过期结果
    (Array.isArray(list) ? list : []).forEach((d) => {
      if (!document.getElementById(GC_UI_CARD_ID(d.id))) gcRenderUICard(d);
    });
  } catch {}
}

/** 聊天头本轮用量徽标：数据来自 message_end 的真实 usage，明确标注「本轮」 */
function chatUpdateUsageBadge() {
  const badge = $("#chatUsageBadge");
  if (!badge) return;
  if (!chatRunUsage) { badge.classList.add("hidden"); return; }
  const info = usageInfo(chatRunUsage, adminFx, chatRunCostCny, [...chatRunCostLabels].join("、"));
  if (!info) { badge.classList.add("hidden"); return; }
  badge.textContent = `本轮 ${info.short}`;
  badge.classList.remove("hidden");
}

/**
 * 消息区本轮消耗 chip：token 与金额都来自 message_end 的真实 usage，不显示虚构积分。
 * 只挂在员工消息头（正文气泡 / 思考占位），不挂用户消息头，也不挂工具步骤条——
 * 步骤条已归入气泡内部，员工名那一行已有同一份统计，重复显示反而碍眼。
 * Pi 的 usage 是整轮模型消耗，没有可拆分的「工具调用 token」，不做估算。
 * extraTarget 只在 message_end 传入已定型的正文气泡，不用于用户消息。
 */
function chatAttachUsageChip(info, extraTarget = null) {
  if (!info) return;
  const html = `<span class="chat-usage-chip" title="${esc(info.long)}">本轮消耗 ${esc(info.short)}</span>`;
  const targets = new Set();
  // 正文气泡（员工回复）
  if (chatStreamEl?.isConnected) {
    const head = chatStreamEl.querySelector(".chat-msg-head");
    if (head) targets.add(head);
  }
  // 思考/执行占位气泡（员工侧）：思考阶段也能看到「统计中…」，但挂的是员工名那一行
  if (chatThinkingEl?.isConnected) {
    const head = chatThinkingEl.querySelector(".chat-msg-head");
    if (head) targets.add(head);
  }
  if (extraTarget?.isConnected && extraTarget !== chatStreamEl) {
    const head = extraTarget.querySelector(".chat-msg-head");
    if (head) targets.add(head);
  }
  for (const target of targets) {
    target.querySelectorAll(":scope > .chat-usage-chip").forEach((el) => el.remove());
    target.insertAdjacentHTML("beforeend", html);
  }
}

/** Pi 的锁文件删除被运行环境拦截时的可操作提示（沙箱/安全软件场景） */
function chatShowLockError() {
  chatSetRunning(false);
  chatSetStatus("err", "环境拦截");
  const box = $("#chatMessages");
  if (box.querySelector(".chat-fatal")) return;
  box.innerHTML = `<div class="chat-fatal">
    <div class="chat-fatal-icon"><svg class="icon"><use href="#i-circle-alert"/></svg></div>
    <h3>Pi 无法启动：运行环境拦截了配置文件锁</h3>
    <p>管理端已默认让 Pi 使用隔离运行时目录，避免触碰 <code>~/.pi/agent/*.lock</code>；当前仍被拦截，说明该进程仍在受限环境里。请先重启管理端；若仍出现，再用普通终端启动。</p>
    <p class="chat-fatal-lead">普通终端启动命令：</p>
    <pre>cd /Users/lishuai/ai/pi/my-workspace/admin
node server.mjs --port 8787</pre>
    <p class="chat-fatal-note">普通终端没有该限制，启动后刷新本页即可正常对话。管理端界面本身的功能不受影响。</p>
  </div>`;
}

async function viewSession(file, name) {
  // 从群聊切回普通会话：先把群聊卡片归位到弹层槽
  if (gcState.host === "session") closeGroupChat();
  // 左侧标出这条会话的归属：群 > 员工 > 我的会话；不切换左侧筛选（仍保持“全部会话”）
  const ownerSession = sessionsCache.find((s) => s.file === file)
    || { employeeId: String(file).match(/org-workspaces-(emp-[a-z0-9]+)/)?.[1] || null };
  sessionActiveOwner = sessionOwnerKey(ownerSession);
  renderSessionEmpList(true);
  if (chatFile === file && chatES) {
    $("#sessionDetailPanel").classList.remove("hidden");
    $("#sessionChatEmpty").classList.add("hidden");
    chatScroll();
    return;
  }
  // 切换会话时清掉上一条会话未发送的图片与引用，避免发错对象
  chatPendingImages = [];
  chatRenderAttachPreview();
  chatRefs = [];
  renderChatRefs();
  refHide();

  // 高亮选中的会话卡片；显示聊天栏、隐藏空状态
  $$(".sess-conv-item").forEach((el) => el.classList.toggle("active", el.dataset.file === file));
  $("#sessionDetailPanel").classList.remove("hidden");
  $("#sessionChatEmpty").classList.add("hidden");

  // 关闭上一条连接
  if (chatES) { try { chatES.close(); } catch {} chatES = null; }
  // 员工工作台的 edES 可能正连着同一会话文件（切 tab 离开对话时若未清理），
  // 两条 SSE 会让 user_echo/delta 各推两次、消息翻倍——这里兜底关掉，确保同 file 全站只有一条连接。
  if (typeof edES !== "undefined" && edES) {
    let edFile = "";
    try {
      const u = String(edES.url || "");
      const m = u.match(/[?&]file=([^&]*)/);
      if (m) edFile = decodeURIComponent(m[1]);
    } catch {}
    if (edFile === file) stopEdChat();
  }
  chatFile = file;
  syncSummaryToggle();
  chatCurrentModel = null;
  chatHideThinking();
  chatStreamEl = null;
  chatStreamText = "";
  chatHistoryCount = 0;
  // 员工会话显示员工名，普通会话显示 Pi
  chatAgentName = "Pi";
  chatAgentId = "";
  const empMatch = file.match(/org-workspaces-(emp-[a-z0-9]+)/);
  if (empMatch) {
    chatAgentId = empMatch[1];
    try {
      const list = await api("/api/org/employees");
      const emp = (Array.isArray(list) ? list : list.employees || []).find((e) => e.id === empMatch[1]);
      if (emp) chatAgentName = emp.name || emp.id || "Pi";
    } catch {}
  } else {
    const labelMatch = name && String(name).match(/^与(.+)对话(?:\s*·.*)?$/);
    if (labelMatch) chatAgentName = labelMatch[1];
  }

  chatSessionName = name || "";
  $("#sessionDetailPanel").classList.remove("hidden");
  renderChatTitle();
  $("#chatMessages").innerHTML = `<div class="chat-welcome"><svg class="icon" style="width:30px;height:30px"><use href="#i-sparkle"/></svg><p>正在连接 Pi…</p></div>`;
  $("#chatModelBadge").textContent = "连接中…";
  $("#chatModelBadge")?.classList.add("hidden");
  chatRunUsage = null;
  chatRunCostCny = 0;
  chatRunCostLabels = new Set();
  $("#chatUsageBadge")?.classList.add("hidden");
  chatHideSteerNotice();
  chatCloseOutline();
  chatCloseFiles();
  chatClearExtUI();
  chatSetStatus("", "连接中");

  try {
    // 1) 先加载历史消息（只读接口，不受解锁影响）
    const d = await api(`/api/session?file=${encodeURIComponent(file)}`);
    $("#chatMessages").innerHTML = "";
    // model_change / compaction 等系统事件也会出现在 entries 里，不能据此判断「有消息」。
    // 否则清空后一条都不渲染，聊天区就是一片空白。
    // toolResult 也要保留：它是工具执行的输出，属于「过程块」，不该被当正文逐条刷屏。
    const visible = (d.entries || []).filter((e) =>
      ["user", "assistant", "toolResult"].includes(e.role) && (e.text || e.blocks?.length || e.error));
    if (visible.length) {
      // 一轮对话里可能有几十条「只有 thinking / toolCall」的 assistant 消息。
      // 先把过程块攒起来，遇到下一条正文（或用户消息）时合并成一条「查看 N 个步骤」。
      // 注：Pi 的任务会话里，工具结果常作为独立 toolResult 消息出现（role=toolResult、text 是输出），
      // 若按正文处理就会每条都 flush，导致截屏里那样一串「查看 1 个步骤」。
      let pendingBlocks = [];
      // anchor 传入时把步骤条挂到对应助手气泡下方，避免夹在用户消息与正文之间
      const flushProcess = (anchor = null) => {
        if (!pendingBlocks.length) return;
        chatProcessFold(pendingBlocks, anchor);
        pendingBlocks = [];
      };
      for (const e of visible) {
        const info = usageInfo(e.usage, undefined, e.costCny, e.priceLabel);
        const meta = [
          e.model ? `${e.provider}/${e.model}` : "",
          info ? `${info.short}（${info.source}）` : "",
        ].filter(Boolean).join(" · ");
        chatHistoryCount++;
        if (e.role === "user") {
          flushProcess();
          chatBubble("user", e.text, "", false, e.images || [], e.id || "");
          continue;
        }
        if (e.role === "toolResult") {
          // 工具结果归入过程块（折叠展示），不再单独成一条正文气泡
          pendingBlocks.push({ kind: "toolResult", name: e.toolName || "工具", text: e.text || "" });
          continue;
        }
        if (e.blocks?.length) pendingBlocks.push(...e.blocks);
        // 模型响应失败：即使没有正文也要显示错误气泡（持久保留，刷新后仍在）
        if (e.error) {
          // 无正文时 rich=false 建壳（rich=true 会被空白拦截），再手动按富文本渲染错误块
          const bubble = chatBubble("assistant", e.text || "", meta, !!e.text, [], e.id || "");
          flushProcess(bubble); // 步骤条挂到这条助手气泡下方
          if (bubble) {
            const textEl = bubble.querySelector(".chat-msg-text");
            textEl.classList.add("rt-rendered");
            textEl.innerHTML += `<div class="rt-error"><svg class="icon"><use href="#i-circle-alert"/></svg><div class="rt-error-text"><b>模型响应失败</b><span>${esc(e.error)}</span></div></div>`;
          }
        } else if (e.text) {
          const bubble = chatBubble("assistant", e.text, meta, true, [], e.id || "");
          flushProcess(bubble); // 步骤条挂到这条助手气泡下方
        }
      }
      flushProcess();
    } else {
      renderChatIntro();
    }
  } catch (e) {
    $("#chatMessages").innerHTML = `<div class="chat-welcome"><svg class="icon" style="width:30px;height:30px"><use href="#i-circle-alert"/></svg><p>${esc(e.message)}</p></div>`;
  }

  // 2) 建立 SSE 长连接
  // 休眠中：历史消息（第 1 步只读接口）已照常显示，但建立实时连接会被后端以 503 拒绝。
  // 与其弹「出错了」吓人，这里直接跳过连接、温和提示；唤醒后 toggleHibernate 会补连。
  if (typeof hibernating !== "undefined" && hibernating) {
    chatSetStatus("warn", "休眠中");
    $("#chatModelBadge").textContent = "休眠中";
    $("#chatModelBadge")?.classList.remove("hidden");
    toast("休眠中，历史消息可查看；点「结束休眠」后可实时对话", "info");
    return;
  }
  try {
    chatES = new EventSource(`/api/chat/stream?file=${encodeURIComponent(file)}`);
    chatES.addEventListener("hello", (ev) => {
      const d = JSON.parse(ev.data);
      if (d.model) chatSetModelDisplay(d.model);
      else { $("#chatModelBadge").textContent = "默认模型"; chatSyncModelBadge(); }
      const introModel = $("#chatMessages .chat-intro-model");
      if (introModel) introModel.textContent = $("#chatModelBadge").textContent;
      chatSetStatus("ok", "已连接");
    });
    chatES.addEventListener("state", (ev) => {
      const d = JSON.parse(ev.data);
      if (d.model) chatSetModelDisplay(d.model);
      if (typeof d.isStreaming === "boolean") chatSetRunning(d.isStreaming);
      chatUpdateStateBadge(d);
    });
    chatES.addEventListener("user_echo", (ev) => {
      const d = JSON.parse(ev.data);
      $$("#chatMessages .chat-welcome, #chatMessages .chat-intro").forEach((el) => el.remove());
    chatBubble("user", d.text, "", false, d.images || []);
    chatAttachUsageChip({ short: "统计中…", long: "本轮结束后显示真实 token 与金额" });
  });
    chatES.addEventListener("run_start", () => {
      chatHideSteerNotice(); // 新一轮已开始，插队消息正在被处理
      chatStreamText = "";
      // Pi 一次提问内会连续产生多条 assistant 消息（每轮工具调用后重新推理），
      // 每条都发 run_start。工具折叠条必须跨这些消息累积，否则会碎成一串
      // 「查看 1 个步骤」。真正的新一轮在 chatSend 里用 chatResetRunTools() 清空。
      // 关键：工具轮次转正出的助手气泡在正文到达前正文为空，它还要继续承接
      // 后续工具与正文。若在这里无条件置空，它就成了孤儿留在页面上，
      // 下一个 tool 事件再 chatEnsureToolBubble() 建一条 —— 反复堆积出多个
      // 带「统计中…」的 reviewer 空白气泡。空白过程气泡必须保留复用。
      const stillEmpty = chatStreamEl?.isConnected
        && !chatStreamEl.querySelector(".chat-msg-text").textContent.trim();
      if (!stillEmpty) chatStreamEl = null;
      chatRunUsage = null;
      chatRunCostCny = 0;
      chatRunCostLabels = new Set();
      chatSetRunning(true);
    });
    chatES.addEventListener("delta", (ev) => {
      const d = JSON.parse(ev.data);
      if (!d.text) return;
      chatHideThinking(); // 正文开始，移除「正在思考」占位
      chatStreamText += d.text;
      if (!chatStreamEl) {
        // 正文开始：先建正文气泡，再把此前累积的工具步骤条归入气泡内员工名下方，
        // 作为这条回复的「过程细节」——不再让步骤条夹在用户消息与正文之间。
        chatStreamEl = chatBubble("assistant", "");
        if (chatRunTools?.isConnected) chatMountProcessInBubble(chatStreamEl, chatRunTools);
        chatRunTools = null;
        // 「统计中…」原先挂在思考占位上，占位刚被移除，迁到正文气泡，
        // 保证统计态连续可见（直到 message_end 换成真实用量）。
        chatAttachUsageChip({ short: "统计中…", long: "本轮结束后显示真实 token 与金额" });
      }
      chatToolPlaceholder(chatStreamEl, false); // 正文到达，撤掉「正在执行工具…」占位
      chatStreamEl.querySelector(".chat-msg-text").textContent = chatStreamText;
      chatScroll();
    });
    chatES.addEventListener("tool", (ev) => {
      const d = JSON.parse(ev.data);
      const name = d.name || "tool";
      const phase = d.phase || "start";
      if (phase === "start") {
        chatThinkingStep(name); // 占位文案更新为「正在执行 xxx…」，避免长工具调用像卡死
        chatToolRecords.push({ name, detail: chatToolDetail(d.args), phase: "running", isError: false });
      } else {
        // end：更新最后一条同名工具为完成态
        for (let i = chatToolRecords.length - 1; i >= 0; i--) {
          if (chatToolRecords[i].name === name && chatToolRecords[i].phase === "running") {
            chatToolRecords[i].phase = "done";
            chatToolRecords[i].isError = !!d.isError;
            break;
          }
        }
      }
      chatRenderRunTools();
      // 纯工具轮次没有正文 delta：首个工具事件就要把员工气泡立起来，
      // 否则步骤条上方是空的，看起来像员工信息丢了。
      if (!chatStreamEl) chatEnsureToolBubble();
    });
    chatES.addEventListener("ui_request", (ev) => {
      try { chatRenderUICard(JSON.parse(ev.data)); } catch {}
    });
    chatES.addEventListener("ui_resolved", (ev) => {
      try { chatResolveUICard(JSON.parse(ev.data)); } catch {}
    });
    chatES.addEventListener("ui_notice", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.method === "notify" && d.message) {
          toast(stripAnsi(d.message), d.notifyType === "error" ? "err" : d.notifyType === "warning" ? "warn" : "info");
        } else if (d.method === "setWidget") {
          chatSetWidget(d.id, Array.isArray(d.widgetLines) ? d.widgetLines : []);
        } else if (d.method === "setStatus") {
          chatSetExtStatus(d.id, d.statusText || "");
        } else if (d.method === "setTitle" && d.title) {
          const title = stripAnsi(d.title);
          const t = $("#sessionDetailTitle");
          if (t) { t.textContent = title; t.title = title; }
        }
      } catch {}
    });
    // 刷新/重连后恢复挂起的交互卡片：后端 ctx 里还留着未应答的请求
    chatES.addEventListener("open", async () => {
      try {
        const pending = await api(`/api/chat/ui-pending?file=${encodeURIComponent(file)}`);
        for (const p of (pending || [])) {
          if (!document.getElementById(`ui-card-${CSS.escape(String(p.id))}`)) chatRenderUICard(p);
        }
      } catch {}
    });
    chatES.addEventListener("message_end", (ev) => {
      const d = JSON.parse(ev.data);
      chatHideThinking(); // 收到结束事件即清理占位（正常/失败都走这里）
      // 模型响应失败（stopReason=error，如上游 403/余额不足）：后端把原因放在 d.error。
      // 必须在聊天列表里持久显示，不能只靠 toast、更不能把气泡删掉——否则用户以为「没回应」。
      if (d.error) {
        let target = chatStreamEl;
        if (!target) target = chatBubble("assistant", "", ""); // 失败前没有任何 delta，新建一条
        if (target) {
          const textEl = target.querySelector(".chat-msg-text");
          textEl.classList.add("rt-rendered");
          const body = d.text ? richMessage(d.text) : "";
          textEl.innerHTML = body + `<div class="rt-error"><svg class="icon"><use href="#i-circle-alert"/></svg><div class="rt-error-text"><b>模型响应失败</b><span>${esc(d.error)}</span></div></div>`;
          if (d.text) target.dataset.rawText = String(d.text).slice(0, 20000);
        }
        chatSetStatus("err", "响应失败");
        const usageTarget = chatStreamEl;
        chatStreamEl = null;
        chatStreamText = "";
        if (d.usage) {
          chatRunUsage = mergeUsages(chatRunUsage, d.usage);
          chatRunCostCny += Number(d.cost?.cny) || 0;
          if (d.cost?.label) chatRunCostLabels.add(d.cost.label);
          chatAttachUsageChip(usageInfo(chatRunUsage, adminFx, chatRunCostCny, [...chatRunCostLabels].join("、")), usageTarget);
          chatUpdateUsageBadge();
        }
        return;
      }
      if (d.text && chatStreamEl) {
        const textEl = chatStreamEl.querySelector(".chat-msg-text");
        chatToolPlaceholder(chatStreamEl, false);
        textEl.classList.add("rt-rendered"); // 流式气泡建时 rich=false，定格为富文本后要取消 pre-wrap
        textEl.innerHTML = richMessage(d.text);
        chatStreamEl.dataset.rawText = String(d.text).slice(0, 20000); // 供单条手动精简取用
        // 摘要 key：正文指纹，与刷新后历史渲染一致
        const sid = chatSummaryKey(d.text);
        chatStreamEl.dataset.summaryId = sid;
        // 流式气泡建时正文为空，没有「精简」按钮；定格后补上
        if (!chatStreamEl.querySelector(".msg-summary-btn")) {
          const head = chatStreamEl.querySelector(".chat-msg-head");
          if (head) head.insertAdjacentHTML("beforeend", `<button class="msg-ext-btn msg-summary-btn" data-summary-role="chat" onclick="manualSummary(this)" title="对这条消息单独生成精简结论（会额外消耗 token）">${icon("sparkle")}精简</button>`);
        }
        if (chatFile && summaryEnabled(chatFile)) {
          // 已缓存过就直接回填，不再重复调用 LLM
          const cached = summaryCacheGet(sid);
          if (cached) injectSummaryCard(chatStreamEl, cached, ".chat-msg-text", true);
          else renderSummary(chatStreamEl, d.text, sid);
        } else {
          // 未开启自动精简时，若有历史缓存也回填（用户曾手动精简过）
          summaryCacheEnsure().then(() => {
            const hit = summaryCacheGet(sid);
            if (hit && chatStreamEl?.isConnected && !chatStreamEl.querySelector(".rt-summary")) injectSummaryCard(chatStreamEl, hit, ".chat-msg-text", true);
          });
        }
      } else if (!d.text && chatStreamEl) chatStreamEl.remove();
      if (d.usage) {
        chatRunUsage = mergeUsages(chatRunUsage, d.usage);
        chatRunCostCny += Number(d.cost?.cny) || 0;
        if (d.cost?.label) chatRunCostLabels.add(d.cost.label);
        // 顶部徽标 + 员工消息头显示同一份真实用量，不再写底部长文本撑高输入区
        chatAttachUsageChip(usageInfo(chatRunUsage, adminFx, chatRunCostCny, [...chatRunCostLabels].join("、")));
        chatUpdateUsageBadge();
      }
      chatStreamEl = null;
      chatStreamText = "";
    });
    chatES.addEventListener("run_end", (ev) => {
      const d = JSON.parse(ev.data);
      if (chatStreamEl && !chatStreamEl.querySelector(".chat-msg-text").textContent.trim()) {
        // 纯工具轮次（例如点「继续」后只查库、最终没有文本回复）：正文是空壳，
        // 步骤条已归入气泡内。删掉气泡会连员工名和步骤条一起消失。
        // 保留气泡并写一句简洁说明，员工名称和状态就一直在工具区上方。
        if (chatStreamEl.querySelector(".chat-process") && chatToolRecords.length) {
          chatToolPlaceholder(chatStreamEl, false);
          chatStreamEl.querySelector(".chat-msg-text").textContent = `已执行 ${chatToolRecords.length} 个步骤（本轮无文本回复）`;
        } else {
          chatStreamEl.remove();
        }
      }
      if (d.aborted && chatStreamEl) {
        chatStreamEl.querySelector(".chat-msg-text").textContent = (chatStreamText || "") + "  [已停止]";
      }
      chatStreamEl = null;
      chatStreamText = "";
      // 纯工具轮次不会发 message_end，占位若还留着就会残留到下一轮：
      // 下一轮 chatShowThinking() 见它 isConnected 会直接 return，导致整轮没有员工气泡。
      chatHideThinking();
      chatSetRunning(false);
      loadSessions(); // 刷新列表的 token/费用
    });
    chatES.addEventListener("stderr", (ev) => {
      const d = JSON.parse(ev.data);
      const text = String(d.text || "");
      // 锁文件删除被拦截：Pi 启动即崩溃。给出可操作的错误面板，而不是含糊的 toast。
      if (/EPERM|operation not permitted/i.test(text) && /\.lock|rmdir|unlink/i.test(text)) {
        chatShowLockError();
        return;
      }
      const lines = text.split("\n").filter((l) => /error|denied|failed|fatal|exception/i.test(l));
      if (lines.length) toast(`Pi：${lines[0].trim().slice(0, 180)}`, "err");
    });
    chatES.addEventListener("error", (ev) => {
      let msg = "出错了";
      try { msg = JSON.parse(ev.data).message || msg; } catch {}
      toast(msg, "err");
      chatHideThinking();
      chatSetRunning(false);
    });
    chatES.addEventListener("model_changed", (ev) => {
      const d = JSON.parse(ev.data);
      if (d.model) chatSetModelDisplay(d.model);
    });
    chatES.addEventListener("process_exit", (ev) => {
      const d = JSON.parse(ev.data);
      chatHideThinking();
      chatSetRunning(false);
      // 已显示锁错误面板时不再用 toast 覆盖
      if ($("#chatMessages .chat-fatal")) return;
      chatSetStatus("err", "进程已退出");
      toast(`Pi 进程已退出（code ${d.code}）`, "err");
    });
    chatES.onerror = () => {
      // 兜底：若休眠广播没赶上（电脑睡眠太快），这里查一次真实状态，避免把「休眠中」误报成「连接断开」
      api("/api/health").then((h) => {
        if (h?.hibernating && !hibernating) applyRemoteHibernate(true, "合盖自动");
        else chatSetStatus("err", "连接断开");
      }).catch(() => chatSetStatus("err", "连接断开"));
    };
  } catch (e) {
    toast(`连接失败：${e.message}`, "err");
  }

  // 3) 加载模型下拉
  fillChatModels();
  setTimeout(() => $("#chatInput")?.focus(), 300);
}

async function fillChatModels() {
  const sel = $("#chatModelSelect");
  if (!sel) return;
  let data;
  try {
    data = await api("/api/models/configured");
  } catch (e) {
    sel.innerHTML = `<option value="">模型列表加载失败</option>`;
    return;
  }
  const opts = (data.providers || []).map((p) =>
    `<optgroup label="${esc(p.label)}">${(p.models || []).map((m) =>
      `<option value="${esc(p.id)}|${esc(m.id)}" title="${esc(m.id)}">${esc(m.name || m.id)}</option>`).join("")}</optgroup>`).join("");
  sel.innerHTML = `<option value="">${data.total ? "切换模型…" : "请先在「模型与认证」设置模型"}</option>${opts}`;
  if (chatCurrentModel) {
    const val = `${chatCurrentModel.provider}|${chatCurrentModel.modelId}`;
    if ([...sel.options].some((o) => o.value === val)) sel.value = val;
  }
  chatSyncModelBadge(); // 下拉异步填充完成后再判一次是否还需要额外的模型徽标
}

async function chatChangeModel() {
  const sel = $("#chatModelSelect");
  const v = sel.value;
  if (!v || !chatFile) return;
  const [provider, modelId] = v.split("|");
  const restore = () => {
    sel.value = chatCurrentModel ? `${chatCurrentModel.provider}|${chatCurrentModel.modelId}` : "";
  };
  try {
    const r = await api("/api/chat/model", { method: "POST", body: JSON.stringify({ unlocked: true, file: chatFile, provider, modelId }) });
    chatSetModelDisplay(r.model || { provider, id: modelId });
    toast(`已切换到 ${provider}/${modelId}`, "ok");
  } catch (e) { toast(e.message, "err"); restore(); }
}

// ---------- 输入框图片附件 ----------
let chatPendingImages = []; // [{ dataUrl, mimeType }]

function chatRenderAttachPreview() {
  const box = $("#chatAttachPreview");
  if (!box) return;
  box.innerHTML = chatPendingImages.map((im, i) =>
    `<span class="chat-attach-thumb" title="${esc(im.name || "图片")}"><img src="${im.dataUrl}" alt="附件"><button type="button" onclick="chatRemoveImage(${i})" title="移除">×</button></span>`
  ).join("");
  box.classList.toggle("hidden", !chatPendingImages.length);
}
function chatRemoveImage(i) {
  chatPendingImages.splice(i, 1);
  chatRenderAttachPreview();
}
async function chatAddFiles(files) {
  const list = [...(files || [])].filter((f) => /^image\//.test(f.type));
  if (!list.length) return;
  const room = 6 - chatPendingImages.length;
  if (room <= 0) { toast("最多添加 6 张图片", "err"); return; }
  for (const f of list.slice(0, room)) {
    if (f.size > 8 * 1024 * 1024) { toast(`${f.name} 超过 8MB，已跳过`, "err"); continue; }
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.readAsDataURL(f);
      });
      chatPendingImages.push({ dataUrl, mimeType: f.type, name: f.name });
    } catch { toast(`${f.name} 读取失败`, "err"); }
  }
  if (list.length > room) toast(`最多 6 张，已忽略多余图片`, "err");
  chatRenderAttachPreview();
  $("#chatInput")?.focus();
}
function chatFilesChosen(input) {
  chatAddFiles(input.files);
  input.value = "";
}
function chatInputPaste(e) {
  const files = [...(e.clipboardData?.files || [])].filter((f) => /^image\//.test(f.type));
  if (!files.length) return;
  e.preventDefault();
  chatAddFiles(files);
}

async function chatSend() {
  if (!chatFile) return;
  const input = $("#chatInput");
  const message = input.value.trim();
  if (!message && !chatPendingImages.length) return;
  const images = chatPendingImages.map((im) => ({
    mimeType: im.mimeType,
    data: String(im.dataUrl).replace(/^data:image\/[\w+-]+;base64,/i, ""),
  }));
  input.value = "";
  chatPendingImages = [];
  chatRenderAttachPreview();
  try {
    // # 引用：把引用会话列表交给后端注入历史参考；输入框里的 [#引用:xx] 标签从正文剥离
    const refsSnapshot = chatRefs.slice();
    const referenceFiles = refsSnapshot.map((r) => r.file);
    const cleanMessage = message.replace(/\s*\[#引用:[^\]]*\]\s*/g, " ").trim() || message;
    await api("/api/chat/send", {
      method: "POST",
      body: JSON.stringify({ unlocked: true, file: chatFile, message: cleanMessage, images, ...(referenceFiles.length ? { referenceFiles } : {}), ...(chatStreaming ? { streamingBehavior: "steer" } : {}) }),
    });
    chatRefs = [];
    renderChatRefs();
    refHide();
    // 生成中再次发送 = steer 排队：明确反馈消息已收下，本轮结束后优先处理
    if (chatStreaming) chatShowSteerNotice();
    // 新一轮提问：清空上一轮的工具记录（已渲染的折叠条保留），避免步骤跨轮累积
    chatResetRunTools();
    $("#chatUsageBadge")?.classList.add("hidden");
    chatSetRunning(true);
    // 立刻给出「正在思考」反馈：模型思考阶段无正文 delta，不占位会像卡住
    chatShowThinking();
  } catch (e) {
    toast(e.message, "err");
    input.value = message; // 恢复文字；图片不恢复，避免误重发
    if (refsSnapshot.length) { chatRefs = refsSnapshot; renderChatRefs(); } // 引用不因发送失败丢失
  }
}

function chatInputKeydown(e) {
  if (refKeydown(e)) return;
  if (mentionKeydown(e)) return;
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); chatSend(); }
}

// ---------- 任务 → 会话：跳转到会话中心，或在弹窗里打开同一条实时会话 ----------
async function openTaskSession(file, fallbackName = "", mode = "jump") {
  if (!file) { toast("该任务还没有会话，先调用 Pi 执行", "err"); return; }
  closeTaskDetail();
  if (mode === "popup") { await openTaskSessionModal(file, fallbackName); return; }
  switchTab("sessions");
  await loadSessions();
  const s = sessionsCache.find((x) => x.file === file);
  if ($("#sessionSearch")) $("#sessionSearch").value = "";
  sessionSelectedEmp = "__all__";
  sessionActiveOwner = "";
  renderSessionEmpList();
  renderSessions();
  await viewSession(file, s?.name || fallbackName || "任务会话");
}

async function openTaskSessionModal(file, fallbackName = "") {
  const panel = $("#sessionDetailPanel");
  const body = $("#sessionViewModalBody");
  if (!panel || !body) return;
  // 把会话中心现成的聊天面板临时挂进弹窗，复用同一条 SSE 连接，不重复建连
  body.appendChild(panel);
  panel.classList.remove("hidden");
  $("#sessionChatEmpty")?.classList.remove("hidden");
  $("#sessionViewTitle").textContent = fallbackName || "任务会话";
  $("#sessionViewModal").classList.remove("hidden");
  const s = sessionsCache.find((x) => x.file === file);
  await viewSession(file, s?.name || fallbackName || "任务会话");
  $("#sessionViewTitle").textContent = chatSessionName || fallbackName || "任务会话";
}

function closeTaskSessionModal() {
  const modal = $("#sessionViewModal");
  if (!modal || modal.classList.contains("hidden")) return;
  modal.classList.add("hidden");
  const panel = $("#sessionDetailPanel");
  const chatPane = $(".sess-chat");
  const groupHost = $("#sessionGroupHost");
  if (chatPane && groupHost) chatPane.insertBefore(panel, groupHost);
  else chatPane?.appendChild(panel);
  if (chatFile) {
    panel.classList.remove("hidden");
    $("#sessionChatEmpty")?.classList.add("hidden");
  } else {
    panel.classList.add("hidden");
    $("#sessionChatEmpty")?.classList.remove("hidden");
  }
  setTimeout(() => { try { chatScroll(); } catch {} }, 80);
}

async function chatStop() {
  if (!chatFile) return;
  try {
    await api("/api/chat/abort", { method: "POST", body: JSON.stringify({ file: chatFile }) });
    toast("已请求停止", "ok");
  } catch (e) { toast(e.message, "err"); }
}

function closeSessionDetail() {
  $("#sessionDetailPanel").classList.add("hidden");
  $("#sessionChatEmpty").classList.remove("hidden");
  $$(".sess-conv-item").forEach((el) => el.classList.remove("active"));
  if (chatES) { try { chatES.close(); } catch {} chatES = null; }
  chatFile = null;
  sessionActiveOwner = "";
  renderSessionEmpList();
  chatSetRunning(false);
}

// ---------- 新开会话：直接创建并在右侧开聊 ----------
async function quickCreateSession() {
  // 手建的会话都是对话任务；从自动任务页点「+」时自动切回对话任务
  if (sessionTaskTab === "auto") {
    sessionTaskTab = "chat";
    renderSessionTaskTabs();
    renderSessionEmpList();
  }
  let cwd = overviewData?.workspace || "";
  const emp = employeesCache.find((e) => e.id === sessionSelectedEmp);
  // 当前归属是群组时，新建的 Pi 会话也要挂到该群组，不能掉进「我的会话」
  const ownerKey = sessionSelectedEmp.startsWith("group:") ? sessionSelectedEmp : (sessionActiveOwner || "");
  const groupId = ownerKey.startsWith("group:") ? ownerKey.slice(6) : "";
  const group = groupId ? groupsCache.find((g) => g.id === groupId) : null;
  const d = new Date();
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const name = group
    ? `群聊 · ${group.name || groupId} · ${hhmm}`
    : emp?.workspace
      ? `与${emp.name || emp.id}对话 · ${hhmm}`
      : `新会话 · ${hhmm}`;
  if (emp?.workspace) cwd = `${cwd.replace(/\/$/, "")}/${emp.workspace.replace(/^\//, "")}`;
  try {
    const r = await api("/api/session/quick-create", {
      method: "POST",
      body: JSON.stringify({ unlocked: true, cwd, name, groupId }),
    });
    await loadSessions();
    await viewSession(r.file, r.name);
    toast("已创建，可以直接开始聊天", "ok");
  } catch (e) { toast(e.message, "err"); }
}

// 会话名：右侧标题就地修改（回车保存，Esc 取消）
let chatSessionName = "";
function renderChatTitle() {
  const h = $("#sessionDetailTitle");
  if (!h) return;
  const label = sessionDisplayLabel(chatSessionName || (chatFile ? chatFile.split("/").pop() : ""));
  h.textContent = label;
  h.title = label; // 标题限长省略，悬停显示全名
  $("#chatRenameBtn")?.classList.remove("hidden");
}
function startChatRename() {
  if (!chatFile) { toast("请先打开一条会话", "err"); return; }
  const h = $("#sessionDetailTitle");
  h.innerHTML = `<input id="chatRenameInput" class="chat-rename-input" value="${esc(chatSessionName)}" maxlength="80" placeholder="输入会话名称">`;
  $("#chatRenameBtn")?.classList.add("hidden");
  const input = $("#chatRenameInput");
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    if (!save) { renderChatTitle(); return; }
    const name = input.value.trim();
    if (!name) { toast("名称不能为空", "err"); renderChatTitle(); return; }
    try {
      await api("/api/session/rename", {
        method: "POST",
        body: JSON.stringify({ unlocked: true, file: chatFile, name }),
      });
      chatSessionName = name;
      await loadSessions();
      toast("已重命名", "ok");
    } catch (e) { toast(e.message, "err"); }
    renderChatTitle();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true), { once: true });
}

function exportSession(file) {
  window.location.href = `/api/session/export?file=${encodeURIComponent(file)}`;
  toast("已开始下载", "ok");
}

async function deleteSession(file, id, name) {
  const label = (name && String(name).trim()) ? String(name) : `${String(id || "").slice(0, 8)}…`;
  if (!(await appConfirm({
    title: "删除会话", subtitle: "彻底删除，不可恢复",
    message: `确定删除会话「${label}」吗？`,
    detail: "会话文件将被直接删除以释放磁盘空间，不会保留备份，删除后无法找回。",
    okText: "确认删除", icon: "trash", tone: "danger", safe: false,
  }))) return;
  try {
    await api("/api/session", { method: "DELETE", body: JSON.stringify({ file }) });
    toast("会话已彻底删除，磁盘空间已释放", "ok");
    if (chatFile === file) closeSessionDetail();
    loadSessions();
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 模型与认证 ----------
async function loadModels() {
  const d = await api("/api/models");
  const defs = [
    ["默认 Provider", d.defaultProvider],
    ["默认模型", d.defaultModel],
    ["默认思考级别", d.defaultThinkingLevel],
    ["启用的模型模式", d.enabledModels.length ? d.enabledModels.join(", ") : "(全部)"],
  ];
  $("#modelDefaults").innerHTML = defs.map(([k, v]) => `<div class="kv"><span class="k">${esc(k)}</span><span class="v">${String(v) === "(自动)" ? esc(v) + ' <span class="tag type">跟随 Pi</span>' : esc(v)}</span></div>`).join("");

  const credBody = $("#credTable tbody");
  credBody.innerHTML = d.credentials.length ? d.credentials.map((c) => `<tr>
    <td><b>${esc(c.provider)}</b></td>
    <td><span class="tag type">${esc(c.type)}</span></td>
    <td class="mono">${esc(c.key || "—")}</td>
    <td class="mono">${c.oauth ? `access: ${esc(c.oauth.access)}<br>refresh: ${esc(c.oauth.refresh)}` : "—"}</td>
    <td>${c.hasEnv ? "有" : "—"}</td>
  </tr>`).join("") : emptyState("key", "还没有保存的凭证", "在 Pi 终端执行 <code>/login</code> 登录后，凭证会显示在这里。密钥始终脱敏显示。");

  const provBody = $("#providerTable tbody");
  provBody.innerHTML = d.configuredProviders.length ? d.configuredProviders.map((p) => {
    const modelCells = p.models.length
      ? p.models.map((m) => `<div style="display:flex;align-items:center;gap:6px;margin:2px 0">
          <span class="mono">${esc(m)}</span>
          <button class="icon-btn" style="width:22px;height:22px" title="删除该模型"
            onclick='removeModel(${JSON.stringify(p.id)},${JSON.stringify(m)})'>${icon("x", "icon-sm")}</button>
        </div>`).join("")
      : "—";
    return `<tr>
      <td><b>${esc(p.id)}</b></td>
      <td class="mono">${esc(p.baseUrl || "—")}</td>
      <td class="mono">${esc(p.api || "—")}</td>
      <td class="mono">${esc(p.apiKey || "—")}</td>
      <td>${modelCells}</td>
      <td><button class="btn btn-sm" onclick='addModelTo(${JSON.stringify(p.id)},${JSON.stringify(p.baseUrl)},${JSON.stringify(p.api)})'>${icon("plus", "icon-sm")}加模型</button></td>
    </tr>`;
  }).join("") : emptyState("server", "还没有自定义端点",
    "点右上角「新增模型」从内置目录挑选，或在 <code>models.json</code> 里手动配置。",
    `<button class="btn primary" onclick="openAddModel()">${icon("plus")}新增模型</button>`);

  loadModelTestList();
}

// ---------- 模型连通性校验 ----------
let modelTestTargets = [];
let modelDefaultsData = { provider: "", modelId: "" };
let setDefaultConfigured = [];

/** 直接把某个已配置模型设为默认（列表行内按钮） */
async function setDefaultModel(provider, modelId, name) {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  try {
    const r = await api("/api/models/set-default", {
      method: "POST",
      body: JSON.stringify({ unlocked: true, provider, modelId }),
    });
    toast(`已设为默认：${name || modelId}`, "ok");
    await loadModels();
  } catch (e) { toast(e.message, "err"); }
}

/** 打开「设置默认模型」弹窗：按 Provider 分组列出已配置模型 */
async function openSetDefault() {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  try {
    const data = await api("/api/models/configured");
    setDefaultConfigured = data.providers || [];
    modelDefaultsData = { provider: data.defaultProvider || "", modelId: data.defaultModel || "" };
  } catch (e) { toast(e.message, "err"); return; }
  const pSel = $("#sd-provider");
  pSel.innerHTML = '<option value="">— 请选择 Provider —</option>' +
    setDefaultConfigured.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}（${esc(p.id)}）</option>`).join("");
  $("#sd-model").innerHTML = '<option value="">— 先选 Provider —</option>';
  const notice = $("#sd-notice");
  notice.style.display = "none";
  // 预选当前默认
  if (modelDefaultsData.provider && setDefaultConfigured.some((p) => p.id === modelDefaultsData.provider)) {
    pSel.value = modelDefaultsData.provider;
    onSetDefaultProvider();
    const mSel = $("#sd-model");
    if (modelDefaultsData.modelId) mSel.value = modelDefaultsData.modelId;
  }
  $("#setDefaultModal").classList.remove("hidden");
}

function closeSetDefault() { $("#setDefaultModal").classList.add("hidden"); }

function onSetDefaultProvider() {
  const pid = $("#sd-provider").value;
  const mSel = $("#sd-model");
  const p = setDefaultConfigured.find((x) => x.id === pid);
  mSel.innerHTML = p
    ? p.models.map((m) => `<option value="${esc(m.id)}">${esc(m.name)} — ${esc(m.id)}</option>`).join("")
    : '<option value="">— 先选 Provider —</option>';
}

async function submitSetDefault() {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  const provider = $("#sd-provider").value;
  const modelId = $("#sd-model").value;
  if (!provider || !modelId) { toast("请选择 Provider 和模型", "err"); return; }
  try {
    await api("/api/models/set-default", {
      method: "POST",
      body: JSON.stringify({ unlocked: true, provider, modelId }),
    });
    closeSetDefault();
    toast("默认模型已设置", "ok");
    await loadModels();
  } catch (e) { toast(e.message, "err"); }
}

async function loadModelTestList() {
  const box = $("#modelTestList");
  if (!box) return;
  modelTestTargets = [];
  let data;
  try { data = await api("/api/models/configured"); }
  catch (e) { box.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; return; }
  modelDefaultsData = { provider: data.defaultProvider || "", modelId: data.defaultModel || "" };
  for (const p of data.providers || []) {
    for (const m of p.models || []) modelTestTargets.push({ provider: p.id, label: p.label, modelId: m.id, name: m.name });
  }
  box.innerHTML = modelTestTargets.length ? modelTestTargets.map((m, i) => {
    const isDefault = m.provider === modelDefaultsData.provider && m.modelId === modelDefaultsData.modelId;
    return `<div class="model-test-row ${isDefault ? "is-default" : ""}">
      <div class="model-test-info">
        <b>${esc(m.label)}${isDefault ? ' <span class="tag type">默认</span>' : ""}</b>
        <span class="mono">${esc(m.name)} — ${esc(m.modelId)}</span>
      </div>
      <span class="model-test-result" id="modelTestResult-${i}">未测试</span>
      <button class="btn btn-sm ${isDefault ? "" : "primary"}" onclick='setDefaultModel(${JSON.stringify(m.provider)},${JSON.stringify(m.modelId)},${JSON.stringify(m.name)})' ${isDefault ? "disabled" : ""}>${isDefault ? "当前默认" : "设为默认"}</button>
      <button class="btn btn-sm" onclick="testModel(${i})">测试</button>
    </div>`;
  }).join("")
    : `<div class="empty">还没有已设置的模型，请点右上角「新增模型」</div>`;
}

async function testModel(index) {
  const m = modelTestTargets[index];
  const el = $(`#modelTestResult-${index}`);
  if (!m || !el) return;
  el.className = "model-test-result testing";
  el.textContent = "测试中…";
  try {
    const r = await api("/api/models/test", {
      method: "POST",
      body: JSON.stringify({ provider: m.provider, modelId: m.modelId }),
    });
    el.textContent = r.ok ? `✓ 可用 · ${r.latencyMs} ms` : `✗ ${r.error || "校验失败"}`;
    el.className = `model-test-result ${r.ok ? "ok" : "err"}`;
    el.title = r.ok ? `HTTP ${r.status}` : (r.error || "");
  } catch (e) {
    el.textContent = `✗ ${e.message}`;
    el.className = "model-test-result err";
    el.title = e.message;
  }
}

async function testAllModels() {
  for (let i = 0; i < modelTestTargets.length; i++) await testModel(i);
}

// ---------- 新增模型弹窗 ----------
let providerCatalog = [];
// 「模型与认证」里真正配置过的模型：员工/团队/会话的选择下拉统一用这份，
// 不用全量 providerCatalog，避免出现一堆没配密钥、选了也跑不起来的选项。
let configuredModels = { providers: [], total: 0, defaultProvider: "", defaultModel: "" };
let modelManualMode = false;

async function ensureConfiguredModels(force = false) {
  if (force || !configuredModels.providers.length) {
    try { configuredModels = await api("/api/models/configured"); }
    catch { configuredModels = { providers: [], total: 0, defaultProvider: "", defaultModel: "" }; }
  }
  return configuredModels;
}
function getConfiguredProvider(id) {
  return (configuredModels.providers || []).find((p) => p.id === id);
}

async function ensureBuiltinProviders() {
  if (!builtinProviders.length) {
    try { builtinProviders = await api("/api/models/builtin-providers"); } catch {}
  }
}

async function ensureProviderCatalog(force = false) {
  if (force || !providerCatalog.length) {
    try { providerCatalog = await api("/api/models/provider-catalog"); } catch {}
  }
}

function getProviderById(id) { return providerCatalog.find((p) => p.id === id); }

function populateProviderSelect() {
  const sel = $("#mf-providerSelect");
  if (!sel) return;
  const groups = { cn: [], global: [], custom: [] };
  for (const p of providerCatalog) groups[p.region === "cn" ? "cn" : p.region === "custom" ? "custom" : "global"].push(p);
  const opts = (list) => list.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}（${esc(p.id)}）</option>`).join("");
  sel.innerHTML =
    '<option value="">— 请选择 Provider —</option>' +
    `<optgroup label="国内 Provider">${opts(groups.cn)}</optgroup>` +
    `<optgroup label="国外 / 国际 Provider">${opts(groups.global)}</optgroup>` +
    (groups.custom.length ? `<optgroup label="自定义 Provider">${opts(groups.custom)}</optgroup>` : "") +
    '<option value="__custom__">自定义 Provider（手动输入 ID）</option>';
}

// 选 Provider → 自动填地址/API/名称，并把该 Provider 的模型 ID + 名称填进下拉
function onProviderSelect() {
  const id = $("#mf-providerSelect").value;
  const customInput = $("#mf-providerId");
  const modelSel = $("#mf-modelSelect");
  remoteModels = [];
  const fh = $("#modelFetchHint");
  if (fh) { fh.className = "model-fetch-hint"; fh.textContent = ""; }
  if (id === "__custom__") {
    customInput.classList.remove("hidden");
    customInput.value = "";
    modelSel.innerHTML = '<option value="">— 自定义：请手动输入模型 ID —</option>';
    $("#modelSelectHint").textContent = "自定义 Provider：点下方链接手动输入模型 ID";
    $("#mf-baseUrl").value = "";
    $("#mf-api").value = "openai-completions";
    $("#mf-name").value = "";
    setModelManual(true);
    checkBuiltinHint();
    return;
  }
  if (!id) {
    customInput.classList.add("hidden");
    customInput.value = "";
    modelSel.innerHTML = '<option value="">— 先选择 Provider —</option>';
    $("#modelSelectHint").textContent = "先选上面的 Provider，再从列表挑选";
    checkBuiltinHint();
    return;
  }
  const p = getProviderById(id);
  if (!p) return;
  customInput.classList.add("hidden");
  customInput.value = p.id; // 值载体：现有 submit 逻辑不用改
  $("#mf-baseUrl").value = p.baseUrl;
  if (p.apis.length) $("#mf-api").value = p.apis[0];
  if (!$("#mf-name").value.trim()) $("#mf-name").value = p.label;
  modelSel.innerHTML =
    `<option value="">— 从 ${esc(p.label)} 的 ${p.models.length} 个模型中选择 —</option>` +
    p.models.map((m) => `<option value="${esc(m.id)}">${esc(m.name)} — ${esc(m.id)}</option>`).join("");
  $("#modelSelectHint").textContent = `共 ${p.models.length} 个模型可选，选中后自动填入参数`;
  setModelManual(false);
  checkBuiltinHint();
}

// 从厂商在线拉取模型列表：用弹窗里的 Base URL / Key / API 类型，服务端代理调用 /models
let remoteModels = [];
async function fetchRemoteModels() {
  const baseUrl = ($("#mf-baseUrl")?.value || "").trim();
  const apiKey = ($("#mf-apiKey")?.value || "").trim();
  const apiType = ($("#mf-api")?.value || "").trim();
  const hint = $("#modelFetchHint");
  const btn = $("#fetchRemoteBtn");
  const provider = ($("#mf-providerId") && !$("#mf-providerId").classList.contains("hidden")
    ? $("#mf-providerId").value : $("#mf-providerSelect")?.value || "").trim();
  if (!baseUrl) { toast("请先填写 Base URL", "err"); return; }
  if (btn) { btn.classList.add("busy"); btn.disabled = true; }
  if (hint) { hint.className = "model-fetch-hint loading"; hint.textContent = "正在从厂商拉取模型列表…"; }
  try {
    const r = await api("/api/models/fetch-remote", {
      method: "POST",
      body: JSON.stringify({ baseUrl, apiKey, api: apiType, provider }),
    });
    remoteModels = r.models || [];
    const sel = $("#mf-modelSelect");
    // 手动模式下先切回下拉，让拉到的列表可见
    if (modelManualMode) setModelManual(false);
    sel.innerHTML =
      `<option value="">— 从厂商拉取到 ${r.count} 个模型，请选择一个 —</option>` +
      remoteModels.map((m) => `<option value="${esc(m.id)}">${esc(m.name)} — ${esc(m.id)}</option>`).join("");
    $("#modelSelectHint").textContent = `在线拉取 ${r.count} 个模型（${r.latencyMs}ms）`;
    if (hint) {
      hint.className = "model-fetch-hint ok";
      hint.textContent = `✓ 已拉取 ${r.count} 个模型 · ${esc(r.source)}`;
    }
  } catch (e) {
    remoteModels = [];
    const msg = String(e.message || "未知错误").replace(/^拉取失败[：:]\s*/, "");
    if (hint) { hint.className = "model-fetch-hint err"; hint.textContent = `拉取失败：${msg}`; }
    toast(`拉取失败：${msg}`, "err");
  } finally {
    if (btn) { btn.classList.remove("busy"); btn.disabled = false; }
  }
}

// 选模型 → 自动填模型 ID/显示名/上下文/输出/输入类型/reasoning
function onModelSelect() {
  const id = $("#mf-modelSelect").value;
  if (!id) return;
  const p = getProviderById($("#mf-providerSelect").value);
  const m = remoteModels.find((x) => x.id === id) || p?.models.find((x) => x.id === id);
  if (!m) return;
  $("#mf-modelId").value = m.id; // 值载体
  $("#mf-modelName").value = m.name;
  if (m.contextWindow) $("#mf-contextWindow").value = m.contextWindow;
  if (m.maxTokens) $("#mf-maxTokens").value = m.maxTokens;
  if (m.api) $("#mf-api").value = m.api;
  $("#mf-input").value = String(m.input).includes("image") ? "text,image" : "text";
  $("#mf-reasoning").checked = !!m.reasoning;
}

function setModelManual(on) {
  modelManualMode = on;
  $("#mf-modelSelect").classList.toggle("hidden", on);
  $("#mf-modelId").classList.toggle("hidden", !on);
  const btn = $("#manualModelBtn");
  if (btn) btn.textContent = on ? "↩ 改回下拉选择" : "手动输入模型 ID";
  if (on) $("#mf-modelId").focus();
}

function toggleModelManual() { setModelManual(!modelManualMode); }

async function openAddModel(providerId = "", baseUrl = "", apiType = "") {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  await ensureBuiltinProviders();
  await ensureProviderCatalog();
  populateProviderSelect();
  $("#modelModal").classList.remove("hidden");
  // 重置表单，避免上次残留
  $("#mf-name").value = "";
  $("#mf-modelName").value = "";
  $("#mf-contextWindow").value = "";
  $("#mf-maxTokens").value = "";
  $("#mf-apiKey").value = "";
  $("#mf-modelId").value = "";
  $("#mf-reasoning").checked = false;
  $("#mf-authHeader").checked = false;
  $("#mf-baseUrl").value = baseUrl;
  if (providerId && getProviderById(providerId)) {
    $("#mf-providerSelect").value = providerId;
    onProviderSelect();
  } else if (providerId) {
    $("#mf-providerSelect").value = "__custom__";
    onProviderSelect();
    $("#mf-providerId").value = providerId;
  } else {
    $("#mf-providerSelect").value = "";
    onProviderSelect();
  }
  if (apiType) $("#mf-api").value = apiType;
}

function closeAddModel() { $("#modelModal").classList.add("hidden"); }

function addModelTo(providerId, baseUrl, apiType) { openAddModel(providerId, baseUrl, apiType); }

function checkBuiltinHint() {
  const id = $("#mf-providerId").value.trim();
  const hint = $("#builtinHint");
  if (builtinProviders.includes(id)) {
    const p = getProviderById(id);
    const label = p ? p.label : id;
    hint.textContent = `「${label}」是 Pi 内置 Provider——只会覆盖 Base URL / Key，新模型通过 modelOverrides 加入，不会替换内置模型列表。`;
    hint.classList.add("show");
  } else {
    hint.classList.remove("show");
  }
}

$("#mf-providerId")?.addEventListener("input", checkBuiltinHint);

async function submitAddModel() {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  const inputVal = $("#mf-input").value;
  const payload = {
    unlocked: true,
    providerId: $("#mf-providerId").value.trim(),
    name: $("#mf-name").value.trim(),
    baseUrl: $("#mf-baseUrl").value.trim(),
    api: $("#mf-api").value,
    apiKey: $("#mf-apiKey").value,
    modelId: $("#mf-modelId").value.trim(),
    modelName: $("#mf-modelName").value.trim(),
    contextWindow: $("#mf-contextWindow").value.trim(),
    maxTokens: $("#mf-maxTokens").value.trim(),
    reasoning: $("#mf-reasoning").checked,
    authHeader: $("#mf-authHeader").checked,
    input: inputVal ? inputVal.split(",").map((s) => s.trim()).filter(Boolean) : ["text"],
  };
  if (!payload.providerId || !payload.modelId || (!payload.baseUrl && !builtinProviders.includes(payload.providerId))) {
    toast("Provider ID、模型 ID 为必填；自定义 Provider 还需 Base URL", "err"); return;
  }
  try {
    const r = await api("/api/models/add", { method: "POST", body: JSON.stringify(payload) });
    closeAddModel();
    await ensureProviderCatalog(true); // 新增后立即刷新，新建员工时可立刻选到
    toast(r.isBuiltin ? "已保存（新建员工时可直接选择）" : "模型已保存，新建员工时可直接选择", "ok");
    loadModels();
  } catch (e) { toast(e.message, "err"); }
}

async function removeModel(providerId, modelId) {
  if (!(await appConfirm({
    title: "移除模型", subtitle: "仅从配置中移除，不影响服务",
    message: `从 ${providerId} 移除模型 ${modelId}？`,
    detail: "模型配置会先自动备份；已建立的会话不受影响。",
    okText: "确认移除", icon: "cpu",
  }))) return;
  try {
    await api("/api/models/remove", { method: "POST", body: JSON.stringify({ unlocked: true, providerId, modelId }) });
    await ensureProviderCatalog(true);
    toast("已删除模型（原文件已备份）", "ok");
    loadModels();
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 数字员工：组织概览 ----------
const shortText = (s, n) => {
  const str = String(s ?? "");
  return str.length > n ? str.slice(0, n - 1) + "…" : str;
};
const roleLabel = (id) => orgData?.roles?.find((r) => r.id === id)?.label || id || "自定义";
const deptLabel = (id) => orgData?.departments?.find((d) => d.id === id)?.name || (id ? id : "未分配");
const empLabel = (id) => {
  const e = orgData?.employees?.find((x) => x.id === id);
  return e ? e.name : (id || "—");
};
const statusLabel = (s) => ({ active: "在线", idle: "已停用", archived: "已归档" }[s] || s || "—");

async function loadOrgOverview() {
  try {
    orgData = await api("/api/org/overview");
    renderOrgStats(orgData.stats);
    renderOrgChart(orgData);
    renderMiniLists(orgData);
    await fillOrgSelects(orgData);
    await loadSkillBundles();
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 技能包 ----------
let skillBundlesCache = [];
async function loadSkillBundles() {
  try {
    skillBundlesCache = await api("/api/org/skill-bundles");
  } catch (e) { skillBundlesCache = []; }
  clearInheritOptionsCache();
  const box = $("#skillBundleList");
  if (!box) return;
  if (!skillBundlesCache.length) {
    box.innerHTML = `<div class="board-empty">还没有技能包。点右上角「新建技能包」把常用技能打成一组，之后分配时选 @包名 即可整包套用。</div>`;
    return;
  }
  box.innerHTML = skillBundlesCache.map((b) => {
    const skills = b.skills || [];
    return `<div class="bundle-card">
      <div class="bundle-card-head">
        <span class="bundle-icon">${icon("layers")}</span>
        <div class="bundle-card-title"><b>${esc(b.name)}</b><code>@${esc(b.name)}</code></div>
        <div class="row-actions">
          <button class="icon-btn" title="编辑" onclick="openBundleModal('${esc(b.id)}')">${icon("edit")}</button>
          <button class="icon-btn" title="删除" onclick="deleteBundle('${esc(b.id)}','${esc(b.name)}')">${icon("trash")}</button>
        </div>
      </div>
      ${b.description ? `<p class="bundle-desc">${esc(b.description)}</p>` : ""}
      <div class="bundle-chips">${skills.length
        ? skills.map((s) => `<span class="bundle-skill-chip">${esc(s)}</span>`).join("")
        : `<span class="bundle-empty">空包，点编辑添加技能</span>`}</div>
      <div class="bundle-foot"><span class="badge">${skills.length} 项技能</span></div>
    </div>`;
  }).join("");
}
function openBundleModal(id = "") {
  const b = skillBundlesCache.find((x) => x.id === id) || {};
  $("#bundleModalTitle").textContent = id ? "编辑技能包" : "新建技能包";
  $("#bundleName").value = b.name || "";
  $("#bundleName").disabled = !!id;
  $("#bundleDesc").value = b.description || "";
  $("#bundleModal").dataset.editId = id;
  $("#bundleModal").classList.remove("hidden");
  renderChipPicker("#bundleSkills", b.skills || [], "skills");
}
function closeBundleModal() { $("#bundleModal").classList.add("hidden"); }
async function submitBundleModal() {
  const name = $("#bundleName").value.trim();
  if (!name) { toast("请输入包名称", "err"); return; }
  const editId = $("#bundleModal").dataset.editId || "";
  const other = skillBundlesCache.find((x) => x.name === name && x.id !== editId);
  if (other) { toast("该包名称已存在", "err"); return; }
  const bundle = {
    id: editId || `bundle_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name,
    description: $("#bundleDesc").value.trim(),
    skills: pickedChips("#bundleSkills"),
  };
  const next = editId ? skillBundlesCache.map((x) => x.id === editId ? bundle : x) : [...skillBundlesCache, bundle];
  try {
    await api("/api/org/skill-bundles", { method: "POST", body: JSON.stringify({ unlocked: true, bundles: next }) });
    closeBundleModal();
    clearInheritOptionsCache();
    toast(`技能包「${name}」已保存，重启管理端后生效`, "ok");
    await loadSkillBundles();
  } catch (e) { toast(e.message, "err"); }
}
async function deleteBundle(id, name) {
  if (!(await appConfirm({
    title: "删除技能包", subtitle: `将从 ${name} 的全部引用处消失`,
    message: `确定删除技能包「${name}」吗？`,
    detail: "删除后，部门/团队/员工配置里的 @包名 会被忽略，但技能本身不会删除。",
    tone: "warn", okText: "删除",
  }))) return;
  const next = skillBundlesCache.filter((x) => x.id !== id);
  try {
    await api("/api/org/skill-bundles", { method: "POST", body: JSON.stringify({ unlocked: true, bundles: next }) });
    clearInheritOptionsCache();
    toast(`技能包「${name}」已删除，重启管理端后生效`, "ok");
    await loadSkillBundles();
  } catch (e) { toast(e.message, "err"); }
}

function renderOrgStats(stats) {
  const cards = [
    { label: "员工总数", value: stats.total, sub: `${stats.active} 人在线`, icon: "users", color: "var(--accent)", soft: "var(--accent-soft)" },
    { label: "在线员工", value: stats.active, sub: `${stats.idle} 人停用`, icon: "circle-check", color: "var(--green)", soft: "var(--green-soft)" },
    { label: "部门", value: stats.departments, sub: "组织架构分组", icon: "building", color: "var(--purple)", soft: "var(--purple-soft)" },
    { label: "岗位模板", value: stats.roles, sub: "含内置与自定义", icon: "briefcase", color: "var(--cyan)", soft: "var(--cyan-soft)" },
  ];
  // 有待确认记忆时才出现的提醒卡：点开员工工作台的记忆页即可处理
  if (stats.pendingMemory > 0) cards.push({ label: "待确认记忆", value: stats.pendingMemory, sub: "员工工作台 → 记忆", icon: "sparkle", color: "var(--red)", soft: "var(--amber-soft)" });
  $("#orgStatGrid").innerHTML = cards.map((s) => `
    <div class="stat-card">
      <div class="stat-top"><span class="stat-label">${s.label}</span><span class="stat-icon" style="background:${s.soft};color:${s.color}">${icon(s.icon)}</span></div>
      <div class="stat-value">${s.value}</div>
      <div class="stat-sub">${icon("arrow-right")}${s.sub}</div>
    </div>`).join("");
}

function renderOrgChart(data) {
  const active = data.employees.filter((e) => e.status !== "archived");
  const leads = active.filter((e) => e.role === "lead");
  const members = active.filter((e) => e.role !== "lead");
  const assigned = new Set(data.departments.map((d) => d.id));
  const groups = data.departments.map((d) => ({
    ...d,
    members: members.filter((m) => m.department === d.id),
  }));
  const unassigned = members.filter((m) => !m.department || !assigned.has(m.department));
  if (unassigned.length) groups.push({ id: "__unassigned", name: "未分配", description: "尚未指定部门", members: unassigned });

  $("#orgChartBadge").textContent = `${active.length} 人 · ${groups.length} 组`;

  const width = Math.max(900, groups.length * 220 + 120);
  const maxMembers = Math.max(1, ...groups.map((g) => g.members.length));
  const H = 190 + 62 + maxMembers * 30 + 24;
  const cx = width / 2;
  const bus1 = 86, bus2 = 160, leadY = 104, deptY = 190;
  const leadCenters = leads.length
    ? leads.map((_, i) => (leads.length === 1 ? cx : 110 + i * ((width - 220) / (leads.length - 1))))
    : [cx];
  const depCenters = groups.map((_, i) => (width / groups.length) * (i + 0.5));

  let svg = `<svg class="org-chart" width="${width}" height="${H}" viewBox="0 0 ${width} ${H}" xmlns="http://www.w3.org/2000/svg">`;
  svg += `<rect class="org-root" x="${cx - 90}" y="20" width="180" height="48" rx="10"/>`;
  svg += `<text class="org-title" x="${cx}" y="44" text-anchor="middle" dominant-baseline="central">你 · 老板 / 管理员</text>`;
  svg += `<line class="org-link" x1="${cx}" y1="68" x2="${cx}" y2="${bus1}"/>`;
  svg += `<line class="org-link" x1="${leadCenters[0]}" y1="${bus1}" x2="${leadCenters[leadCenters.length - 1]}" y2="${bus1}"/>`;
  leadCenters.forEach((x) => { svg += `<line class="org-link" x1="${x}" y1="${bus1}" x2="${x}" y2="${leadY}"/>`; });

  if (leads.length) {
    leads.forEach((e, i) => {
      const x = leadCenters[i] - 75;
      svg += `<g class="org-node" data-emp="${esc(e.id)}">
        <rect class="org-box" x="${x}" y="${leadY}" width="150" height="52" rx="9"/>
        <circle class="org-status-${esc(e.status)}" cx="${x + 14}" cy="${leadY + 19}" r="4"/>
        <text class="org-title" x="${x + 25}" y="${leadY + 19}" dominant-baseline="central">${esc(shortText(e.name, 9))}</text>
        <text class="org-sub" x="${x + 14}" y="${leadY + 37}" dominant-baseline="central">主管 · ${esc(shortText(roleLabel(e.role), 10))}</text>
      </g>`;
    });
  } else {
    svg += `<rect class="org-box" x="${cx - 75}" y="${leadY}" width="150" height="52" rx="9"/>`;
    svg += `<text class="org-sub" x="${cx}" y="${leadY + 26}" text-anchor="middle" dominant-baseline="central">尚未任命主管</text>`;
  }

  svg += `<line class="org-link dash" x1="${cx}" y1="${bus1}" x2="${cx}" y2="${bus2}"/>`;
  svg += `<line class="org-link" x1="${depCenters[0]}" y1="${bus2}" x2="${depCenters[depCenters.length - 1]}" y2="${bus2}"/>`;

  groups.forEach((g, i) => {
    const center = depCenters[i];
    const gw = Math.max(176, width / groups.length - 24);
    const gx = center - gw / 2;
    const gh = 52 + g.members.length * 30 + 10;
    svg += `<line class="org-link" x1="${center}" y1="${bus2}" x2="${center}" y2="${deptY}"/>`;
    svg += `<rect class="org-dept-box" x="${gx}" y="${deptY}" width="${gw}" height="${gh}" rx="10"/>`;
    svg += `<text class="org-dept-title" x="${gx + 14}" y="${deptY + 20}" dominant-baseline="central">${esc(shortText(g.name, 12))}</text>`;
    svg += `<text class="org-count" x="${gx + gw - 14}" y="${deptY + 20}" text-anchor="end" dominant-baseline="central">${g.members.length} 人</text>`;
    if (!g.members.length) {
      svg += `<text class="org-sub" x="${gx + 14}" y="${deptY + 52}" dominant-baseline="central">暂无员工</text>`;
    } else {
      g.members.forEach((e, j) => {
        const mx = gx + 12, mw = gw - 24, my = deptY + 38 + j * 30;
        svg += `<g class="org-node" data-emp="${esc(e.id)}">
          <rect class="org-member-box" x="${mx}" y="${my}" width="${mw}" height="26" rx="6"/>
          <circle class="org-status-${esc(e.status)}" cx="${mx + 12}" cy="${my + 13}" r="4"/>
          <text class="org-sub" x="${mx + 22}" y="${my + 13}" dominant-baseline="central">${esc(shortText(e.name, 8))}</text>
          <text class="org-sub" x="${mx + mw - 10}" y="${my + 13}" text-anchor="end" dominant-baseline="central">${esc(shortText(roleLabel(e.role), 8))}</text>
        </g>`;
      });
    }
  });
  svg += `</svg>`;
  $("#orgChart").innerHTML = svg;
  $$("#orgChart [data-emp]").forEach((g) => g.addEventListener("click", () => openEmpDetail(g.dataset.emp)));
}

function renderMiniLists(data) {
  const deptCounts = new Map();
  data.employees.forEach((e) => {
    if (e.status === "archived") return;
    deptCounts.set(e.department || "", (deptCounts.get(e.department || "") || 0) + 1);
  });
  $("#departmentCount").textContent = `${data.departments.length} 个`;
  $("#departmentList").innerHTML = data.departments.length ? data.departments.map((d) => `
    <div class="mini-item">
      <div class="mini-main"><strong>${esc(d.name)}</strong><small>${esc(d.description || d.id)}</small></div>
      <span class="count">${deptCounts.get(d.id) || 0} 人</span>
      <div class="mini-actions">
        <button class="icon-btn" title="编辑部门" onclick='openDepartmentModal(${JSON.stringify(d.id)})'>${icon("eye")}</button>
        <button class="icon-btn danger" title="删除部门" onclick='deleteDepartment(${JSON.stringify(d.id)})'>${icon("trash")}</button>
      </div>
    </div>`).join("") : `<div class="empty-state" style="padding:28px"><h3>还没有部门</h3><p>点右上角「新增部门」创建第一个分组。</p></div>`;

  const roleCounts = new Map();
  data.employees.forEach((e) => {
    if (e.status === "archived") return;
    roleCounts.set(e.role || "custom", (roleCounts.get(e.role || "custom") || 0) + 1);
  });
  $("#roleCount").textContent = `${data.roles.length} 个`;
  $("#roleList").innerHTML = data.roles.map((r) => `
    <div class="mini-item">
      <div class="mini-main"><strong>${esc(r.label)}</strong><small>${esc(deptLabel(r.department))} · ${esc(r.id)}</small></div>
      <span class="count">${roleCounts.get(r.id) || 0} 人</span>
    </div>`).join("");
}

async function fillOrgSelects(data) {
  await ensureConfiguredModels();
  const roleSel = $("#em-role");
  if (roleSel) {
    const cur = roleSel.value;
    roleSel.innerHTML = '<option value="custom">自定义岗位</option>' +
      data.roles.map((r) => `<option value="${esc(r.id)}">${esc(r.label)}（${esc(r.id)}）</option>`).join("");
    if (cur) roleSel.value = cur;
  }
  const depSel = $("#em-department");
  if (depSel) {
    const cur = depSel.value;
    depSel.innerHTML = '<option value="">未分配</option>' +
      data.departments.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join("");
    if (cur) depSel.value = cur;
  }
  const reportSel = $("#em-reportsTo");
  if (reportSel) {
    reportSel.innerHTML = '<option value="">无</option>' +
      data.employees.filter((e) => e.status !== "archived" && e.id !== editingEmployeeId)
        .map((e) => `<option value="${esc(e.id)}">${esc(e.name)}（${esc(e.id)}）</option>`).join("");
  }
  const provSel = $("#em-provider");
  if (provSel) {
    const cur = provSel.value;
    const groups = { cn: [], global: [], custom: [] };
    (configuredModels.providers || []).forEach((p) => groups[p.region === "cn" ? "cn" : p.region === "custom" ? "custom" : "global"].push(p));
    const opts = (list) => list.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}（${esc(p.id)}）</option>`).join("");
    provSel.innerHTML = '<option value="">不指定（跟随系统默认）</option>' +
      (groups.cn.length ? `<optgroup label="国内 Provider">${opts(groups.cn)}</optgroup>` : "") +
      (groups.global.length ? `<optgroup label="国外 / 国际 Provider">${opts(groups.global)}</optgroup>` : "") +
      (groups.custom.length ? `<optgroup label="自定义 Provider">${opts(groups.custom)}</optgroup>` : "");
    if (cur) provSel.value = cur;
  }
}

// ---------- 数字员工：员工管理 ----------
async function loadEmployees() {
  try {
    orgData = await api("/api/org/overview");
    employeesCache = orgData.employees;
    renderEmployeeFilters();
    renderEmployees();
    await fillOrgSelects(orgData);
  } catch (e) { toast(e.message, "err"); }
}

function renderEmployeeFilters() {
  const filters = [
    ["all", "全部"], ["active", "在线"], ["idle", "已停用"], ["archived", "已归档"],
    ...orgData.departments.map((d) => [`dept:${d.id}`, d.name]),
  ];
  $("#employeeFilters").innerHTML = filters.map(([v, label]) =>
    `<button class="filter-chip ${v === currentEmployeeFilter ? "active" : ""}" data-efilter="${esc(v)}">${esc(label)}</button>`).join("");
  $$("#employeeFilters .filter-chip").forEach((b) => b.addEventListener("click", () => {
    currentEmployeeFilter = b.dataset.efilter;
    $$("#employeeFilters .filter-chip").forEach((x) => x.classList.toggle("active", x === b));
    renderEmployees();
  }));
}

async function resetEmployeeUsage(employeeId) {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  const all = employeeId === "__all__";
  const emp = all ? null : (employeesCache.find((e) => e.id === employeeId) || empById(employeeId));
  const ok = await appConfirm({
    title: all ? "重置全部员工用量" : "重置员工累计用量",
    subtitle: "只清零统计，不删除原始数据",
    message: all ? "确定把所有员工的累计 Token 和金额清零吗？" : `确定把「${emp?.name || employeeId}」的累计 Token 和金额清零吗？`,
    detail: "只重置统计账本，不删除会话、群聊或任务记录；之后的消耗会继续累计。",
    tone: "warn", icon: "refresh", okText: "确认重置",
  });
  if (!ok) return;
  try {
    await api("/api/org/employee-usage/reset", {
      method: "POST", body: JSON.stringify({ unlocked: true, employeeId }),
    });
    toast(all ? "已重置全部员工用量" : "已重置该员工累计用量", "ok");
    await loadEmployees();
    if (currentEdEmployee && (all || currentEdEmployee.id === employeeId)) {
      await loadCompany();
      currentEdEmployee = empById(currentEdEmployee.id) || currentEdEmployee;
      renderEdOverview();
    }
  } catch (e) { toast(e.message, "err"); }
}

function renderEmployees() {
  const q = ($("#employeeSearch")?.value || "").toLowerCase().trim();
  const list = employeesCache.filter((e) => {
    const f = currentEmployeeFilter;
    const byFilter = f === "all" || e.status === f || (f.startsWith("dept:") && e.department === f.slice(5));
    const text = `${e.name} ${e.id} ${roleLabel(e.role)} ${deptLabel(e.department)} ${(e.skills || []).join(" ")}`.toLowerCase();
    return byFilter && (!q || text.includes(q));
  });
  $("#employeeCount").textContent = `${list.length} 人`;
  const tbody = $("#employeeTable tbody");
  if (!list.length) {
    tbody.innerHTML = emptyState("users", employeesCache.length ? "没有匹配的员工" : "还没有数字员工",
      employeesCache.length ? `没有找到与「${esc(q)}」匹配的员工，换个关键词或筛选条件试试。`
        : "点右上角「新增员工」，按岗位创建第一位数字员工。",
      employeesCache.length ? "" : `<button class="btn primary" onclick="openEmployeeModal()">${icon("plus")}新增员工</button>`);
    return;
  }
  tbody.innerHTML = list.map((e) => {
    const skills = (e.skills || []).length
      ? e.skills.map((s) => `<span class="tag type" style="margin:1px 3px 1px 0">${esc(s)}</span>`).join("")
      : "—";
    const model = e.model?.id
      ? `${esc(e.model.provider || "自定义")}/${esc(e.model.id)}`
      : "跟随默认";
    const usage = e.usage || {};
    const usageTokens = Number(usage.totalTokens) || 0;
    const usageCny = Number(usage.totalCostCny) || 0;
    const todayTokens = Number(usage.todayTokens) || 0;
    const todayCny = Number(usage.todayCostCny) || 0;
    const usageTip = `${fmtTokensFull(usageTokens)} tokens · ${usage.resetAt ? `上次重置 ${fmtSessionTime(usage.resetAt)}` : "含会话、群聊 @ 唤醒与群 SOP 任务消耗"}`;
    const todayTip = `${fmtTokensFull(todayTokens)} tokens · 今日真实用量（按消息时间归入自然日）`;
    const actions = `
      <button class="btn btn-sm" title="员工工作台（记忆/技能/权限/任务/对话）" onclick='openEmpDetail(${JSON.stringify(e.id)})'>${icon("sparkle")}</button>
      ${e.status === "archived" ? "" : `<button class="btn btn-sm" title="对话" onclick='openEmployeeChat(${JSON.stringify(e.id)})'>${icon("terminal")}</button>`}
      <button class="btn btn-sm" title="编辑" onclick='openEmployeeModal(${JSON.stringify(e.id)})'>${icon("eye")}</button>
      <button class="btn btn-sm" title="克隆" onclick='cloneEmployee(${JSON.stringify(e.id)})'>${icon("copy")}</button>
      <button class="btn btn-sm" title="${e.status === "archived" ? "恢复" : "启停"}" onclick='toggleEmployee(${JSON.stringify(e.id)})'>${icon("power")}</button>
      <button class="btn btn-sm" title="重置该员工累计 token / 金额" onclick='resetEmployeeUsage(${JSON.stringify(e.id)})'>${icon("refresh")}</button>
      ${e.status === "archived" ? "" : `<button class="btn btn-sm danger" title="归档" onclick='archiveEmployee(${JSON.stringify(e.id)})'>${icon("trash")}</button>`}`;
    return `<tr>
      <td><b>${esc(e.name)}</b><br><span class="mono" style="font-size:10px;color:var(--text-3)">${esc(e.id)}</span></td>
      <td>${esc(roleLabel(e.role))}</td>
      <td>${esc(deptLabel(e.department))}</td>
      <td>${esc(empLabel(e.reportsTo))}</td>
      <td class="mono" style="font-size:11px">${model}</td>
      <td>${skills}</td>
      <td class="mono" style="font-size:11px" title="${esc(todayTip)}">${todayTokens ? fmtTokens(todayTokens) + " tok" : "—"}</td>
      <td class="mono" style="font-size:11px;color:var(--green)" title="${esc(todayTip)}">${todayCny ? fmtCost(todayCny) : "—"}</td>
      <td class="mono" style="font-size:11px" title="${esc(usageTip)}">${fmtTokens(usageTokens)}${usageTokens ? " tok" : ""}</td>
      <td class="mono" style="font-size:11px;color:var(--green)" title="${esc(usageTip)}">${fmtCost(usageCny)}</td>
      <td><span class="tag status-${esc(e.status)}"><span class="status-dot status-${esc(e.status)}"></span>${esc(statusLabel(e.status))}</span></td>
      <td><div class="row-actions">${actions}</div></td>
    </tr>`;
  }).join("");
}

// ---------- 员工对话 ----------
let chattingEmployee = null;
let lastEmployeeChat = null;

function openEmployeeChat(id) {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  const e = (orgData?.employees || employeesCache).find((x) => x.id === id);
  if (!e) { toast("员工不存在", "err"); return; }
  chattingEmployee = e;
  lastEmployeeChat = null;
  $("#ec-title").textContent = `与 ${e.name} 对话`;
  const model = e.model?.id ? `${e.model.provider || "自定义"}/${e.model.id}` : "Pi 默认模型";
  $("#ec-profile").innerHTML = `
    <div><b>${esc(e.name)}</b> · ${esc(roleLabel(e.role))} · ${esc(deptLabel(e.department))}</div>
    <div style="margin-top:4px;color:var(--text-3)">模型：${esc(model)}</div>
    <div style="margin-top:4px;color:var(--text-3)">工作区：${esc(e.workspace || `org/workspaces/${e.id}`)}</div>`;
  $("#ec-first").value = "";
  $("#ec-notice").style.display = "none";
  $("#ec-notice").innerHTML = "";
  $("#ec-submit").classList.remove("hidden");
  $("#employeeChatModal").classList.remove("hidden");
  $("#ec-first").focus();
}

function closeEmployeeChat() { $("#employeeChatModal").classList.add("hidden"); }

async function copyEmployeeChatCommand() {
  if (!lastEmployeeChat) return;
  try {
    await navigator.clipboard.writeText(lastEmployeeChat.command);
    toast("启动命令已复制", "ok");
  } catch (e) {
    toast("复制失败，请手动选中命令", "err");
  }
}

async function submitEmployeeChat() {
  if (!chattingEmployee) return;
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  try {
    const r = await api(`/api/org/employees/${encodeURIComponent(chattingEmployee.id)}/chat`, {
      method: "POST",
      body: JSON.stringify({ unlocked: true, firstMessage: $("#ec-first").value }),
    });
    lastEmployeeChat = r;
    $("#ec-submit").classList.add("hidden");
    const notice = $("#ec-notice");
    notice.style.display = "block";
    notice.innerHTML = `
      <div class="created-session">
        <div class="created-session-title"><svg class="icon"><use href="#i-terminal"/></svg> 对话已创建</div>
        <div class="created-session-cmd"><code>${esc(r.command)}</code><button class="btn btn-sm" onclick="copyEmployeeChatCommand()"><svg class="icon"><use href="#i-copy"/></svg>复制</button></div>
        <p class="created-session-hint">到终端粘贴执行即可与「${esc(chattingEmployee.name)}」对话。命令已带上该员工的系统提示词和模型；首次进入目录若提示信任项目，请选择信任。</p>
      </div>`;
    await loadSessions();
    toast("员工对话会话已创建", "ok");
  } catch (e) { toast(e.message, "err"); }
}

async function openEmployeeModal(id = "") {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  await ensureConfiguredModels();
  if (!orgData) orgData = await api("/api/org/overview");
  editingEmployeeId = id;
  await fillOrgSelects(orgData);
  const e = id ? orgData.employees.find((x) => x.id === id) : null;
  if (id && !e) { toast("员工不存在", "err"); return; }
  $("#employeeModalTitle").textContent = e ? `编辑员工 · ${e.name}` : "新增员工";
  fillEmployeeForm(e || {
    id: `emp-${Date.now().toString(36)}`,
    name: "",
    role: "developer",
    department: "engineering",
    reportsTo: "",
    status: "idle",
    model: { provider: "", id: "" },
    skills: [],
    permissions: { filesystem: "read-only", commands: "deny", network: "deny", budget: {} },
    systemPrompt: "",
    note: "",
  });
  $("#employeeModal").classList.remove("hidden");
}

function fillEmployeeForm(e, isClone = false) {
  const role = orgData?.roles?.find((r) => r.id === e.role);
  $("#em-id").value = isClone ? `${e.id}-copy` : e.id;
  $("#em-id").disabled = !isClone && !!e.id;
  $("#em-name").value = isClone ? `${e.name} 副本` : (e.name || "");
  $("#em-role").value = e.role || "custom";
  $("#em-department").value = e.department || "";
  $("#em-reportsTo").value = isClone ? (e.reportsTo || "") : (e.reportsTo || "");
  const p = e.model?.provider || "";
  // 半配置（有模型 ID 没 Provider）视为未指定：不显示孤立 ID，统一回落系统默认
  const mid = p ? (e.model?.id || "") : "";
  $("#em-provider").value = p;
  onOrgProviderChange();
  ensureLegacyModelOption(p, mid);
  // 回填后按模型下拉的实际选中项定状态：选中具体模型→锁定；空值(手动填/旧配置)→可编辑
  if (p && mid && $("#em-modelSelect").value) syncEmModelId("locked", mid);
  else if (p) syncEmModelId("manual", mid);
  $("#em-skills").value = (e.skills || []).join(", ");
  $("#em-filesystem").value = e.permissions?.filesystem || role?.permissions?.filesystem || "read-only";
  $("#em-commands").value = e.permissions?.commands || role?.permissions?.commands || "deny";
  $("#em-network").value = e.permissions?.network || role?.permissions?.network || "deny";
  $("#em-maxTokens").value = e.permissions?.budget?.maxTokensPerTask || "";
  $("#em-maxCost").value = e.permissions?.budget?.maxCostPerDay || "";
  $("#em-prompt").value = e.systemPrompt || role?.systemPrompt || "";
  $("#em-note").value = e.note || "";
}

function closeEmployeeModal() { $("#employeeModal").classList.add("hidden"); }

/** 模型 ID 输入框的唯一状态源：locked 由上方下拉决定、只读；manual 才允许手填 */
function syncEmModelId(mode, value = "") {
  const inp = $("#em-modelId"), hint = $("#em-modelIdHint");
  if (!inp) return;
  if (mode === "locked") {
    inp.value = value || "";
    inp.readOnly = true;
    inp.classList.add("locked");
    inp.placeholder = "由上方模型选择自动填入";
    if (hint) hint.textContent = "已选具体模型，ID 自动锁定；选「手动填模型 ID」可编辑";
  } else if (mode === "manual") {
    inp.readOnly = false;
    inp.classList.remove("locked");
    inp.placeholder = "手动填写模型 ID";
    if (hint) hint.textContent = "手动填写模式，可直接输入模型 ID";
  } else { // none：Provider 不指定
    inp.value = "";
    inp.readOnly = true;
    inp.classList.add("locked");
    inp.placeholder = "跟随系统默认";
    if (hint) hint.textContent = "Provider 不指定，模型 ID 自动清空";
  }
}

function onOrgProviderChange() {
  const id = $("#em-provider").value;
  const sel = $("#em-modelSelect");
  if (!sel) return;
  if (!id) {
    // Provider 不指定：模型下拉只剩「不指定」一项，模型 ID 自动清空并锁定
    sel.innerHTML = '<option value="">不指定（跟随系统默认）</option>';
    syncEmModelId("none");
    return;
  }
  // 只列「模型与认证」里配置过的模型，和会话/团队下拉保持一致
  const p = getConfiguredProvider(id);
  const models = p?.models || [];
  sel.innerHTML = '<option value="">— 手动填模型 ID —</option>' +
    models.map((m) => `<option value="${esc(m.id)}">${esc(m.name || m.id)} — ${esc(m.id)}</option>`).join("") +
    (models.length ? "" : '<option value="">该 Provider 未在「模型与认证」中配置模型，请手动填 ID</option>');
  // 切换 Provider 默认回到「手动填」，清空上一 Provider 残留的孤立 ID
  syncEmModelId("manual", "");
}

function onOrgModelSelect() {
  const id = $("#em-modelSelect").value;
  // 选中具体模型 → ID 自动锁定为该模型；选「手动填模型 ID」(空值) → 解锁可编辑
  if (id) syncEmModelId("locked", id);
  else syncEmModelId("manual", $("#em-modelId").value || "");
}

/** 编辑老员工时，若其模型已不在「模型与认证」配置里，补一个兼容项，避免保存时静默清空 */
function ensureLegacyModelOption(provider, modelId) {
  if (!provider || !modelId) return;
  const provSel = $("#em-provider"), modelSel = $("#em-modelSelect");
  if (provSel && ![...provSel.options].some((o) => o.value === provider)) {
    provSel.insertAdjacentHTML("beforeend", `<option value="${esc(provider)}">${esc(provider)}（旧配置，未在模型与认证中）</option>`);
    provSel.value = provider;
    onOrgProviderChange();
  }
  if (modelSel && ![...modelSel.options].some((o) => o.value === modelId)) {
    modelSel.insertAdjacentHTML("beforeend", `<option value="${esc(modelId)}">${esc(modelId)}（旧配置）</option>`);
  }
  modelSel.value = modelId;
}

async function cloneEmployee(id) {
  await openEmployeeModal();
  const e = orgData.employees.find((x) => x.id === id);
  if (e) fillEmployeeForm(e, true);
}

async function submitEmployee() {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  let modelProvider = $("#em-provider").value;
  let modelId = $("#em-modelId").value.trim();
  // 选了 Provider 但模型框空着：沿用下拉选中的模型，不静默丢掉
  if (modelProvider && !modelId) modelId = $("#em-modelSelect").value || "";
  // 二者只缺一个时清空成明确的「不指定」，绝不留「有 ID 无 Provider」的半配置
  if (!!modelProvider !== !!modelId) { modelProvider = ""; modelId = ""; }
  const payload = {
    id: $("#em-id").value.trim(),
    name: $("#em-name").value.trim(),
    role: $("#em-role").value,
    department: $("#em-department").value,
    reportsTo: $("#em-reportsTo").value,
    modelProvider,
    modelId,
    skills: $("#em-skills").value.split(",").map((s) => s.trim()).filter(Boolean),
    permissions: {
      filesystem: $("#em-filesystem").value,
      commands: $("#em-commands").value,
      network: $("#em-network").value,
      budget: {
        maxTokensPerTask: $("#em-maxTokens").value,
        maxCostPerDay: $("#em-maxCost").value,
      },
    },
    systemPrompt: $("#em-prompt").value.trim(),
    note: $("#em-note").value.trim(),
  };
  if (!payload.id || !payload.name) { toast("姓名和员工 ID 为必填", "err"); return; }
  try {
    if (editingEmployeeId) {
      await api(`/api/org/employees/${encodeURIComponent(editingEmployeeId)}`, {
        method: "PUT", body: JSON.stringify({ unlocked: true, ...payload }),
      });
      toast("员工已更新（原文件已备份）", "ok");
    } else {
      await api("/api/org/employees", { method: "POST", body: JSON.stringify({ unlocked: true, ...payload }) });
      toast("员工已创建", "ok");
    }
    closeEmployeeModal();
    await Promise.all([loadOrgOverview(), loadEmployees()]);
  } catch (e) { toast(e.message, "err"); }
}

async function toggleEmployee(id) {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  try {
    const r = await api(`/api/org/employees/${encodeURIComponent(id)}/toggle`, {
      method: "POST", body: JSON.stringify({ unlocked: true }),
    });
    toast(r.note || "状态已更新", "ok");
    await Promise.all([loadOrgOverview(), loadEmployees()]);
  } catch (e) { toast(e.message, "err"); }
}

async function archiveEmployee(id) {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  const e = employeesCache.find((x) => x.id === id);
  if (!(await appConfirm({
    title: "归档员工", subtitle: "只改状态，不删除文件", tone: "warn", icon: "users",
    message: `归档员工「${e?.name || id}」？`,
    detail: "归档后不再参与派活；配置文件会保留并先备份，随时可恢复。",
    okText: "确认归档", safe: "配置文件保留，可随时恢复",
  }))) return;
  try {
    await api(`/api/org/employees/${encodeURIComponent(id)}/archive`, {
      method: "POST", body: JSON.stringify({ unlocked: true }),
    });
    toast("已归档（文件保留）", "ok");
    await Promise.all([loadOrgOverview(), loadEmployees()]);
  } catch (err) { toast(err.message, "err"); }
}

// ---------- 继承配置：技能/工作流 chip 选择器（部门与团队共用）----------
let inheritOptionsCache = null; // { skills: [...], workflows: [...] }
/** 加载可选技能与工作流名称（带缓存） */
async function loadInheritOptions() {
  if (inheritOptionsCache) return inheritOptionsCache;
  let skills = [];
  try {
    const resources = await api("/api/resources");
    skills = resources.filter((r) => r.type === "skill").map((r) => r.name || r.pattern || "").filter(Boolean);
  } catch {}
  // 技能包以 @包名 形式作为可选项，排在技能列表前面
  let bundles = [];
  try {
    const data = await api("/api/org/skill-bundles");
    bundles = (Array.isArray(data) ? data : []).map((b) => `@${b.name}`).filter(Boolean);
  } catch {}
  let workflows = [];
  try {
    const sops = await api("/api/org/sops");
    workflows = (Array.isArray(sops) ? sops : []).map((s) => s.name || s.id).filter(Boolean);
  } catch {}
  inheritOptionsCache = { skills: [...new Set([...bundles, ...skills])], workflows: [...new Set(workflows)] };
  return inheritOptionsCache;
}
/** 清除继承选择器缓存（技能包变更后调用） */
function clearInheritOptionsCache() { inheritOptionsCache = null; }
/** 渲染一个 chip 选择器：点击切换选中，选中项写入 hidden 态（存到容器 dataset） */
async function renderChipPicker(containerSel, selected, kind) {
  const box = $(containerSel);
  if (!box) return;
  const opts = await loadInheritOptions();
  // 已配置但不在资源库里的值也要显示（如手填的技能名），否则无法查看/取消
  const chosen = new Set((selected || []).map(String));
  const list = [...new Set([...(opts[kind] || []), ...chosen])];
  const empty = !list.length
    ? `<span class="chip-picker-empty">暂无可选项（可先在 Pi 安装技能或创建 SOP 模板）</span>` : "";
  box.innerHTML = empty + list.map((name) =>
    `<button type="button" class="pick-chip ${chosen.has(name) ? "on" : ""}" data-name="${esc(name)}" onclick="togglePickChip(this)">${icon(chosen.has(name) ? "check" : "plus")}${esc(name)}</button>`
  ).join("");
  box.dataset.selected = JSON.stringify([...chosen]);
}
function togglePickChip(btn) {
  const box = btn.parentElement;
  const chosen = new Set(JSON.parse(box.dataset.selected || "[]"));
  const name = btn.dataset.name;
  if (chosen.has(name)) { chosen.delete(name); btn.classList.remove("on"); btn.querySelector("use")?.setAttribute("href", "#i-plus"); }
  else { chosen.add(name); btn.classList.add("on"); btn.querySelector("use")?.setAttribute("href", "#i-check"); }
  box.dataset.selected = JSON.stringify([...chosen]);
}
function pickedChips(containerSel) {
  const box = $(containerSel);
  if (!box) return [];
  try { return JSON.parse(box.dataset.selected || "[]"); } catch { return []; }
}

// ---------- 数字员工：部门 ----------
async function openDepartmentModal(id = "") {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  if (!orgData) orgData = await api("/api/org/overview");
  editingDepartmentId = id;
  const d = id ? orgData.departments.find((x) => x.id === id) : null;
  $("#departmentModalTitle").textContent = d ? `编辑部门 · ${d.name}` : "新增部门";
  $("#dm-id").value = d?.id || "";
  $("#dm-id").disabled = !!d;
  $("#dm-name").value = d?.name || "";
  $("#dm-desc").value = d?.description || "";
  $("#departmentModal").classList.remove("hidden");
  await Promise.all([
    renderChipPicker("#dm-skills", d?.skills || [], "skills"),
    renderChipPicker("#dm-workflows", d?.workflows || [], "workflows"),
  ]);
}

function closeDepartmentModal() { $("#departmentModal").classList.add("hidden"); }

async function submitDepartment() {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  const id = $("#dm-id").value.trim();
  const name = $("#dm-name").value.trim();
  if (!/^[A-Za-z0-9_-]{2,40}$/.test(id) || !name) { toast("部门 ID 和名称都要填写，ID 只能用字母数字下划线短横线", "err"); return; }
  const departments = JSON.parse(JSON.stringify(orgData.departments));
  const idx = departments.findIndex((d) => d.id === id);
  const item = {
    id, name, description: $("#dm-desc").value.trim(),
    skills: pickedChips("#dm-skills"), workflows: pickedChips("#dm-workflows"),
  };
  if (editingDepartmentId) {
    if (idx < 0) { toast("部门不存在", "err"); return; }
    departments[idx] = item;
  } else {
    if (idx >= 0) { toast("部门 ID 已存在", "err"); return; }
    departments.push(item);
  }
  try {
    await api("/api/org/departments", { method: "POST", body: JSON.stringify({ unlocked: true, departments }) });
    closeDepartmentModal();
    toast("部门已保存（原文件已备份）", "ok");
    await Promise.all([loadOrgOverview(), loadEmployees()]);
  } catch (e) { toast(e.message, "err"); }
}

async function deleteDepartment(id) {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  if (!orgData) orgData = await api("/api/org/overview");
  const d = orgData.departments.find((x) => x.id === id);
  if (!d) { toast("部门不存在", "err"); return; }
  const members = (orgData.employees || []).filter((e) => e.department === id && e.status !== "archived");
  if (members.length) {
    toast(`「${d.name}」下还有 ${members.length} 名员工，请先把他们移到其他部门再删除`, "err");
    return;
  }
  if (!(await appConfirm({
    title: "删除部门", subtitle: "员工配置不受影响",
    message: `确定删除部门「${d.name}」吗？`,
    detail: "部门列表会先自动备份；该部门下的员工不会因此被删除。",
    okText: "确认删除", icon: "building",
  }))) return;
  const departments = orgData.departments.filter((x) => x.id !== id);
  try {
    await api("/api/org/departments", { method: "POST", body: JSON.stringify({ unlocked: true, departments }) });
    toast("部门已删除（列表已备份）", "ok");
    await Promise.all([loadOrgOverview(), loadEmployees()]);
  } catch (e) { toast(e.message, "err"); }
}

// ============================================================
// 虚拟公司：团队 / 任务看板 / 协作 / 自主工作 / 知识库 / 员工详情
// ============================================================
let companyData = null;       // /api/org/full 缓存
let taskBoards = [];          // 任务缓存
let orgES = null;             // 组织事件 SSE
let currentChannel = "general";
let currentEdEmployee = null; // 当前员工详情工作台的员工
let currentEdTab = "overview";

const empById = (id) => (companyData?.employees || employeesCache || []).find((e) => e.id === id);
const empName = (id) => empById(id)?.name || id || "未指派";
const taskStatusLabel = (s) => ({ todo: "待执行", doing: "执行中", review: "待确认", done: "执行完成", blocked: "受阻", timeout: "已超时", failed: "执行失败", aborted: "已中止", cancelled: "已取消" }[s] || s);
// 会话卡片状态色点：只上色不占空间，点击弹气泡看状态含义（原生 title 有延迟/常被吞掉，不用）
const taskStatusHint = {
  todo: "任务已创建，等待执行。",
  doing: "正在调用 Pi 执行，色点闪动表示运行中。",
  review: "执行已完成，等你验收确认。",
  done: "任务已执行完成，无需人工干预。",
  blocked: "执行受阻，需要你处理或重试。",
  timeout: "超过配置的超时时间，已自动中止。",
  failed: "执行失败（如模型报错），没有产出结果。",
  aborted: "被手动中止执行。",
  cancelled: "任务已取消。",
};
const sessStateDot = (s) => {
  if (!s?.taskStatus) return "";
  const st = s.taskStatus;
  const cls = ["doing", "review", "done", "timeout", "failed", "aborted", "blocked", "cancelled", "todo"].includes(st) ? st : "";
  if (!cls) return "";
  // 普通对话（无任务卡）：执行中/完成用对话语义说明，点气泡时不显示"查看任务详情"
  const chatOnly = !s.taskId;
  const stateText = chatOnly ? (st === "doing" ? "对话执行中" : "对话已完成")
    : (s.taskState || taskStatusLabel(st));
  const taskId = s.taskId || "";
  const args = `${JSON.stringify(st)},${JSON.stringify(stateText)},${JSON.stringify(taskId)},${JSON.stringify(chatOnly)}`;
  return `<span class="sess-state-dot ${cls}" role="button" tabindex="0" title="点击查看状态"
    data-state-args='${esc(args)}'></span>`;
};
function closeTaskStatePopover() { $("#taskStatePopover")?.remove(); }
function showTaskStatePopover(evt, btn, status, state, taskId, chatOnly = false) {
  evt?.stopPropagation();
  const existed = $("#taskStatePopover");
  if (existed?.dataset.st === status && existed?.dataset.tid === taskId) { closeTaskStatePopover(); return; }
  closeTaskStatePopover();
  closeSessionUsage();
  closeSessionMenu();
  const pop = document.createElement("div");
  pop.id = "taskStatePopover";
  pop.className = "sess-state-popover";
  pop.dataset.st = status;
  pop.dataset.tid = taskId;
  pop.onclick = (e) => e.stopPropagation();
  const cls = status;
  const chatHint = { doing: "这条对话正在执行中，Pi 正在回应，色点闪动表示运行中。", done: "这条对话已完成，随时可以继续发送消息。" };
  const hint = chatOnly ? (chatHint[status] || "") : (taskStatusHint[status] || "");
  pop.innerHTML = `
    <div class="ssp-head"><span class="sess-state-dot ${esc(cls)}"></span><b>${esc(state)}</b></div>
    <div class="ssp-hint">${esc(hint)}</div>
    ${taskId ? `<button class="ssp-open" onclick='event.stopPropagation();closeTaskStatePopover();viewTask(${JSON.stringify(taskId)})'>查看任务详情 ${icon("arrow-right")}</button>` : ""}`;
  document.body.appendChild(pop);
  const r = btn.getBoundingClientRect();
  const w = pop.offsetWidth;
  let left = r.right - w;
  if (left < 8) left = 8;
  if (left + w > window.innerWidth - 8) left = window.innerWidth - w - 8;
  pop.style.left = `${left}px`;
  pop.style.top = `${r.bottom + 8}px`;
}
const msgTypeLabel = (t) => ({ task_assign: "派活", status_report: "汇报", question: "提问", answer: "回答", handoff: "交接", review: "评审", escalation: "升级", broadcast: "广播", task_created: "建任务", task_status: "状态", task_done: "完成", task_failed: "失败", trigger_fired: "触发", approval: "审批" }[t] || t);

async function loadCompany() {
  companyData = await api("/api/org/full");
  return companyData;
}

// ---------- 组织事件流（实时） ----------
// 后台任务新建会话时，会话中心列表也要跟着刷新；多个事件合并成一次，避免重复拉取。
// loadSessions() 只更新缓存与列表 DOM，不碰当前打开的会话/chatES，因此不会打断正在看的对话。
let sessRefreshTimer = null;
function scheduleSessionListRefresh() {
  if (sessRefreshTimer) clearTimeout(sessRefreshTimer);
  sessRefreshTimer = setTimeout(() => {
    sessRefreshTimer = null;
    if ($("#view-sessions")?.classList.contains("active")) loadSessions().catch(() => {});
  }, 350);
}

/** 用量入账事件(employee_usage)：作为刷新信号，重拉权威统计并刷新会话金额，不依赖当前视图 */
let usageRefreshTimer = null;
function scheduleUsageRefresh() {
  if (usageRefreshTimer) clearTimeout(usageRefreshTimer);
  usageRefreshTimer = setTimeout(async () => {
    usageRefreshTimer = null;
    try {
      const ov = await api("/api/overview").catch(() => null);
      if (ov) { overviewData = ov; renderSessionUsage(); }
    } catch {}
    if ($("#view-sessions")?.classList.contains("active")) scheduleSessionListRefresh();
  }, 400);
}

// ---------- SQL 执行监控：右侧浮动消息 ----------
// 事件由服务端 sql_event 推送：start → 计时卡片；done/rejected/failed → 按数据源设置的秒数消失（默认 10 秒）
const SQL_MON = { items: new Map(), tick: null, MAX: 6 };

/**
 * SQL 监控三态文案。rejected = 安全校验拦截（非法 SQL），failed = 校验通过但连接/语法/超时出错。
 * 两者必须分开：合法的 SELECT 1 连接失败是执行失败，不是非法拦截。
 */
function sqlMonLabel(phase) {
  if (phase === "rejected") return "非法 SQL 已拦截";
  if (phase === "failed") return "SQL 执行失败";
  return "SQL 执行完成";
}

/** 执行人展示名：优先用服务端补的员工名，回退到原始 actor */
function sqlMonActor(d) {
  if (!d || typeof d !== "object") return sqlMonActor({ actor: d });
  if (d.employeeName) return d.employeeName;
  const actor = String(d.actor || "");
  if (!actor || actor === "admin") return "管理员";
  if (actor.startsWith("task:")) return `员工任务 ${actor.slice(5, 11)}`;
  if (actor.startsWith("chat:")) return "我的会话";
  return actor.slice(0, 24);
}
/** 执行人片段：有关联会话时可直接点名字跳转 */
function sqlMonWhoHtml(d) {
  const name = esc(sqlMonActor(d));
  if (!d?.sessionFile) return `<span class="sql-mon-who">${name}</span>`;
  return `<button class="sql-mon-who sql-mon-link" onclick="event.stopPropagation();sqlMonJump('${esc(d.sqlId)}')" title="跳转到对应会话">${name}</button>`;
}
/** 从浮动卡片跳到对应会话（复用任务→会话的跳转入口） */
function sqlMonJump(id) {
  const d = SQL_MON.items.get(id)?.data;
  if (!d?.sessionFile) { toast("这条 SQL 没有关联会话", "warn"); return; }
  openTaskSession(d.sessionFile, d.sessionName || sqlMonActor(d), "jump");
}
function sqlMonElapsed(startAt) {
  return Math.max(0, Math.floor((Date.now() - startAt) / 1000));
}
/** 浮动卡片保留时长：来自数据源设置，1-300 秒，缺省 10 秒 */
function sqlMonHoldMs(d) {
  const n = Number(d?.notifySeconds);
  return (Number.isFinite(n) && n >= 1 ? Math.min(n, 300) : 10) * 1000;
}
function sqlMonEnsureTick() {
  if (SQL_MON.tick) return;
  SQL_MON.tick = setInterval(() => {
    let any = false;
    for (const item of SQL_MON.items.values()) {
      any = true;
      if (item.phase === "start") {
        const el = document.querySelector(`[data-sqlmid="${item.id}"] .sql-mon-elapsed`);
        if (el) el.textContent = `已执行 ${sqlMonElapsed(item.startAt)} 秒`;
      }
      const cd = document.querySelector(`[data-sqlmid="${item.id}"] .sql-mon-countdown`);
      if (cd && item.expiresAt) {
        const left = Math.max(0, Math.ceil((item.expiresAt - Date.now()) / 1000));
        cd.textContent = left > 0 ? `${left}s 后关闭` : "即将关闭";
      }
    }
    if (!any && SQL_MON.tick) { clearInterval(SQL_MON.tick); SQL_MON.tick = null; }
  }, 1000);
}
/** 收起一条浮动：先淡出，再移除 */
function sqlMonDismiss(id, delay = 0) {
  const item = SQL_MON.items.get(id);
  if (!item) return;
  clearTimeout(item.timer);
  item.timer = setTimeout(() => {
    const el = document.querySelector(`[data-sqlmid="${id}"]`);
    if (el) { el.classList.add("out"); setTimeout(() => el.remove(), 260); }
    SQL_MON.items.delete(id);
  }, delay);
}
/** 浮动卡片的手动关闭按钮：阻止冒泡，避免误触打开详情弹窗 */
function sqlMonBindClose(el, id) {
  const btn = el?.querySelector(".sql-mon-close");
  if (btn) btn.onclick = (ev) => { ev.stopPropagation(); sqlMonDismiss(id, 0); };
}
function sqlMonRender(d) {
  const box = $("#sqlMonitor");
  if (!box || d.notify === false) return;
  let item = SQL_MON.items.get(d.sqlId);

  if (d.phase === "start") {
    // 同库同 SQL 频繁触发时，最多保留 MAX 条，旧的立即收起
    if (!item && SQL_MON.items.size >= SQL_MON.MAX) {
      const oldest = SQL_MON.items.keys().next().value;
      if (oldest) sqlMonDismiss(oldest, 0);
    }
    if (!item) {
      item = { id: d.sqlId, phase: "start", startAt: Date.now(), timer: null, data: d, expiresAt: 0 };
      SQL_MON.items.set(d.sqlId, item);
    }
    item.data = d;
    const el = document.createElement("div");
    el.className = "sql-mon-card running";
    el.dataset.sqlmid = d.sqlId;
    el.title = "点击查看完整 SQL 与详情";
    el.onclick = () => openSqlDetail(d.sqlId);
    el.innerHTML = `<div class="sql-mon-top"><svg class="icon"><use href="#i-terminal"/></svg><b>SQL 执行中</b><span class="sql-mon-elapsed">已执行 0 秒</span><span class="sql-mon-countdown"></span><button class="sql-mon-close" type="button" title="关闭这条通知" aria-label="关闭这条通知">×</button></div>
      <div class="sql-mon-line">${sqlMonWhoHtml(d)} 在 <span class="sql-mon-db">${esc(d.dataSourceName || "—")}</span> 库执行 SQL：</div>
      <div class="sql-mon-sql" title="${esc(d.sql || "")}">${esc(d.sql || "—")}</div>`;
    box.appendChild(el);
    sqlMonBindClose(el, d.sqlId);
    sqlMonEnsureTick();
    return;
  }

  // 终态：更新已存在的卡片；若卡片不存在（页面刚打开错过 start）则补一张
  if (!item) {
    item = { id: d.sqlId, phase: d.phase, startAt: Date.now() - (d.durationMs || 0), timer: null, data: d, expiresAt: 0 };
    SQL_MON.items.set(d.sqlId, item);
    const el = document.createElement("div");
    el.className = "sql-mon-card";
    el.dataset.sqlmid = d.sqlId;
    el.title = "点击查看完整 SQL 与详情";
    el.onclick = () => openSqlDetail(d.sqlId);
    el.innerHTML = `<div class="sql-mon-top"><svg class="icon"><use href="#i-terminal"/></svg><b>SQL</b><span class="sql-mon-elapsed"></span><span class="sql-mon-countdown"></span><button class="sql-mon-close" type="button" title="关闭这条通知" aria-label="关闭这条通知">×</button></div>
      <div class="sql-mon-line"></div><div class="sql-mon-sql" title="${esc(d.sql || "")}">${esc(d.sql || "—")}</div>`;
    box.appendChild(el);
  }
  item.data = d;
  const el = document.querySelector(`[data-sqlmid="${d.sqlId}"]`);
  sqlMonBindClose(el, d.sqlId); // 终态若复用 start 卡片，也确保关闭按钮已绑定
  item.phase = d.phase;
  const bad = d.phase === "rejected" || d.phase === "failed";
  const blocked = d.phase === "rejected"; // 真正的安全拦截才用红色；执行失败用琥珀色
  if (el) {
    el.classList.remove("running");
    el.classList.add(bad ? (blocked ? "bad" : "warn") : "ok");
    el.querySelector(".sql-mon-top b").textContent = sqlMonLabel(d.phase);
    const use = el.querySelector(".sql-mon-top use");
    if (use) use.setAttribute("href", bad ? "#i-circle-alert" : "#i-circle-check");
    const secs = d.durationMs ? (d.durationMs / 1000).toFixed(1) : sqlMonElapsed(item.startAt);
    el.querySelector(".sql-mon-elapsed").textContent = `耗时 ${secs} 秒`;
    const line = el.querySelector(".sql-mon-line");
    if (line) {
      line.innerHTML = `${sqlMonWhoHtml(d)} 在 <span class="sql-mon-db">${esc(d.dataSourceName || "—")}</span> 库执行 SQL`
        + (d.rowCount !== undefined ? ` · 返回 ${d.rowCount} 行` : "")
        + (d.error ? ` · <span class="sql-mon-err">${esc(d.error)}</span>` : "");
    }
  }
  // 拦截与执行失败都进消息中心（带 sqlPhase 以便动态渲染标题）；正常 SQL 只浮动
  if (bad) {
    try {
      mcPush({
        key: `sql:${d.sqlId}`, kind: "failed",
        title: sqlMonLabel(d.phase),
        sqlPhase: d.phase,
        body: `${sqlMonActor(d)} 在「${d.dataSourceName || "—"}」库执行：${d.sql || "—"}${d.error ? `｜${d.error}` : ""}`.slice(0, 400),
        action: "none",
        // 详情所需字段随消息一起落 localStorage：浮动卡片 10 秒后自动消失，
        // 但消息会保留 24 小时，点「详情」不能依赖已经清空的 SQL_MON.items。
        sqlId: d.sqlId,
        sql: String(d.sql || "").slice(0, 4000),
        sqlError: String(d.error || "").slice(0, 800),
        sqlActor: sqlMonActor(d),
        sqlDb: d.dataSourceName || "",
        sqlEnv: d.env || "",
        sqlDurationMs: Number(d.durationMs) || 0,
        sqlRowCount: d.rowCount,
        sqlTruncated: !!d.truncated,
        sqlNotifySeconds: d.notifySeconds,
        sqlSessionFile: d.sessionFile || "",
        sqlSessionName: d.sessionName || "",
      });
    } catch {}
  }
  const holdMs = sqlMonHoldMs(d);
  item.expiresAt = Date.now() + holdMs;
  const cd = el?.querySelector(".sql-mon-countdown");
  if (cd) cd.textContent = `${Math.ceil(holdMs / 1000)}s 后关闭`;
  sqlMonEnsureTick();
  // 按数据源配置的秒数消失（默认 10 秒）；拦截/失败另进消息中心长期留痕
  sqlMonDismiss(d.sqlId, holdMs);
}
function sqlMonOnEvent(e) {
  try { sqlMonRender(JSON.parse(e.data || "{}")); } catch {}
}

/**
 * 点浮动卡片或消息中心「详情」：弹窗看完整 SQL、执行人和会话入口。
 * dataOverride 用于消息中心——浮动卡片可能已消失，数据改由消息自带字段提供。
 */
function openSqlDetail(id, dataOverride = null) {
  const d = dataOverride || SQL_MON.items.get(id)?.data;
  if (!d) { toast("这条监控已消失", "warn"); return; }
  const bad = d.phase === "rejected" || d.phase === "failed";
  $("#sqlDetailTitle").textContent = d.phase === "rejected" ? "非法 SQL 详情"
    : d.phase === "failed" ? "SQL 执行失败详情" : "SQL 执行详情";
  $("#sqlDetailSub").textContent = `${sqlMonActor(d)} · ${d.dataSourceName || "—"} · ${d.env || ""}`;
  $("#sqlDetailSql").textContent = d.sql || "—";
  const err = $("#sqlDetailError");
  if (err) { err.textContent = d.error || ""; err.classList.toggle("hidden", !d.error); }
  const meta = $("#sqlDetailMeta");
  if (meta) {
    const rows = [
      ["执行人", sqlMonActor(d)],
      ["数据源", `${d.dataSourceName || "—"}${d.env ? ` · ${d.env}` : ""}`],
      ["状态", d.phase === "start" ? "执行中" : d.phase === "rejected" ? "已拦截" : d.phase === "failed" ? "执行失败" : "执行完成"],
      ["耗时", d.durationMs ? `${(d.durationMs / 1000).toFixed(1)} 秒` : (dataOverride ? "—" : `${sqlMonElapsed(SQL_MON.items.get(id)?.startAt || Date.now())} 秒`)],
      ["返回行数", d.rowCount !== undefined ? `${d.rowCount} 行${d.truncated ? "（已截断）" : ""}` : "—"],
      ["显示时长", `${sqlMonHoldMs(d) / 1000} 秒`],
      ["事件 ID", d.sqlId || "—"],
    ];
    meta.innerHTML = rows.map(([k, v]) => `<div class="sql-detail-row"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join("");
  }
  const jump = $("#sqlDetailJump");
  if (jump) {
    jump.classList.toggle("hidden", !d.sessionFile);
    jump.onclick = () => {
      closeSqlDetail();
      if (d.sessionFile) openTaskSession(d.sessionFile, d.sessionName || sqlMonActor(d), "jump");
    };
  }
  $("#sqlDetailModal").classList.remove("hidden");
}
function closeSqlDetail() { $("#sqlDetailModal")?.classList.add("hidden"); }

/** 消息中心的 SQL 消息：用消息自带的详情字段打开弹窗，不依赖已经消失的浮动卡片 */
function openSqlDetailFromMessage(m) {
  if (!m || (!m.sqlId && !m.body)) { toast("这条消息没有可查看的详情", "warn"); return; }
  const who = m.sqlActor || "";
  // 老消息（v87 之前）只存了 body，从文案里回捞 SQL，尽量让历史记录也能看详情
  let sqlText = m.sql || "";
  if (!sqlText && m.body) {
    const hit = String(m.body).match(/执行[:：]\s*(.+?)(?:\s*｜|$)/);
    if (hit) sqlText = hit[1].trim();
  }
  openSqlDetail(m.sqlId || m.key || "", {
    sqlId: m.sqlId || m.key || "",
    phase: m.sqlPhase || "failed",
    sql: sqlText,
    error: m.sqlError || "",
    actor: who,
    employeeName: who,
    dataSourceName: m.sqlDb || "—",
    env: m.sqlEnv || "",
    durationMs: m.sqlDurationMs || 0,
    rowCount: m.sqlRowCount,
    truncated: !!m.sqlTruncated,
    notifySeconds: m.sqlNotifySeconds,
    sessionFile: m.sqlSessionFile || "",
    sessionName: m.sqlSessionName || "",
  });
}

function connectOrgEvents() {
  if (orgES) return;
  try {
    orgES = new EventSource("/api/org/events");
    const relabel = (e) => {
      const d = JSON.parse(e.data || "{}");
      // 实时刷新当前视图
      const active = $(".view.active")?.id;
      if (active === "view-tasks") loadTasks();
      if (active === "view-collab") loadCollab();
      if (active === "view-sessions") scheduleSessionListRefresh();
      // 用量入账：作为刷新信号，重拉统计并重绘金额（左栏入口 + 会话卡片）
      if (e.type === "employee_usage") scheduleUsageRefresh();
      if (d.type === "task_done" || d.type === "task_failed") toast(d.note || "任务有更新", d.type === "task_done" ? "ok" : "err");
      // 群聊执行状态条：任务进入终态就收尾（doing 由 task_stream_start 启动）
      if (d.taskId && ["done", "review", "blocked", "cancelled", "timeout", "failed", "aborted"].includes(d.status))
        gcRunFinish(d.taskId, !["failed", "aborted", "timeout", "blocked"].includes(d.status));
      // 浮动消息中心：收集任务事件（完成/失败/待确认/审批）
      const evType = e.type || d.type;
      try { mcCollectEvent(evType, d); } catch {}
      // 任务状态可能改变待确认集合，角标要跟着更新（面板未打开时也要更新）
      if (["task_status", "task_done", "task_failed", "task_created", "approval"].includes(evType)) {
        try { mcRefreshMonitorBadge(); } catch {}
      }
    };
    ["task_created","task_assigned","task_status","task_done","task_failed","handoff","trigger_fired","approval","message","employee_usage","chat_run_state"].forEach((ev) => orgES.addEventListener(ev, relabel));
    // SQL 执行监控：右侧浮动消息 + 非法 SQL 进消息中心
    orgES.addEventListener("sql_event", sqlMonOnEvent);
    // 待确认记忆：实时进消息中心 + 侧栏角标，点击直达记忆中心；正在看记忆中心时不重复提醒
    orgES.addEventListener("memory_pending", (e) => {
      try {
        const d = JSON.parse(e.data || "{}");
        if ($("#view-memoryCenter")?.classList.contains("active")) { refreshMemoryCenter(); return; }
        mcPush({
          key: `memory:${d.employeeId || "all"}`,
          kind: "memory",
          title: "有新的待确认记忆",
          body: `${empById(d.employeeId)?.name || d.employeeId || "员工"} 新增 ${d.count || 1} 条，确认后才注入执行上下文`,
        });
        mcSetNotify();
        refreshMemoryBadge();
      } catch {}
    });
    // 系统通知点击：服务端已暂存目标并广播，直接打开对应会话
    orgES.addEventListener("notify_click", (e) => {
      try { openNotifyTarget(JSON.parse(e.data || "{}")); } catch {}
    });
    // app 可能是在点击之后才启动：补取一次暂存的点击目标
    api("/api/native-notify/pending-click").then((d) => {
      if (d?.click) openNotifyTarget(d.click);
    }).catch(() => {});
    // 群聊任务的 Pi 交互请求：只投递到当前打开的群聊会话，避免串群
    orgES.addEventListener("group_ui_request", (e) => {
      try { const d = JSON.parse(e.data || "{}"); if (gcIsCurrentChat(d)) gcRenderUICard(d); } catch {}
    });
    orgES.addEventListener("group_ui_resolved", (e) => {
      try {
        const d = JSON.parse(e.data || "{}");
        if (gcIsCurrentChat(d)) gcMarkUICard(d.id, uiResolvedLabel(d));
      } catch {}
    });
    // 非群聊任务的 Pi 交互请求：进消息中心提醒，点进去直达执行会话就地应答
    ["task_ui_request", "task_ui_resolved"].forEach((ev) => orgES.addEventListener(ev, (e) => {
      try { mcCollectTaskUI(ev, JSON.parse(e.data || "{}")); } catch {}
    }));
    // 群聊@唤醒的实时进度：开始回应 / 流式文本 / 失败兜底。
    // 任务跑完时由 group_message(group_reply) 把占位气泡替换为正式回应。
    orgES.addEventListener("task_stream_start", (e) => {
      try {
        const d = JSON.parse(e.data || "{}");
        gcRunStart(d); // 状态条记录所有群的执行，渲染时按当前群聊过滤
        if (!gcIsCurrentChat(d)) return;
        const emp = empById(d.assignee);
        gcStartStreamReply(d.taskId, emp?.name || d.assignee, d.replyTo || "");
      } catch {}
    });
    // 执行状态条：工具调用计数 + 当前工具名 + 终态收尾
    orgES.addEventListener("task_tool", (e) => {
      try { const d = JSON.parse(e.data || "{}"); gcRunTool(d); } catch {}
    });
    ["task_done", "task_failed"].forEach((ev) => orgES.addEventListener(ev, (e) => {
      try { const d = JSON.parse(e.data || "{}"); if (d.taskId) gcRunFinish(d.taskId, ev === "task_done"); } catch {}
    }));
    orgES.addEventListener("task_delta", (e) => {
      try {
        const d = JSON.parse(e.data || "{}");
        if (!gcIsCurrentChat(d)) return;
        gcAppendStreamDelta(d.taskId, d.text || "", !!d.final);
      } catch {}
    });
    orgES.addEventListener("task_failed", (e) => {
      try {
        const d = JSON.parse(e.data || "{}");
        gcFailStreamReply(d.taskId, d.note || "回应失败");
      } catch {}
    });
    // 群消息：实时追加到当前打开的群聊
    orgES.addEventListener("group_message", (e) => {
      try {
        const msg = JSON.parse(e.data || "{}");
        // 浮动消息中心：群聊里 @我 / 专门回我的消息进消息中心
        try { mcCollectGroupMessage(msg); } catch {}
        // 正式回应到达即收尾状态条（比 task_done 更早，也作为丢事件时的兜底）
        try { if (msg.ref && gcRuns.has(msg.ref)) gcRunFinish(msg.ref, true); } catch {}
        const channel = String(msg.channel || "");
        const currentChannel = gcState.groupId ? groupChatChannel(gcState.groupId, gcState.chatId) : "";
        if (currentChannel && channel === currentChannel) {
          // 正式回应到达：替换对应的「正在回应」占位气泡，避免同一条回应显示两次
          if (msg.type === "group_reply" && msg.ref && gcPendingReplies.has(msg.ref)) {
            gcFinalizeStreamReply(msg);
          } else {
            gcAppendMessage(msg, true, true);
          }
        }
        // 会话中心群聊卡片预览实时更新（当前打开的会话无需重复刷新列表）
        if (/^group:/.test(channel) && channel !== currentChannel) {
          const p = groupPreviews[channel] ||= {};
          p.preview = (msg.type === "sop_event" ? "[流程] " : "") + String(msg.body || "").replace(/\s+/g, " ").slice(0, 80);
          p.lastTs = msg.createdAt || new Date().toISOString();
          p.count = (p.count || 0) + 1;
          if ($("#view-sessions").classList.contains("active")) renderSessions();
        }
      } catch {}
    });
    // 群 SOP 状态实时刷新：阶段开始/完成/终止都会推送
    orgES.addEventListener("sop_update", (e) => {
      try {
        const d = JSON.parse(e.data || "{}");
        const dChatId = d.chatId || d.run?.chatId || MAIN_CHAT_ID;
        if (gcState.groupId && d.groupId === gcState.groupId && dChatId === (gcState.chatId || MAIN_CHAT_ID)) {
          syncSopRuns(d.runs || (d.run ? [d.run] : []));
          gcSopRender();
        }
        if (d.groupId) {
          const channel = groupChatChannel(d.groupId, dChatId);
          (groupPreviews[channel] ||= {}).sopStatus = (d.runs || []).some((x) => x.status === "running") ? "running"
            : (d.runs || []).some((x) => x.status === "blocked") ? "blocked" : (d.run?.status || "");
          (groupPreviews[channel] ||= {}).sopCount = (d.runs || []).length;
          if ($("#view-sessions").classList.contains("active")) renderSessions();
        }
      } catch {}
    });
    // 休眠/唤醒由后端发起时（如合盖自动休眠），同步前端状态并主动处理 SSE，避免误报「连接断开」
    orgES.addEventListener("hibernation", (e) => {
      try { const d = JSON.parse(e.data || "{}"); applyRemoteHibernate(d.state === "on", d.reason); } catch {}
    });
    // 连接建立时同步休眠态：电脑睡眠期间错过的休眠事件，靠这里补上
    orgES.addEventListener("hello", (e) => {
      try {
        const d = JSON.parse(e.data || "{}");
        if (typeof d.hibernating !== "boolean" || d.hibernating === hibernating) return;
        if (d.hibernating) applyRemoteHibernate(true, "合盖自动"); // 补关 SSE + 切「休眠中」，覆盖残留的「连接断开」
        else applyHibernateUI(false); // 唤醒由 toggleHibernate 补连，这里只同步 UI
      } catch {}
    });
  } catch {}
}

// ---------- 员工详情工作台 ----------
async function openEmpDetail(id) {
  await loadCompany();
  const emp = empById(id);
  if (!emp) { toast("员工不存在", "err"); return; }
  currentEdEmployee = emp;
  $("#edName").textContent = `${emp.name} · 员工工作台`;
  const role = (companyData.roles || []).find((r) => r.id === emp.role);
  const createdDays = emp.createdAt ? Math.max(1, Math.ceil((Date.now() - new Date(emp.createdAt).getTime()) / 86400000)) : 0;
  $("#edMeta").textContent = `${role?.label || emp.role || "自定义岗位"} · 入职 ${createdDays} 天 · ${emp.model?.provider || "默认"}/${emp.model?.id || "auto"}`;
  $("#empDetailModal").classList.remove("hidden");
  switchEdTab("overview");
}

function closeEmpDetail() {
  $("#empDetailModal").classList.add("hidden");
  stopEdChat();
  currentEdEmployee = null;
}

function switchEdTab(tab) {
  // 离开「对话」tab 必须关掉 edES，否则它会在后台继续连着同一会话文件；
  // 用户再到会话中心打开同一会话时会出现两条 SSE，消息/回复各渲染两遍。
  if (currentEdTab === "chat" && tab !== "chat") stopEdChat();
  currentEdTab = tab;
  $$(".edt").forEach((b) => b.classList.toggle("active", b.dataset.edtab === tab));
  if (!currentEdEmployee) return;
  const body = $("#edBody");
  if (tab === "overview") renderEdOverview();
  else if (tab === "memory") renderEdMemory();
  else if (tab === "skills") renderEdSkills();
  else if (tab === "permissions") renderEdPermissions();
  else if (tab === "tasks") renderEdTasks();
  else if (tab === "autonomous") renderEdAutonomous();
  else if (tab === "chat") renderEdChat();
}

/** 员工工作台里的自主工作：只列该员工的定时规则，可直接启停 / 立即运行 / 编辑 / 删除 */
async function renderEdAutonomous() {
  const emp = currentEdEmployee;
  if (!emp) return;
  await loadCompany();
  const mine = (companyData?.triggers || []).filter((t) => t.employeeId === emp.id);
  const enabledN = mine.filter((t) => t.enabled).length;
  let html = `<div class="notice small"><span class="notice-icon">${icon("zap")}</span><div><strong>${esc(emp.name)} 的自主工作</strong><p>这里只显示该员工的定时规则；调度器每 30 秒扫描一次，服务需保持运行。改动会即时同步到「自主工作」页。</p></div></div>`;
  html += `<div class="ed-trigger-head"><h3 class="ed-section-title" style="margin:0">定时任务（${mine.length}）· ${enabledN} 启用</h3><button class="btn btn-sm primary" onclick='openTriggerModal("",${JSON.stringify(emp.id)})'>${icon("plus")}新建自主工作</button></div>`;
  html += mine.length ? mine.map((t) => {
    const meta = [
      trgScheduleText(t),
      `已运行 ${t.runCount || 0}${t.maxRuns ? "/" + t.maxRuns : ""} 次`,
      `上次 ${t.lastRunAt ? esc(String(t.lastRunAt).slice(5, 16).replace("T", " ")) : "从未"}`,
    ].join(" · ");
    const prompt = String(t.prompt || "").replace(/\s+/g, " ").trim();
    const id = JSON.stringify(t.id);
    const modelTag = (t.model || t.dispatchModel)
      ? `<div class="trg-model-tags">${t.model ? `<span class="trg-tag run" title="任务运行模型">${icon("zap")}${esc(t.model.split("|").pop())}</span>` : ""}${t.dispatchModel ? `<span class="trg-tag dispatch" title="派生会话模型">${icon("external")}${esc(t.dispatchModel.split("|").pop())}</span>` : ""}</div>`
      : "";
    return `<div class="trigger-item ed-trigger-item">
      <div class="trigger-info">
        <h4>${icon("zap")} ${esc(t.name)}</h4>
        <div class="t-meta">${meta}</div>
        ${modelTag}
        ${prompt ? `<div class="ed-trigger-prompt" title="${esc(prompt)}">${esc(prompt.slice(0, 110))}${prompt.length > 110 ? "…" : ""}</div>` : ""}
      </div>
      <label class="switch" title="${t.enabled ? "已启用" : "已停用"}"><input type="checkbox" ${t.enabled ? "checked" : ""} onchange='toggleTrigger(${id},this.checked)'><span class="slider"></span></label>
      <div class="trigger-actions">
        <button class="btn btn-sm" onclick='fireTrigger(${id})' title="立即派发一次任务">${icon("zap")}立即运行</button>
        <button class="btn btn-sm" onclick='openTriggerModal(${id})'>${icon("sliders")}编辑</button>
        <button class="btn btn-sm danger" onclick='deleteTrigger(${id})' title="删除规则">${icon("trash")}</button>
      </div>
    </div>`;
  }).join("") : `<div class="board-empty">还没有自主工作。把对话中验证过的稳定任务固化成定时规则，员工会自动开工。</div>`;
  $("#edBody").innerHTML = html;
}

/** 工作台里的员工级模型下拉：只列「模型与认证」已配置项，老配置补兼容项 */
function edModelProviderOptions(cur = "") {
  const list = configuredModels.providers || [];
  let html = '<option value="">跟随系统默认（不指定）</option>';
  for (const p of list) html += `<option value="${esc(p.id)}">${esc(p.label || p.id)}（${esc(p.id)}）</option>`;
  if (cur && !list.some((p) => p.id === cur)) html += `<option value="${esc(cur)}">${esc(cur)}（旧配置）</option>`;
  return html;
}
function edModelOptions(provider, cur = "") {
  const p = getConfiguredProvider(provider);
  const models = p?.models || [];
  let html = '<option value="">不指定模型</option>';
  for (const m of models) html += `<option value="${esc(m.id)}">${esc(m.name || m.id)}</option>`;
  if (cur && !models.some((m) => m.id === cur)) html += `<option value="${esc(cur)}">${esc(cur)}（旧配置）</option>`;
  return html;
}
function onEdModelProviderChange() {
  const p = $("#edModelProvider"), m = $("#edModelSelect");
  if (p && m) m.innerHTML = edModelOptions(p.value, "");
}
async function saveEdEmployeeModel() {
  if (!unlocked) { toast("请先在左下角解锁编辑", "err"); return; }
  const emp = currentEdEmployee;
  if (!emp) return;
  const provider = $("#edModelProvider")?.value || "";
  const modelId = $("#edModelSelect")?.value || "";
  if (provider && !modelId) { toast("选了 Provider 后请选模型，或清空 Provider 跟随默认", "err"); return; }
  try {
    await api(`/api/org/employees/${encodeURIComponent(emp.id)}`, {
      method: "PUT", body: JSON.stringify({ unlocked: true, modelProvider: provider, modelId }),
    });
    await loadCompany();
    orgData = null; // 让员工编辑弹窗下次打开时重新拉取，避免看到旧模型
    currentEdEmployee = empById(emp.id) || currentEdEmployee;
    toast("员工模型已保存，下次派活生效", "ok");
    renderEdOverview();
    const role = (companyData.roles || []).find((r) => r.id === emp.role);
    const label = provider && modelId ? `${provider}/${modelId}` : "默认";
    $("#edMeta").textContent = `${role?.label || emp.role || "自定义岗位"} · 员工模型 ${label}`;
  } catch (e) { toast(e.message, "err"); }
}

/**
 * 员工近30天用量折线图（单员工，双线：Token 实线 / 金额虚线，各自归一化共用日期轴）。
 * 纯静态 SVG + hover 命中区，零依赖。daily=[{date,tokens,cny}]。
 */
function empUsageChart(daily) {
  const rows = Array.isArray(daily) ? daily : [];
  if (!rows.length || !rows.some((r) => (Number(r.tokens) || 0) > 0 || (Number(r.cny) || 0) > 0))
    return `<div class="emp-usage-empty">近 30 天暂无用量记录</div>`;
  const W = 720, H = 190, L = 46, R = 46, T = 16, B = 26;
  const iw = W - L - R, ih = H - T - B;
  const maxTok = Math.max(1, ...rows.map((r) => Number(r.tokens) || 0));
  const maxCny = Math.max(0.01, ...rows.map((r) => Number(r.cny) || 0));
  const px = (i) => L + (rows.length === 1 ? iw / 2 : (i / (rows.length - 1)) * iw);
  const pyTok = (v) => T + ih - (v / maxTok) * ih;
  const pyCny = (v) => T + ih - (v / maxCny) * ih;
  const line = (vals, py) => vals.map((v, i) => `${i ? "L" : "M"}${px(i).toFixed(1)},${py(v).toFixed(1)}`).join(" ");
  const tokPts = rows.map((r) => Number(r.tokens) || 0);
  const cnyPts = rows.map((r) => Number(r.cny) || 0);
  const tokLine = line(tokPts, pyTok);
  const cnyLine = line(cnyPts, pyCny);
  const tokArea = `${tokLine} L${px(rows.length - 1).toFixed(1)},${(T + ih).toFixed(1)} L${px(0).toFixed(1)},${(T + ih).toFixed(1)} Z`;
  const grid = [0, 1, 2, 3, 4].map((i) => {
    const y = T + (ih / 4) * i;
    return `<line class="emp-usage-grid" x1="${L}" y1="${y.toFixed(1)}" x2="${W - R}" y2="${y.toFixed(1)}"/>`
      + `<text class="emp-usage-axis" x="${L - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end">${esc(fmtTokens(maxTok * (4 - i) / 4))}</text>`
      + `<text class="emp-usage-axis emp-usage-axis-r" x="${W - R + 6}" y="${(y + 3).toFixed(1)}" text-anchor="start">${esc(fmtCost(maxCny * (4 - i) / 4))}</text>`;
  }).join("");
  const xLabels = rows.map((r, i) => {
    if (rows.length > 10 && i % 5 !== 0 && i !== rows.length - 1) return "";
    return `<text class="emp-usage-axis" x="${px(i).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(r.date.slice(5))}</text>`;
  }).join("");
  const hits = rows.map((r, i) => {
    const left = i === 0 ? L - iw / (rows.length * 2) : (px(i - 1) + px(i)) / 2;
    const right = i === rows.length - 1 ? W - R + iw / (rows.length * 2) : (px(i) + px(i + 1)) / 2;
    return `<rect class="emp-usage-hit" x="${left.toFixed(1)}" y="${T}" width="${(right - left).toFixed(1)}" height="${ih}" data-i="${i}"/>`;
  }).join("");
  const hoverDots = `<circle class="emp-usage-hdot" id="empTokDot" r="4" style="stroke:var(--cyan);display:none"/>`
    + `<circle class="emp-usage-hdot" id="empCnyDot" r="4" style="stroke:var(--green);display:none"/>`;
  return `<div class="emp-usage-chart" data-chart="1">
    <div class="emp-usage-legend"><span><i style="background:var(--cyan)"></i>Token（实线·左轴）</span><span><i style="background:var(--green)"></i>金额（虚线·右轴）</span><em>近 30 天</em></div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="员工近30天 Token 与费用趋势">
      <defs><linearGradient id="empUsageGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(--cyan)" stop-opacity=".2"/><stop offset="100%" stop-color="var(--cyan)" stop-opacity="0"/></linearGradient></defs>
      ${grid}${xLabels}
      <path d="${tokArea}" fill="url(#empUsageGrad)"/>
      <path class="emp-usage-line" style="stroke:var(--cyan)" d="${tokLine}"/>
      <path class="emp-usage-line emp-usage-line-cost" style="stroke:var(--green)" d="${cnyLine}"/>
      <line id="empUsageGuide" class="emp-usage-guide" x1="0" y1="${T}" x2="0" y2="${T + ih}" style="display:none"/>
      ${hoverDots}${hits}
    </svg>
    <div class="emp-usage-tip hidden"></div>
  </div>`;
}

/** 绑定员工折线图 hover（在 innerHTML 写入后调用） */
function bindEmpUsageChart() {
  const box = document.querySelector("#edBody .emp-usage-chart");
  if (!box) return;
  const emp = currentEdEmployee;
  const rows = emp?.usage?.daily || [];
  const svg = box.querySelector("svg");
  const tip = box.querySelector(".emp-usage-tip");
  const guide = box.querySelector("#empUsageGuide");
  const tokDot = box.querySelector("#empTokDot");
  const cnyDot = box.querySelector("#empCnyDot");
  const W = 720, L = 46, R = 46, T = 16, B = 26, H = 190, ih = H - T - B;
  const iw = W - L - R;
  const maxTok = Math.max(1, ...rows.map((r) => Number(r.tokens) || 0));
  const maxCny = Math.max(0.01, ...rows.map((r) => Number(r.cny) || 0));
  const px = (i) => L + (rows.length === 1 ? iw / 2 : (i / (rows.length - 1)) * iw);
  box.querySelectorAll(".emp-usage-hit").forEach((hit) => {
    hit.addEventListener("mousemove", () => {
      const i = Number(hit.dataset.i);
      const r = rows[i];
      if (!r) return;
      const x = px(i);
      guide.style.display = "";
      guide.setAttribute("x1", x.toFixed(1)); guide.setAttribute("x2", x.toFixed(1));
      const tv = Number(r.tokens) || 0, cv = Number(r.cny) || 0;
      tokDot.style.display = ""; tokDot.setAttribute("cx", x.toFixed(1)); tokDot.setAttribute("cy", (T + ih - (tv / maxTok) * ih).toFixed(1));
      cnyDot.style.display = ""; cnyDot.setAttribute("cx", x.toFixed(1)); cnyDot.setAttribute("cy", (T + ih - (cv / maxCny) * ih).toFixed(1));
      tip.classList.remove("hidden");
      tip.innerHTML = `<div class="emp-usage-tip-date">${esc(r.date)}</div><div><i style="background:var(--cyan)"></i>Token <b>${esc(fmtTokens(tv))}</b></div><div><i style="background:var(--green)"></i>金额 <b>${esc(fmtCost(cv))}</b></div>`;
      const rect = svg.getBoundingClientRect();
      const rel = (x / W) * rect.width;
      tip.style.left = `${Math.max(60, Math.min(rect.width - 60, rel))}px`;
    });
    hit.addEventListener("mouseleave", () => {
      guide.style.display = "none"; tokDot.style.display = "none"; cnyDot.style.display = "none";
      tip.classList.add("hidden");
    });
  });
}

async function renderEdOverview() {
  const emp = currentEdEmployee;
  if (!emp) return;
  await ensureConfiguredModels();
  let resolved = null;
  try { resolved = await api(`/api/org/model-resolve?employeeId=${encodeURIComponent(emp.id)}`); } catch {}
  // 异步期间用户可能已切走 tab 或换了员工，避免旧结果覆盖新页面
  if (currentEdEmployee !== emp || currentEdTab !== "overview") return;
  const myTasks = (companyData?.tasks || []).filter((t) => t.assignee === emp.id);
  const usage = emp.usage || {};
  const usageTokens = Number(usage.totalTokens) || 0;
  const usageCny = Number(usage.totalCostCny) || 0;
  const todayTokens = Number(usage.todayTokens) || 0;
  const todayCny = Number(usage.todayCostCny) || 0;
  const roleLabel = (companyData.roles || []).find((r) => r.id === emp.role)?.label || emp.role || "自定义";
  const statusText = emp.status === "active" ? "在线" : emp.status === "idle" ? "停用" : "归档";
  const doingCount = myTasks.filter((t) => t.status === "doing").length;
  const doneCount = myTasks.filter((t) => t.status === "done").length;
  const pendingMem = emp.pendingMemory || 0;
  const curProvider = emp.model?.provider || "";
  const curModel = emp.model?.id || "";
  const effSpec = resolved?.provider && resolved?.id ? `${resolved.provider}/${resolved.id}` : (curProvider && curModel ? `${curProvider}/${curModel}` : "Pi 默认");
  const effSource = resolved?.sourceLabel || (curProvider && curModel ? "员工级配置" : "系统默认");
  const noConfigured = !(configuredModels.providers || []).length;
  // 单个数据单元：图标 + 标签 + 值；tone 决定强调色，big 决定主次
  const tile = (ico, label, value, tone = "", tip = "", big = false) =>
    `<div class="ov-tile${tone ? ` ov-${tone}` : ""}${big ? " ov-big" : ""}"${tip ? ` title="${esc(tip)}"` : ""}>
      <div class="ov-tile-top">${icon(ico)}<span>${esc(label)}</span></div>
      <div class="ov-tile-val">${esc(value)}</div>
    </div>`;

  // 身份条：状态灯 + 岗位 + 生效模型，一眼看清「它是谁、在跑什么」
  let html = `<div class="ov-identity">
    <span class="ov-status ov-status-${esc(emp.status || "idle")}"><i></i>${esc(statusText)}</span>
    <span class="ov-id-sep"></span>
    <span class="ov-id-role">${icon("briefcase")}${esc(roleLabel)}</span>
    <span class="ov-id-sep"></span>
    <span class="ov-id-model">${icon("cpu")}${esc(effSpec || "")}</span>
  </div>`;

  // 用量区：今日为主（强调色 + 大数字），累计为辅
  html += `<div class="ov-section-label">用量 <span>USAGE</span></div>
  <div class="ov-group ov-usage">
    ${tile("activity", "今日 Token", `${fmtTokens(todayTokens)}${todayTokens ? " tok" : ""}`, "cyan", `${fmtTokensFull(todayTokens)} tokens · 今日真实用量`, true)}
    ${tile("coins", "今日金额", fmtCost(todayCny), "amber", "", true)}
    ${tile("layers", "累计 Token", `${fmtTokens(usageTokens)}${usageTokens ? " tok" : ""}`, "", `${fmtTokensFull(usageTokens)} tokens`)}
    ${tile("coins", "累计金额", fmtCost(usageCny))}
  </div>`;

  // 工作区：任务/技能/记忆，待确认记忆有值时高亮提醒
  html += `<div class="ov-section-label">工作 <span>WORK</span></div>
  <div class="ov-group ov-work">
    ${tile("grid", "任务总数", myTasks.length)}
    ${tile("refresh", "进行中", doingCount, "purple")}
    ${tile("circle-check", "已完成", doneCount, "green")}
    ${tile("zap", "技能数", (emp.skills || []).length)}
    ${tile("sparkle", "待确认记忆", pendingMem, pendingMem ? "amber" : "", pendingMem ? "到「记忆」页确认后才生效" : "")}
  </div>`;
  html += `<div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
    <button class="btn btn-sm" onclick='resetEmployeeUsage(${JSON.stringify(emp.id)})'>${icon("refresh")}重置累计用量</button>
    <span style="font-size:11px;color:var(--text-3)">${usage.resetAt ? `上次重置 ${esc(fmtSessionTime(usage.resetAt))}` : "含会话、群聊 @ 唤醒与群 SOP 任务消耗"} · 今日/近30天为会话真实用量，重置不影响</span>
  </div>`;
  // 近30天用量折线图（今日/累计均来自真实 token，不重置）
  html += `<div style="margin-top:16px"><h3 class="ed-section-title" style="margin-bottom:6px">近 30 天用量趋势</h3>${empUsageChart(usage.daily)}</div>`;

  // 员工级模型基线：可在这里直接改；团队/会话的覆盖不在这里显示，避免误以为被改掉
  html += `<div class="ed-model-card">
    <div class="ed-model-head"><h3 class="ed-section-title" style="margin:0">运行模型</h3><span class="ed-model-source" title="默认上下文下的生效结果">当前生效 ${esc(effSpec)} · ${esc(effSource)}</span></div>
    <div class="ed-model-row">
      <select id="edModelProvider" onchange="onEdModelProviderChange()">${edModelProviderOptions(curProvider)}</select>
      <select id="edModelSelect">${edModelOptions(curProvider, curModel)}</select>
      <button class="btn btn-sm primary" onclick="saveEdEmployeeModel()">${icon("save")}保存</button>
    </div>
    <div class="ed-model-note">${noConfigured ? "「模型与认证」里还没有已配置模型，请先去那里设置。" : "员工级基线；团队、子会话可逐级覆盖。改动只对下次派活生效，运行中的会话不变。"}</div>
  </div>`;

  html += `<div style="margin-top:20px"><h3 class="ed-section-title">身份与人格</h3><div class="td-desc">${esc(emp.systemPrompt || "（未设置岗位提示词）")}</div></div>`;
  html += `<div style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap">${icon("shield")}<span style="font-size:11.5px;color:var(--text-2)">文件系统 ${esc(emp.permissions?.filesystem || "-")} · 命令 ${esc(emp.permissions?.commands || "-")} · 网络 ${esc(emp.permissions?.network || "-")}</span></div>`;
  $("#edBody").innerHTML = html;
  $("#edModelProvider").value = curProvider;
  $("#edModelSelect").value = curModel;
  bindEmpUsageChart();
}

async function renderEdMemory() {
  const emp = currentEdEmployee;
  if (!emp) return;
  let items = [];
  try { items = await api(`/api/org/memory/${encodeURIComponent(emp.id)}`); } catch (e) { toast(e.message, "err"); }
  // 异步期间用户可能已切走 tab 或换了员工，避免旧结果覆盖新页面
  if (currentEdEmployee !== emp || currentEdTab !== "memory") return;
  const typeLabel = { identity: "身份", preference: "偏好", project: "项目", rule: "规则", feedback: "反馈" };
  const srcLabel = {
    manual: "手动添加", "auto:chat": "对话识别", "auto:approval": "审批记录",
    "auto:task": "任务验收提取", "auto:group": "群聊纠正", "auto:im": "IM 消息",
  };
  const pending = items.filter((m) => m.status === "pending");
  const active = items.filter((m) => m.status !== "pending");
  let html = "";
  if (pending.length) {
    html += `<div class="mem-pending-box"><h3 class="ed-section-title">待确认记忆（${pending.length} 条）· 采纳后才会注入执行上下文</h3>`;
    html += pending.map((m) => `<div class="mem-item mem-pending-item">
      <span class="mem-type">${esc(typeLabel[m.type] || m.type)}</span>
      <span class="mem-content">${esc(m.content)}${m.conflict ? `<span class="mem-conflict">与已有记忆冲突，请裁决</span>` : ""}<small class="mem-meta">${esc(srcLabel[m.source] || m.source || "自动识别")} · ${esc(fmtSessionTime(m.createdAt))}${m.rationale ? " · " + esc(m.rationale) : ""}</small>
        <span class="mem-edit" hidden><textarea rows="3">${esc(m.content)}</textarea><button class="btn btn-sm primary" onclick="acceptMemory('${esc(emp.id)}','${esc(m.id)}',this.closest('.mem-edit').querySelector('textarea').value)">保存并采纳</button></span>
      </span>
      <span class="mem-actions">
        <button class="btn btn-sm primary" onclick="acceptMemory('${esc(emp.id)}','${esc(m.id)}')">采纳</button>
        <button class="btn btn-sm" onclick="toggleMemEdit(this)">编辑</button>
        <button class="icon-btn" onclick="dismissMemory('${esc(emp.id)}','${esc(m.id)}')" title="忽略">${icon("x")}</button>
      </span>
    </div>`).join("");
    html += `</div>`;
  } else {
    html += `<div class="mem-hint">${icon("sparkle")}<span><b>自动沉淀已开启</b> · 暂无待确认记忆。对员工说「记住…」「以后都…」「别再…」，或任务人工验收后，候选会出现在这里；采纳后才会注入执行上下文。</span></div>`;
  }
  html += `<h3 class="ed-section-title"${pending.length ? ' style="margin-top:18px"' : ""}>长期记忆（${active.length} 条）· 执行任务时自动注入上下文</h3>`;
  html += active.map((m) => `<div class="mem-item"><span class="mem-type">${esc(typeLabel[m.type] || m.type)}</span><span class="mem-content">${esc(m.content)}${m.expiresAt && new Date(m.expiresAt).getTime() < Date.now() ? `<span class="mem-expired">已过期 · 不生效</span>` : ""}<small class="mem-meta">${esc(srcLabel[m.source] || m.source || "手动添加")} · ${esc(fmtSessionTime(m.createdAt || m.acceptedAt))}${m.rawContent && m.rawContent !== m.content ? ` · 原话：${esc(m.rawContent)}` : ""}</small></span><span class="mem-actions"><button class="icon-btn" onclick="cleanMemory('${esc(emp.id)}','${esc(m.id)}')" title="整理为规则句">${icon("sparkle")}</button><button class="icon-btn" onclick="deleteMemory('${esc(emp.id)}','${esc(m.id)}')" title="删除">${icon("trash")}</button></span></div>`).join("") || `<div class="board-empty">暂无记忆。添加一条让员工记住你或项目的长期信息。</div>`;
  html += `<div class="mem-add"><select id="newMemType"><option value="rule">规则</option><option value="identity">身份</option><option value="preference">偏好</option><option value="project">项目</option><option value="feedback">反馈</option></select><input id="newMemContent" placeholder="例如：这个项目的 API 都要带 JWT 校验"><button class="btn primary btn-sm" onclick="addMemory()">${icon("plus")}添加</button></div>`;
  $("#edBody").innerHTML = html;
}

/** 展开/收起候选的内联编辑框 */
function toggleMemEdit(btn) {
  const box = btn.closest(".mem-item")?.querySelector(".mem-edit");
  if (!box) return;
  box.hidden = !box.hidden;
  if (!box.hidden) box.querySelector("textarea")?.focus();
}

/** 采纳候选：可传编辑后的内容；采纳后才进入执行上下文 */
async function acceptMemory(empId, memId, content) {
  const body = { unlocked: true, mode: "accept", memId };
  if (content && content.trim()) body.content = content.trim().slice(0, 4000);
  try {
    await api(`/api/org/memory/${encodeURIComponent(empId)}`, { method: "POST", body: JSON.stringify(body) });
    toast("已加入长期记忆", "ok"); renderEdMemory(); refreshMemoryCenter();
  } catch (e) { toast(e.message, "err"); }
}

async function dismissMemory(empId, memId) {
  try {
    await api(`/api/org/memory/${encodeURIComponent(empId)}`, { method: "POST", body: JSON.stringify({ unlocked: true, mode: "dismiss", memId }) });
    toast("候选已忽略", "ok"); renderEdMemory(); refreshMemoryCenter();
  } catch (e) { toast(e.message, "err"); }
}

async function addMemory() {
  const content = $("#newMemContent")?.value.trim();
  if (!content) { toast("请输入记忆内容", "err"); return; }
  try {
    await api(`/api/org/memory/${encodeURIComponent(currentEdEmployee.id)}`, { method: "POST", body: JSON.stringify({ unlocked: true, type: $("#newMemType").value, content }) });
    toast("记忆已添加", "ok"); renderEdMemory(); refreshMemoryCenter();
  } catch (e) { toast(e.message, "err"); }
}
/** 把已生效的口语记忆就地整理成规则句（原话保留在条目里） */
async function cleanMemory(empId, memId) {
  try {
    const r = await api(`/api/org/memory/${encodeURIComponent(empId)}`, { method: "POST", body: JSON.stringify({ unlocked: true, mode: "clean", memId }) });
    toast(r.changed ? "已整理为规则句" : "内容已规范，无需整理", "ok"); renderEdMemory(); refreshMemoryCenter();
  } catch (e) { toast(e.message, "err"); }
}

async function deleteMemory(empId, memId) {
  try {
    await api(`/api/org/memory/${encodeURIComponent(empId)}`, { method: "DELETE", body: JSON.stringify({ unlocked: true, memId }) });
    toast("记忆已删除", "ok"); renderEdMemory(); refreshMemoryCenter();
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 全局记忆中心 ----------
const MEM_SRC_LABEL = {
  manual: "手动添加", "auto:chat": "对话识别", "auto:approval": "审批记录",
  "auto:task": "任务验收提取", "auto:group": "群聊纠正", "auto:im": "IM 消息",
};
let memCenterData = null;
let memCenterFilter = "all";

async function loadMemoryCenter() {
  const body = $("#memCenterBody");
  if (body) body.innerHTML = `<div class="skeleton-line" style="margin:18px"></div>`;
  try {
    memCenterData = await api("/api/org/memory/all");
    memoryPendingCount = Number(memCenterData.pending) || 0;
    refreshMemoryBadge();
    renderMemoryStats();
    renderMemoryFilters();
    renderMemoryCenter();
  } catch (e) {
    if (body) body.innerHTML = `<div class="board-empty">加载失败：${esc(e.message)}</div>`;
  }
}
function refreshMemoryCenter() {
  if ($("#view-memoryCenter")?.classList.contains("active")) loadMemoryCenter();
}
function renderMemoryStats() {
  const d = memCenterData;
  const el = $("#memStats");
  if (!el || !d) return;
  const cards = [
    { label: "全部记忆", value: d.total, sub: `覆盖 ${d.groups.filter((g) => g.items.length).length} 名员工`, cls: "" },
    { label: "待确认", value: d.pending, sub: "采纳后才生效", cls: "warn" },
    { label: "生效中", value: d.active, sub: "已注入执行上下文", cls: "ok" },
    { label: "已过期", value: d.expired, sub: "保留但不生效", cls: "muted" },
  ];
  el.innerHTML = cards.map((c) => `<div class="mem-stat ${c.cls}"><div class="mem-stat-val">${c.value}</div><div class="mem-stat-label">${esc(c.label)}</div><div class="mem-stat-sub">${esc(c.sub)}</div></div>`).join("");
}
function renderMemoryFilters() {
  const el = $("#memFilters");
  if (!el || !memCenterData) return;
  const d = memCenterData;
  const opts = [
    ["all", `全部 ${d.total}`], ["pending", `待确认 ${d.pending}`],
    ["active", `生效中 ${d.active}`], ["conflict", `冲突 ${d.conflict}`], ["expired", `已过期 ${d.expired}`],
  ];
  el.innerHTML = opts.map(([k, label]) => `<button class="filter-chip ${memCenterFilter === k ? "active" : ""}" onclick="memCenterFilter='${k}';renderMemoryCenter()">${esc(label)}</button>`).join("");
}
function renderMemoryCenter() {
  const body = $("#memCenterBody");
  if (!body || !memCenterData) return;
  const q = ($("#memSearch")?.value || "").trim().toLowerCase();
  const typeLabel = { identity: "身份", preference: "偏好", project: "项目", rule: "规则", feedback: "反馈" };
  const rows = [];
  for (const g of memCenterData.groups) {
    for (const m of g.items) {
      const pending = m.status === "pending";
      const expired = m.expired;
      if (memCenterFilter === "pending" && !pending) continue;
      if (memCenterFilter === "active" && !m.effective) continue;
      if (memCenterFilter === "conflict" && !m.conflict) continue;
      if (memCenterFilter === "expired" && !expired) continue;
      const hay = [m.content, m.rawContent, g.employeeName, g.role, m.source, typeLabel[m.type] || m.type].join(" ").toLowerCase();
      if (q && !hay.includes(q)) continue;
      rows.push({ g, m, pending, expired });
    }
  }
  rows.sort((a, b) => {
    const rank = (r) => r.pending ? 0 : r.expired ? 2 : 1;
    return rank(a) - rank(b) || String(b.m.createdAt || "").localeCompare(String(a.m.createdAt || ""));
  });
  const countEl = $("#memCount");
  if (countEl) countEl.textContent = `${rows.length} 条`;
  if (!rows.length) {
    body.innerHTML = `<div class="board-empty">没有符合条件的记忆。${memCenterFilter === "pending" ? "目前没有待确认候选，员工记忆都是你手动添加的。" : ""}</div>`;
    return;
  }
  body.innerHTML = rows.map(({ g, m, pending, expired }) => {
    const status = pending ? `<span class="mem-status pending">待确认</span>` : expired ? `<span class="mem-status expired">已过期</span>` : `<span class="mem-status active">生效中</span>`;
    const conflict = m.conflict ? `<span class="mem-status conflict">冲突</span>` : "";
    const empId = esc(g.employeeId);
    const memId = esc(m.id);
    const actions = pending
      ? `<button class="btn btn-sm primary" onclick="acceptMemory('${empId}','${memId}')">采纳</button><button class="btn btn-sm" onclick="dismissMemory('${empId}','${memId}')">忽略</button>`
      : `<button class="icon-btn" onclick="cleanMemory('${empId}','${memId}')" title="整理为规则句">${icon("sparkle")}</button>`;
    const meta = `${esc(MEM_SRC_LABEL[m.source] || m.source || "手动")} · ${esc(fmtSessionTime(m.createdAt || m.acceptedAt))}${m.rawContent && m.rawContent !== m.content ? ` · 原话：${esc(m.rawContent)}` : ""}`;
    const typeOpts = Object.entries(typeLabel).map(([k, v]) => `<option value="${k}"${m.type === k ? " selected" : ""}>${v}</option>`).join("");
    const editor = `<div class="mem-row-edit hidden">
      <textarea rows="2" title="记忆内容">${esc(m.content)}</textarea>
      <select title="记忆类型">${typeOpts}</select>
      <button class="btn primary btn-sm" onclick="memCenterSave('${empId}','${memId}',this)">保存</button>
      <button class="btn btn-sm" onclick="memCenterCancel(this)">取消</button>
    </div>`;
    return `<div class="mc-center-row ${pending ? "is-pending" : ""}">
      <div class="mem-row-head">
        <span class="mem-emp">${esc(g.employeeName || g.employeeId)}</span>
        <span class="mem-type">${esc(typeLabel[m.type] || m.type)}</span>
        ${status}${conflict}
        <span class="mem-row-actions"><button class="icon-btn" onclick="memCenterEdit(this)" title="编辑">${icon("edit")}</button>${actions}<button class="icon-btn" onclick="deleteMemory('${empId}','${memId}')" title="删除">${icon("trash")}</button></span>
      </div>
      <div class="mem-row-content">${esc(m.content)}</div>
      ${editor}
      <div class="mem-row-meta">${meta}</div>
    </div>`;
  }).join("");
}

/** 记忆中心：就地展开/收起编辑框 */
function memCenterEdit(btn) {
  const row = btn.closest(".mc-center-row");
  const box = row?.querySelector(".mem-row-edit");
  if (!box) return;
  const open = box.classList.contains("hidden");
  box.classList.toggle("hidden", !open);
  row.classList.toggle("editing", open);
  if (open) box.querySelector("textarea")?.focus();
}
function memCenterCancel(btn) {
  const row = btn.closest(".mc-center-row");
  row?.querySelector(".mem-row-edit")?.classList.add("hidden");
  row?.classList.remove("editing");
}
/** 保存手动编辑：生效中的记忆改完立即生效，待确认候选仍保持 pending */
async function memCenterSave(empId, memId, btn) {
  const box = btn.closest(".mem-row-edit");
  const content = box?.querySelector("textarea")?.value.trim();
  const type = box?.querySelector("select")?.value || "rule";
  if (!content) { toast("请输入记忆内容", "err"); return; }
  try {
    await api(`/api/org/memory/${encodeURIComponent(empId)}`, {
      method: "POST",
      body: JSON.stringify({ unlocked: true, mode: "edit", memId, content, type }),
    });
    toast("记忆已更新", "ok");
    await loadMemoryCenter();
  } catch (e) { toast(e.message, "err"); }
}

async function renderEdSkills() {
  const emp = currentEdEmployee;
  // 解析继承关系（部门 / 团队 / 个人）
  let resolved = null;
  try {
    const data = await api("/api/org/skills-resolve");
    resolved = (data.employees || []).find((x) => x.id === emp.id) || null;
  } catch {}
  const inherited = resolved?.inheritedSkills || [];
  const teamSkills = resolved?.teamSkills || [];
  const own = emp.skills || [];
  const allSkills = new Set([...inherited, ...teamSkills, ...own]);

  let html = `<div class="notice small"><span class="notice-icon">${icon("info")}</span><div><strong>技能继承</strong><p>员工自动继承所属部门的技能；部门/团队/个人配置里可用 <code>@包名</code> 整包套用，展开后重复自动去重。在群聊/SOP 场景还会叠加团队专属技能。</p></div></div>`;

  // 继承层（只读）——展示包引用来源
  const deptRefs = (resolved?.inheritedRefs || []).filter((s) => String(s).startsWith("@"));
  const ownRefs = (resolved?.ownRefs || []).filter((s) => String(s).startsWith("@"));
  html += `<h3 class="ed-section-title" style="margin-top:18px">继承的技能（无需单独配置）</h3>`;
  if (deptRefs.length || ownRefs.length) {
    html += `<div class="ed-ref-line">技能包引用：${[...deptRefs, ...ownRefs].map((r) => `<code class="bundle-ref">${esc(r)}</code>`).join(" ")}（已展开为下方技能）</div>`;
  }
  const inheritedHtml = [
    ...inherited.map((s) => `<span class="skill-chip inherited" title="继承自部门：${esc(resolved?.departmentName || "")}">${icon("building")}${esc(s)}<small>部门</small></span>`),
    ...teamSkills.map((s) => `<span class="skill-chip inherited" title="继承自团队">${icon("users")}${esc(s)}<small>团队</small></span>`),
  ].join("");
  html += inheritedHtml || `<div class="board-empty">所属部门/团队暂无继承技能</div>`;

  // 个人专属层（可增删）
  html += `<h3 class="ed-section-title" style="margin-top:22px">个人专属技能（${own.length}）· 点击可卸载</h3>`;
  html += own.length ? own.map((s) => `<button class="skill-chip own" onclick="toggleSkill('${esc(s)}')" title="点击卸载个人技能">${icon("wand")}${esc(s)}${icon("x")}</button>`).join("")
    : `<div class="board-empty">无个人专属技能，点击下方技能库挂载</div>`;

  // 技能库（挂载个人技能）
  html += `<h3 class="ed-section-title" style="margin-top:24px">可用技能库 · 点击挂载为个人技能</h3>`;
  try {
    const resources = await api("/api/resources");
    const skills = resources.filter((r) => r.type === "skill");
    html += skills.length ? skills.map((s) => {
      const name = s.name || s.pattern || "";
      const on = own.includes(name);
      const fromInherit = allSkills.has(name) && !on;
      return `<button class="skill-chip" style="opacity:${on ? 1 : (fromInherit ? .7 : .55)};cursor:pointer" onclick="toggleSkill('${esc(name)}')" title="${fromInherit ? "已由部门/团队继承，无需重复挂载" : ""}">${icon(on ? "check" : "plus")}${esc(name)}${fromInherit ? `<small>已继承</small>` : ""}</button>`;
    }).join("") : `<div class="board-empty">项目与用户目录下暂无技能。可在 Pi 里安装后刷新。</div>`;
  } catch {}

  // 工作流（只读展示）
  const flows = resolved?.workflows || [];
  html += `<h3 class="ed-section-title" style="margin-top:24px">可用工作流（部门/团队继承）</h3>`;
  html += flows.length ? flows.map((f) => `<span class="skill-chip inherited" title="继承自部门/团队的工作流">${icon("layers")}${esc(f)}</span>`).join("")
    : `<div class="board-empty">部门/团队暂无工作流配置</div>`;

  $("#edBody").innerHTML = html;
}
async function toggleSkill(name) {
  const emp = currentEdEmployee;
  const cur = [...(emp.skills || [])];
  const i = cur.indexOf(name);
  if (i >= 0) cur.splice(i, 1); else cur.push(name);
  try {
    const r = await api(`/api/org/employees/${encodeURIComponent(emp.id)}`, { method: "PUT", body: JSON.stringify({ unlocked: true, skills: cur }) });
    currentEdEmployee = r.employee; empById(emp.id) && Object.assign(empById(emp.id), r.employee);
    toast(i >= 0 ? "技能已卸载" : "技能已挂载", "ok"); renderEdSkills();
  } catch (e) { toast(e.message, "err"); }
}

async function renderEdPermissions() {
  const emp = currentEdEmployee;
  const p = emp.permissions || {};
  const fsOpts = [["none", "无访问"], ["read-only", "只读"], ["workspace-write", "工作区可写"]];
  const cmdOpts = [["deny", "禁止"], ["allowlist", "白名单"], ["full", "完全允许"]];
  const netOpts = [["deny", "禁止"], ["review", "需审批"], ["allow", "允许"]];
  const sel = (id, label, opts, val) => `<div class="perm-row"><label>${label}</label><select id="${id}">${opts.map(([v, l]) => `<option value="${v}" ${val === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>`;
  let html = `<h3 class="ed-section-title">权限红线 · 决定员工能碰什么、哪些事必须请示</h3>`;
  html += `<div class="perm-grid">${sel("permFs", "文件系统", fsOpts, p.filesystem)}${sel("permCmd", "命令执行", cmdOpts, p.commands)}${sel("permNet", "网络访问", netOpts, p.network)}</div>`;
  html += `<div class="form-grid-2" style="margin-top:16px"><div class="form-row"><label>单任务 Token 上限（0=不限）</label><input id="permMaxTokens" type="number" min="0" value="${p.budget?.maxTokensPerTask || 0}"></div><div class="form-row"><label>单日费用上限 USD（0=不限）</label><input id="permMaxCost" type="number" min="0" step="0.01" value="${p.budget?.maxCostPerDay || 0}"></div></div>`;
  html += `<div style="margin-top:18px;display:flex;gap:8px"><button class="btn primary" onclick="savePermissions()">${icon("save")}保存权限</button></div>`;
  html += `<div class="notice small" style="margin-top:20px"><span class="notice-icon">${icon("info")}</span><div><strong>提示</strong><p>权限写入员工人格提示词，员工执行时会遵守。高风险操作（删除、外发、生产变更）建议在对话中保留人工确认。</p></div></div>`;
  $("#edBody").innerHTML = html;
}
async function savePermissions() {
  const permissions = {
    filesystem: $("#permFs").value, commands: $("#permCmd").value, network: $("#permNet").value,
    budget: { maxTokensPerTask: Number($("#permMaxTokens").value) || 0, maxCostPerDay: Number($("#permMaxCost").value) || 0 },
  };
  try {
    const r = await api(`/api/org/employees/${encodeURIComponent(currentEdEmployee.id)}`, { method: "PUT", body: JSON.stringify({ unlocked: true, permissions }) });
    currentEdEmployee = r.employee; toast("权限已保存并写入人格提示词", "ok");
  } catch (e) { toast(e.message, "err"); }
}

function renderEdTasks() {
  const emp = currentEdEmployee;
  const myTasks = (companyData?.tasks || []).filter((t) => t.assignee === emp.id);
  let html = `<h3 class="ed-section-title">${emp.name} 的任务（${myTasks.length}）</h3>`;
  html += myTasks.length ? myTasks.map((t) => `<div class="task-card" style="margin-bottom:8px" onclick="viewTask('${esc(t.id)}')"><div class="task-card-top"><span class="prio ${t.priority}">${esc(t.priority)}</span><span class="badge">${taskStatusLabel(t.status)}</span></div><h4>${esc(t.title)}</h4><div class="t-assignee">${icon("clock")}${esc((t.createdAt || "").slice(0, 10))}</div></div>`).join("") : `<div class="board-empty">还没有任务。去任务看板派活。</div>`;
  $("#edBody").innerHTML = html;
}

// 员工对话（复用 Pi RPC + SSE，与会话中心一致）
let edES = null, edStreaming = false, edStreamEl = null;
function stopEdChat() { if (edES) { edES.close(); edES = null; } }
async function renderEdChat() {
  const emp = currentEdEmployee;
  const ws = `org/workspaces/${emp.id}`;
  // 找到或建立该员工的对话会话
  let file = "";
  try {
    const sessions = await api("/api/sessions");
    const hit = (sessions.sessions || sessions || []).find((s) => (s.name || "").includes(`与${emp.name}对话`) || (s.cwd || "").includes(ws));
    file = hit?.file || "";
  } catch {}
  if (!file) {
    try {
      const r = await api(`/api/org/employees/${encodeURIComponent(emp.id)}/chat`, { method: "POST", body: JSON.stringify({ unlocked: true }) });
      file = r.file;
    } catch (e) { $("#edBody").innerHTML = `<div class="board-empty">无法创建对话：${esc(e.message)}</div>`; return; }
  }
  $("#edBody").innerHTML = `<div class="ed-chat"><div class="ed-chat-stream" id="edChatStream"><div class="chat-welcome">${icon("sparkle")}<p>与 ${esc(emp.name)} 对话</p></div></div><div class="ed-chat-input"><input id="edChatInput" placeholder="给 ${esc(emp.name)} 派活或提问…" onkeydown="if(event.key==='Enter')edSend()"><button class="btn primary" onclick="edSend()">${icon("zap")}发送</button></div></div>`;
  stopEdChat();
  // 反向兜底：会话中心若正连着同一文件，先关掉，避免员工工作台对话时同 file 两条 SSE 导致消息翻倍
  if (chatFile === file && chatES) { try { chatES.close(); } catch {} chatES = null; chatFile = null; }
  edES = new EventSource(`/api/chat/stream?file=${encodeURIComponent(file)}`);
  edES.addEventListener("user_echo", (e) => { const d = JSON.parse(e.data); edAppend("user", d.text); });
  edES.addEventListener("delta", (e) => {
    const d = JSON.parse(e.data);
    if (!edStreamEl) { edStreamEl = edAppend("assistant", ""); }
    edStreamEl.textContent += d.text || "";
    const box = $("#edChatStream"); if (box) box.scrollTop = box.scrollHeight;
  });
  edES.addEventListener("message_end", () => { edStreamEl = null; });
  edES.addEventListener("run_end", () => { edStreamEl = null; });
}
function edAppend(role, text) {
  const box = $("#edChatStream"); if (!box) return null;
  const welcome = box.querySelector(".chat-welcome"); if (welcome) welcome.remove();
  const el = document.createElement("div");
  el.className = `msg-card from-${role === "user" ? "human" : "agent"}`;
  el.innerHTML = `<div class="msg-head"><span>${role === "user" ? "你" : esc(currentEdEmployee?.name || "员工")}</span></div><div class="msg-body"></div>`;
  el.querySelector(".msg-body").textContent = text;
  box.appendChild(el); box.scrollTop = box.scrollHeight;
  return el.querySelector(".msg-body");
}
async function edSend() {
  const input = $("#edChatInput"); const text = input?.value.trim();
  if (!text) return;
  input.value = "";
  try {
    // 复用会话中心发送：需要会话文件路径，从当前 SSE 的 file 拿
    const file = edES?.url?.split("file=")[1];
    await api("/api/chat/send", { method: "POST", body: JSON.stringify({ unlocked: true, file: decodeURIComponent(file), message: text }) });
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 分层模型：成员模型覆盖矩阵（团队级 / 会话级通用）----------
/** 下拉选项：空值表示不覆盖，沿用下一层配置 */
function moModelOptions(selected = "") {
  const opts = [`<option value="">跟随下层（不覆盖）</option>`];
  let hasSelected = false;
  for (const p of (configuredModels.providers || [])) {
    const items = (p.models || []).map((m) => {
      const v = `${p.id}|${m.id}`;
      if (v === selected) hasSelected = true;
      return `<option value="${esc(v)}" ${v === selected ? "selected" : ""}>${esc(p.label || p.id)} · ${esc(m.name || m.id)}</option>`;
    }).join("");
    if (items) opts.push(`<optgroup label="${esc(p.label || p.id)}">${items}</optgroup>`);
  }
  // 已保存但当前未配置的模型：保留原值，避免一打开就静默丢配置
  if (selected && !hasSelected) opts.push(`<option value="${esc(selected)}" selected>${esc(selected)}（旧配置）</option>`);
  if (!configuredModels.providers?.length) opts.push(`<option value="" disabled>请先在「模型与认证」配置模型</option>`);
  return opts.join("");
}

/**
 * 渲染成员模型矩阵。
 * overrides: { empId: "provider|modelId" }
 * opts.showSource=true 时额外展示「当前生效模型及来源」，由后端逐人按 会话>团队>员工>默认 解析。
 */
async function renderModelOverrideMatrix(sel, overrides = {}, opts = {}) {
  const box = $(sel);
  if (!box) return;
  box.classList.add("mo-matrix");
  box.classList.toggle("with-source", !!opts.showSource);
  await ensureConfiguredModels();
  if (!companyData) await loadCompany();
  const emps = companyData?.employees || [];
  const members = new Set(opts.members || []);
  let resolved = {};
  if (opts.showSource && emps.length) {
    try {
      const list = await Promise.all(emps.map(async (e) => {
        const qs = new URLSearchParams({
          employeeId: e.id, groupId: opts.groupId || "", chatId: opts.chatId || "",
        });
        return [e.id, await api(`/api/org/model-resolve?${qs}`)];
      }));
      resolved = Object.fromEntries(list);
    } catch {}
  }
  const head = `<div class="mo-head"><span>成员</span><span>模型覆盖</span>${opts.showSource ? "<span>当前生效</span>" : ""}</div>`;
  const rows = emps.map((e) => {
    const spec = overrides[e.id] || "";
    const r = resolved[e.id];
    const src = !r ? "—" : `${r.spec ? `${r.provider}/${r.id}` : "Pi 默认"} · ${r.sourceLabel || "默认"}`;
    const chain = r?.chain?.filter((x) => x.spec).map((x) => x.label).join(" › ") || "未配置任何模型，使用 Pi 启动默认";
    return `<div class="mo-row ${members.has(e.id) ? "" : "mo-outside"}" data-emp="${esc(e.id)}">
      <span class="mo-name" title="${esc(e.id)}">${esc(e.name || e.id)}${members.has(e.id) ? "" : " <em>非成员</em>"}</span>
      <select class="mo-select" data-emp="${esc(e.id)}" aria-label="${esc(e.name || e.id)} 的模型覆盖">${moModelOptions(spec)}</select>
      ${opts.showSource ? `<span class="mo-source" title="${esc(chain)}">${esc(src)}</span>` : ""}
    </div>`;
  }).join("");
  box.innerHTML = emps.length ? head + rows : `<div class="mo-empty">还没有员工，请先到「员工管理」创建</div>`;
}
function collectModelOverrides(sel) {
  const out = {};
  $$(sel + " select.mo-select").forEach((el) => { if (el.value) out[el.dataset.emp] = el.value; });
  return out;
}

// ---------- 团队 Group ----------
async function loadGroups() {
  await loadCompany();
  const groups = companyData.groups || [];
  const grid = $("#groupGrid");
  if (!groups.length) { grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1"><div class="empty-illustration">${icon("briefcase")}</div><h3>还没有团队</h3><p>把职责互补的员工组成团队，一起承接复杂任务</p><button class="btn primary" onclick="openGroupModal()">${icon("plus")}新建团队</button></div>`; return; }
  grid.innerHTML = groups.map((g) => {
    const members = (g.members || []).map((m) => `<span class="g-member ${m === g.leader ? "leader" : ""}">${icon(m === g.leader ? "sparkle" : "users")}${esc(empName(m))}${m === g.leader ? " · Leader" : ""}</span>`).join("");
    return `<div class="group-card"><div class="group-card-head"><div class="group-card-icon">${icon("briefcase")}</div><div><h3>${esc(g.name)}</h3><div class="g-desc">${esc(g.description || "暂无职责说明")}</div></div></div><div class="group-members">${members || `<span class="board-empty">暂无成员</span>`}</div><div class="group-card-foot"><button class="btn btn-sm primary" onclick="openGroupChat('${esc(g.id)}')">${icon("users")}进群聊</button><button class="btn btn-sm" onclick="openGroupModal('${esc(g.id)}')">${icon("sliders")}编辑</button><button class="btn btn-sm" onclick="openGroupTask('${esc(g.id)}')">${icon("list")}派活</button><button class="btn btn-sm danger" onclick="deleteGroup('${esc(g.id)}')">${icon("trash")}删除</button></div></div>`;
  }).join("");
}
async function openGroupModal(id = "") {
  const g = (companyData?.groups || []).find((x) => x.id === id);
  $("#groupId").value = g?.id || "";
  $("#groupModalTitle").textContent = g ? "编辑团队" : "新建团队";
  const sub = $("#groupModalSub");
  if (sub) sub.textContent = g ? `${g.name} · 修改后立即影响群聊与派活` : "把互补的员工组成一个协作团队";
  gmSwitchTab("basic");
  $("#groupName").value = g?.name || "";
  $("#groupDesc").value = g?.description || "";
  const emps = companyData?.employees || [];
  $("#groupLeader").innerHTML = `<option value="">不指定</option>` + emps.map((e) => `<option value="${esc(e.id)}" ${g?.leader === e.id ? "selected" : ""}>${esc(e.name)}</option>`).join("");
  const selectedMembers = new Set(g?.members || []);
  $("#groupMembers").innerHTML = emps.length ? emps.map((e) => {
    const checked = selectedMembers.has(e.id);
    return `<label class="member-check ${checked ? "checked" : ""}">
      <input type="checkbox" value="${esc(e.id)}" ${checked ? "checked" : ""} onchange="this.parentElement.classList.toggle('checked',this.checked);gmUpdateMemberCount()">
      <span class="mc-avatar">${esc(String(e.name || "?").slice(0, 1).toUpperCase())}</span>
      <span class="mc-meta"><b>${esc(e.name || e.id)}</b><small>${esc(roleLabel(e.role) || e.role || "员工")}</small></span>
      <svg class="icon mc-check"><use href="#i-check"/></svg>
    </label>`;
  }).join("") : `<div class="member-check-empty">还没有员工，可先在「员工管理」创建</div>`;
  $("#groupModal").classList.remove("hidden");
  gmUpdateMemberCount();
  await Promise.all([
    renderChipPicker("#gm-skills", g?.skills || [], "skills"),
    renderChipPicker("#gm-workflows", g?.workflows || [], "workflows"),
    renderModelOverrideMatrix("#gm-modelOverrides", g?.modelOverrides || {}, { members: g?.members || [] }),
  ]);
}
function closeGroupModal() { $("#groupModal").classList.add("hidden"); }
/** 团队编辑弹窗分页：只切显示，全部表单留在 DOM 里，提交逻辑不变 */
function gmSwitchTab(name) {
  const modal = $("#groupModal");
  if (!modal) return;
  $$(".gm-tab", modal).forEach((b) => b.classList.toggle("active", b.dataset.pane === name));
  $$(".gm-pane", modal).forEach((p) => p.classList.toggle("active", p.id === `gmPane${name[0].toUpperCase()}${name.slice(1)}`));
}
function gmUpdateMemberCount() {
  const el = $("#gmMemberCount");
  if (!el) return;
  const n = $$("#groupMembers input[type=checkbox]:checked").length;
  el.textContent = n ? String(n) : "";
}
function toggleAllGroupMembers(checked) {
  $$("#groupMembers input[type=checkbox]").forEach((el) => {
    el.checked = !!checked;
    el.parentElement?.classList.toggle("checked", !!checked);
  });
  gmUpdateMemberCount();
}
async function submitGroup() {
  const members = $$("#groupMembers input[type=checkbox]:checked").map((el) => el.value);
  const payload = {
    unlocked: true, id: $("#groupId").value || undefined,
    name: $("#groupName").value.trim(), description: $("#groupDesc").value,
    leader: $("#groupLeader").value, members,
    modelOverrides: collectModelOverrides("#gm-modelOverrides"),
    skills: pickedChips("#gm-skills"), workflows: pickedChips("#gm-workflows"),
  };
  if (!payload.name) { toast("请填写团队名称", "err"); return; }
  try {
    await api("/api/org/groups", { method: "POST", body: JSON.stringify(payload) });
    toast("团队已保存", "ok"); closeGroupModal(); loadGroups();
    refreshGroupViews(payload.id).catch(() => {});
  } catch (e) { toast(e.message, "err"); }
}
async function deleteGroup(id) {
  if (!(await appConfirm({
    title: "删除团队", subtitle: "任务不受影响",
    message: "确定删除这个团队吗？",
    detail: "团队下的任务与员工会保留，仅移除团队分组。",
    okText: "确认删除", icon: "briefcase",
  }))) return;
  try { await api(`/api/org/groups/${encodeURIComponent(id)}/delete`, { method: "POST", body: JSON.stringify({ unlocked: true }) }); toast("团队已删除", "ok"); loadGroups(); }
  catch (e) { toast(e.message, "err"); }
}
function openGroupTask(groupId) { openTaskModal(); $("#taskGroup").value = groupId; }

// ---------- 群信息：查看 / 编辑 ----------
let groupInfoId = "";
/** 从当前群聊头部打开群信息；与弹层/会话中心宿主无关 */
async function openGroupInfo() {
  const gid = gcState.groupId;
  if (!gid) { toast("请先打开一个群聊", "err"); return; }
  groupInfoId = gid;
  $("#groupInfoModal")?.classList.remove("hidden");
  await renderGroupInfo();
}
function closeGroupInfo() { $("#groupInfoModal")?.classList.add("hidden"); }
/** 群信息里点「设置本会话成员模型」：关掉本弹窗，打开会话级模型弹窗 */
async function openChatModelFromInfo() {
  closeGroupInfo();
  await openChatModelModal();
}
function editGroupFromInfo() {
  const gid = groupInfoId || gcState.groupId;
  closeGroupInfo();
  if (gid) openGroupModal(gid);
}
/** 编辑保存后同步缓存与当前视图，避免头部/信息卡还显示旧资料 */
async function refreshGroupViews(gid) {
  try {
    await loadCompany();
    groupsCache = companyData?.groups || [];
    if ($("#groupInfoModal") && !$("#groupInfoModal").classList.contains("hidden") && groupInfoId === gid) await renderGroupInfo();
    if (gcState.groupId === gid) {
      const g = groupsCache.find((x) => x.id === gid);
      if (g) {
        if ($("#gcTitle")) $("#gcTitle").textContent = `${g.name} · ${gcState.chatId === MAIN_CHAT_ID ? "群聊" : groupChatName(gid, gcState.chatId)}`;
        if ($("#gcMeta")) $("#gcMeta").textContent = `${[...new Set([...(g.members || []), g.leader].filter(Boolean))].length} 名成员 · ${g.description || "团队群聊"}`;
      }
    }
    if ($("#view-sessions")?.classList.contains("active")) loadSessions().catch(() => {});
  } catch {}
}
async function renderGroupInfo() {
  const box = $("#giBody");
  if (!box || !groupInfoId) return;
  try { await loadCompany(); groupsCache = companyData?.groups || []; } catch {}
  const g = groupsCache.find((x) => x.id === groupInfoId);
  if (!g) { box.innerHTML = `<div class="board-empty">团队已不存在</div>`; return; }
  const memberIds = [...new Set([...(g.members || []), g.leader].filter(Boolean))];
  const skills = g.skills || [], workflows = g.workflows || [], overrides = g.modelOverrides || {};
  const chatN = (groupChatsCache || []).filter((c) => c.groupId === g.id).length;
  const stat = (label, value) => `<div class="gi-stat"><span>${esc(label)}</span><b>${esc(value)}</b></div>`;
  const roleOf = (emp) => (companyData?.roles || []).find((r) => r.id === emp.role)?.label || emp.role || "员工";
  // 当前会话下每个成员的生效模型（会话 > 团队 > 员工 > 默认），只读展示
  const resolved = {};
  if (memberIds.length) {
    await Promise.all(memberIds.map(async (id) => {
      try {
        const qs = new URLSearchParams({ employeeId: id, groupId: g.id, chatId: gcState.chatId || MAIN_CHAT_ID });
        resolved[id] = await api(`/api/org/model-resolve?${qs}`);
      } catch {}
    }));
  }
  const modelLabel = (r) => !r ? "—" : (r.spec ? `${r.provider}/${r.id}` : "Pi 默认");
  const modelSrc = (r) => !r ? "" : (r.sourceLabel || "默认");
  const members = memberIds.map((id) => {
    const emp = empById(id), name = emp?.name || id;
    const r = resolved[id];
    const chain = r?.chain?.filter((x) => x.spec).map((x) => x.label).join(" › ") || "未配置任何模型，使用 Pi 启动默认";
    return `<div class="gi-member ${id === g.leader ? "leader" : ""}"><span class="gi-av">${esc(String(name).slice(0, 1).toUpperCase())}</span><div class="gi-member-meta"><b>${esc(name)}</b><small>${esc(emp ? roleOf(emp) : "未知员工")}${id === g.leader ? " · Leader" : ""}</small><small class="gi-member-model" title="${esc(chain)}"><svg class="icon"><use href="#i-sliders"/></svg>${esc(modelLabel(r))}<em> · ${esc(modelSrc(r))}</em></small></div></div>`;
  }).join("");
  const chatOverrideN = (() => {
    try { return Object.keys((groupChatsCache || []).find((c) => c.groupId === g.id && c.id === (gcState.chatId || MAIN_CHAT_ID))?.modelOverrides || {}).length; }
    catch { return 0; }
  })();
  const chips = (list, empty) => list.length ? list.map((x) => `<span class="gi-chip">${esc(x)}</span>`).join("") : `<span class="gi-empty">${esc(empty)}</span>`;
  box.innerHTML = `
    <div class="gi-hero"><span class="gi-hero-icon">${icon("briefcase")}</span>
      <div class="gi-hero-main"><h3>${esc(g.name || g.id)}</h3><p>${esc(g.description || "暂无职责说明")}</p></div>
      <span class="gi-hero-badge">${chatN} 条群聊会话</span>
    </div>
    <div class="gi-stats">${stat("成员", `${memberIds.length} 人`)}${stat("Leader", g.leader ? empName(g.leader) : "未指派")}${stat("技能", `${skills.length} 项`)}${stat("工作流", `${workflows.length} 个`)}</div>
    <div class="gi-section"><div class="gi-sec-head"><b>成员</b><span>${memberIds.length} 人 · 团队级 ${Object.keys(overrides).length} 人覆盖</span></div><div class="gi-members">${members || `<div class="gi-empty">暂无成员</div>`}</div></div>
    <div class="gi-section"><div class="gi-sec-head"><b>成员模型 · 本会话</b><span>${chatOverrideN ? `本会话已覆盖 ${chatOverrideN} 人` : "沿用团队 / 员工配置"}</span></div>
      <div class="gi-model-note"><svg class="icon"><use href="#i-info"/></svg>上面每个成员卡片里显示的就是本会话当前生效的模型与来源。在此修改只作用于这个群聊会话，不影响组织里的员工设置。</div>
      <button class="btn btn-sm gi-model-btn" onclick="openChatModelFromInfo()"><svg class="icon"><use href="#i-sliders"/></svg>设置本会话成员模型</button>
    </div>
    <div class="gi-section"><div class="gi-sec-head"><b>能力配置</b><span>仅在群聊 / SOP 场景生效</span></div>
      <div class="gi-kv"><span>团队专属技能</span><div class="gi-chips">${chips(skills, "未配置")}</div></div>
      <div class="gi-kv"><span>团队工作流</span><div class="gi-chips">${chips(workflows, "未配置")}</div></div>
    </div>`;
}

// ---------- 团队群聊（群模式）----------
/** 把群聊卡片挂载到指定宿主；host = modal（弹层）| session（会话中心右栏） */
function mountGroupChat(host) {
  const card = $("#groupChatCard");
  if (!card) return;
  gcState.host = host;
  if (host === "session") {
    $("#sessionGroupHost")?.appendChild(card);
    $("#sessionGroupHost")?.classList.remove("hidden");
    $("#sessionChatEmpty")?.classList.add("hidden");
    $("#sessionDetailPanel")?.classList.add("hidden");
    card.classList.add("gc-session-mode");
  } else {
    $("#gcModalSlot")?.appendChild(card);
    $("#groupChatModal").classList.remove("hidden");
    card.classList.remove("gc-session-mode");
  }
}

// ---------- 群聊会话管理：新建 / 重命名 / 删除（一群多聊）----------
/** 新建群聊会话弹层 */
function openCreateGroupChat(groupId) {
  const g = groupsCache.find((x) => x.id === groupId);
  appConfirm({
    title: "新建群聊会话", subtitle: g?.name || "群聊",
    message: "在同一团队下开一条独立群聊：消息、@唤醒、SOP 与其他会话互不干扰。",
    input: { label: "会话名称", placeholder: "例如：#44668 需求讨论", value: "" },
    okText: "创建", tone: "info", icon: "plus", safe: false,
  }).then(async (name) => {
    if (!name || !String(name).trim()) return;
    try {
      const r = await api(`/api/org/groups/${encodeURIComponent(groupId)}/chats`, {
        method: "POST", body: JSON.stringify({ unlocked: true, name: String(name).trim() }),
      });
      toast("群聊会话已创建", "ok");
      await loadSessions();
      if (r.chat) viewGroupSession(groupId, r.chat.id);
    } catch (e) { toast(e.message, "err"); }
  });
}
/** 子会话卡片的「…」菜单：重命名 / 删除 */
function closeGroupChatMenu() { $("#groupChatActionMenu")?.remove(); }
function toggleGroupChatMenu(evt, btn, groupId, chatId, chatName) {
  evt.stopPropagation();
  const old = $("#groupChatActionMenu");
  if (old?.dataset.key === `${groupId}|${chatId}`) { closeGroupChatMenu(); return; }
  closeGroupChatMenu();
  const menu = document.createElement("div");
  menu.id = "groupChatActionMenu";
  menu.className = "sess-action-menu";
  menu.dataset.key = `${groupId}|${chatId}`;
  // 与会话卡片的「…」菜单同款：竖向条目 + 删除标红
  menu.innerHTML = `
    <button class="sess-menu-item" onclick='renameGroupChat(${JSON.stringify(groupId)},${JSON.stringify(chatId)},${JSON.stringify(chatName)})'>${icon("edit")}重命名</button>
    <button class="sess-menu-item danger" onclick='deleteGroupChat(${JSON.stringify(groupId)},${JSON.stringify(chatId)},${JSON.stringify(chatName)})'>${icon("trash")}删除会话</button>`;
  document.body.appendChild(menu);
  const r = btn.getBoundingClientRect();
  const w = menu.offsetWidth, h = menu.offsetHeight;
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = r.top - h - 6;
  menu.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`;
  menu.style.top = `${Math.max(8, top)}px`;
  setTimeout(() => document.addEventListener("click", closeGroupChatMenu, { once: true }), 0);
}
async function renameGroupChat(groupId, chatId, oldName) {
  closeGroupChatMenu();
  const name = await appConfirm({
    title: "重命名群聊会话", subtitle: oldName,
    message: "仅改显示名称，消息与流程不受影响。",
    input: { label: "会话名称", placeholder: "输入新名称", value: oldName || "" },
    okText: "保存", tone: "info", icon: "edit", safe: false,
  });
  if (!name || !String(name).trim()) return;
  try {
    await api(`/api/org/groups/${encodeURIComponent(groupId)}/chats/rename`, {
      method: "POST", body: JSON.stringify({ unlocked: true, chatId, name: String(name).trim() }),
    });
    toast("已重命名", "ok");
    await loadSessions();
  } catch (e) { toast(e.message, "err"); }
}
async function deleteGroupChat(groupId, chatId, chatName) {
  closeGroupChatMenu();
  const ok = await appConfirm({
    title: "删除群聊会话", subtitle: chatName || "群聊",
    message: "将永久删除这条会话的全部消息、SOP 流程和相关任务，且不可恢复。默认群聊不可删除。",
    okText: "确认删除", tone: "danger", icon: "trash", safe: false,
  });
  if (!ok) return;
  try {
    await api(`/api/org/groups/${encodeURIComponent(groupId)}/chats/remove`, {
      method: "POST", body: JSON.stringify({ unlocked: true, chatId }),
    });
    toast("群聊会话已删除", "ok");
    if (gcState.groupId === groupId && gcState.chatId === chatId) closeGroupChat();
    await loadSessions();
  } catch (e) { toast(e.message, "err"); }
}

/** 会话中心里点开某个群聊会话：关闭当前 Pi 会话连接，把群聊挂进右栏 */
async function viewGroupSession(groupId, chatId = MAIN_CHAT_ID) {
  if (chatES) { try { chatES.close(); } catch {} chatES = null; }
  chatFile = null;
  chatAgentId = "";
  chatSetRunning(false);
  closeSessionMenu();
  closeGroupChatMenu();
  sessionActiveOwner = `group:${groupId}`;
  renderSessionEmpList(true);
  const channel = groupChatChannel(groupId, chatId);
  $$(".sess-conv-item").forEach((el) => el.classList.toggle("active", el.dataset.file === channel));
  mountGroupChat("session");
  await openGroupChat(groupId, "session", chatId);
}

async function openGroupChat(groupId, host = "modal", chatId = MAIN_CHAT_ID) {
  const g = (companyData?.groups || []).find((x) => x.id === groupId)
    || groupsCache.find((x) => x.id === groupId);
  if (!g) { toast("团队不存在", "err"); return; }
  gcState.groupId = groupId;
  gcState.chatId = String(chatId || MAIN_CHAT_ID);
  // 打开即已读：该群会话的 @我 提醒不再留在消息中心
  mcClearGroupMentions(groupId, gcState.chatId);
  // 切换会话：清空上一会话的 # 引用与浮层，避免引用串到别的群
  gcRefs = [];
  gcRenderRefs();
  refHide();
  gcCloseFiles();
  gcFilesTaskId = ""; gcFilesFile = ""; gcFilesTasks = [];
  gcPendingReplies.clear(); // 切换会话：丢弃上一会话未完成的「正在回应」占位
  gcSopState.activeRunId = ""; // 切换会话时重置流程选中，gcSopLoad 会回退到该会话第一条
  gcSopState.selectedStep = null;
  const chatName = gcState.chatId === MAIN_CHAT_ID ? "群聊" : groupChatName(groupId, gcState.chatId);
  $("#gcTitle").textContent = `${g.name} · ${chatName}`;
  const memberIds = [...new Set([...(g.members || []), g.leader].filter(Boolean))];
  $("#gcMeta").textContent = `${memberIds.length} 名成员 · ${g.description || "团队群聊"}`;
  $("#gcMembers").innerHTML = memberIds.map((id) => {
    const emp = empById(id);
    return `<span class="gc-member ${id === g.leader ? "leader" : ""}" title="${esc(emp?.name || id)}">${esc(String(emp?.name || id).slice(0, 1).toUpperCase())}</span>`;
  }).join("");
  mountGroupChat(host);
  syncGcSummaryToggle();
  connectOrgEvents();
  await Promise.all([gcLoadMessages(), gcSopLoad()]);
  // 历史消息加载完成后再恢复挂起卡片（gcLoadMessages 会清空消息容器）
  gcLoadPendingUICards();
  // 刷新页面后「开始回应」事件已错过：用任务卡的 doing 状态恢复执行状态条
  gcRestoreRunBar();
  setTimeout(() => $("#gcInput")?.focus(), 120);
  gcRefreshModelBtn();
}

/** 会话级成员模型设置：读出当前会话覆盖，并展示每人「当前生效模型及来源」 */
async function openChatModelModal() {
  const gid = gcState.groupId;
  if (!gid) { toast("请先打开一个群聊", "err"); return; }
  const g = (companyData?.groups || []).find((x) => x.id === gid)
    || groupsCache.find((x) => x.id === gid);
  const chatId = gcState.chatId || MAIN_CHAT_ID;
  const chatName = chatId === MAIN_CHAT_ID ? "群聊" : groupChatName(gid, chatId);
  $("#cmTitle").textContent = `${g?.name || "群聊"} · ${chatName}`;
  $("#chatModelModal").classList.remove("hidden");
  try {
    const chats = await api(`/api/org/groups/${encodeURIComponent(gid)}/chats`);
    const chat = chats.find((c) => c.id === chatId) || {};
    await renderModelOverrideMatrix("#cmOverrides", chat.modelOverrides || {}, {
      showSource: true, groupId: gid, chatId, members: g?.members || [],
    });
  } catch (e) { toast(e.message, "err"); }
}
function closeChatModelModal() { $("#chatModelModal").classList.add("hidden"); }

async function saveChatModelOverrides() {
  const gid = gcState.groupId, chatId = gcState.chatId || MAIN_CHAT_ID;
  if (!gid) return;
  const modelOverrides = collectModelOverrides("#cmOverrides");
  try {
    await api(`/api/org/groups/${encodeURIComponent(gid)}/chats/${encodeURIComponent(chatId)}/model-overrides`, {
      method: "POST", body: JSON.stringify({ unlocked: true, modelOverrides }),
    });
    toast("本会话成员模型已保存，下次派活生效", "ok");
    closeChatModelModal();
    gcRefreshModelBtn();
  } catch (e) { toast(e.message, "err"); }
}

/** 群聊头部模型按钮：有覆盖时高亮，并在 title 里显示覆盖人数 */
async function gcRefreshModelBtn() {
  const btn = $("#gcModelBtn");
  if (!btn || !gcState.groupId) return;
  try {
    const chats = await api(`/api/org/groups/${encodeURIComponent(gcState.groupId)}/chats`);
    const chat = chats.find((c) => c.id === (gcState.chatId || MAIN_CHAT_ID));
    const n = Object.keys(chat?.modelOverrides || {}).length;
    btn.title = n ? `成员模型设置（本会话已覆盖 ${n} 人）` : "成员模型设置（会话级）";
    btn.classList.toggle("has-override", n > 0);
  } catch {}
}

function closeGroupChat() {
  if (gcState.host === "session") {
    // 归位到弹层槽（弹层保持隐藏），恢复会话中心空状态
    $("#gcModalSlot")?.appendChild($("#groupChatCard"));
    $("#groupChatCard")?.classList.remove("gc-session-mode");
    $("#sessionGroupHost")?.classList.add("hidden");
    $("#sessionChatEmpty")?.classList.remove("hidden");
    $$(".sess-conv-item").forEach((el) => el.classList.remove("active"));
  } else {
    $("#groupChatModal").classList.add("hidden");
  }
  closeSopStart();
  gcCloseFiles();
  gcClearRunBar();
  gcSopState.collapsed = true; // 关闭时收起工作台抽屉，下次打开不残留
  mentionHide();
  refHide();
  const gid = gcState.groupId;
  const wasSession = gcState.host === "session";
  gcState.groupId = "";
  gcState.chatId = MAIN_CHAT_ID;
  gcState.host = "modal";
  chatAgentId = "";
  if (wasSession) {
    sessionActiveOwner = "";
    renderSessionEmpList();
  }
  if (gid) loadGroupPreviews().then(() => { if ($("#view-sessions").classList.contains("active")) renderSessions(); }).catch(() => {});
}

async function gcLoadMessages() {
  const box = $("#gcMessages");
  if (!box) return;
  try {
    const msgs = await api(`/api/org/groups/${encodeURIComponent(gcState.groupId)}/messages?limit=200&chatId=${encodeURIComponent(gcState.chatId)}`);
    if (!msgs.length) {
      box.innerHTML = `<div class="gc-welcome"><svg class="icon"><use href="#i-sparkle"/></svg><h3>群里还没有消息</h3><p>发一条消息开始群聊。@ 成员会唤醒他以本人身份回应；点上方「启动 SOP」可按阶段自动流转协作。</p></div>`;
      return;
    }
    box.innerHTML = "";
    msgs.forEach((m) => gcAppendMessage(m, false));
    // 记住最近一条真人发言，用于自动预填 SOP 目标
    const lastHuman = [...msgs].reverse().find((m) => m.from === "human" && !/^\/sop\b/i.test(String(m.body || "").trim()));
    gcState.lastUserText = lastHuman ? String(lastHuman.body || "").trim().replace(/\s+/g, " ").slice(0, 120) : "";
    gcScroll();
  } catch (e) {
    box.innerHTML = `<div class="gc-welcome"><svg class="icon"><use href="#i-circle-alert"/></svg><p>加载失败：${esc(e.message)}</p></div>`;
  }
}

/** 事件是否属于当前打开的群聊会话 */
function gcIsCurrentChat(d) {
  if (!gcState.groupId || !d?.groupId) return false;
  return d.groupId === gcState.groupId && (d.chatId || MAIN_CHAT_ID) === (gcState.chatId || MAIN_CHAT_ID);
}

/** 插入一条「正在回应」占位气泡（带打字动画），返回气泡元素 */
function gcStartStreamReply(taskId, name, replyTo = "") {
  const box = $("#gcMessages");
  if (!box || !taskId || gcPendingReplies.has(taskId)) return;
  const welcome = box.querySelector(".gc-welcome");
  if (welcome) welcome.remove();
  const wrap = document.createElement("div");
  wrap.className = "gc-msg agent streaming";
  wrap.dataset.task = taskId;
  wrap.dataset.replyTo = replyTo;
  wrap.innerHTML = `
    <div class="gc-avatar">${esc(String(name || "P").slice(0, 1).toUpperCase())}</div>
    <div class="gc-msg-main">
      <div class="gc-msg-head"><b>${esc(name || "员工")}</b><span class="gc-stream-tag"><i></i><i></i><i></i> 正在回应</span></div>
      <div class="gc-msg-body"><div class="gc-msg-text"></div></div>
    </div>`;
  box.appendChild(wrap);
  gcPendingReplies.set(taskId, wrap);
  gcScroll();
  return wrap;
}

/** 「正在回应」标签文案：有当前工具就显示具体动作，否则回落到通用状态 */
function gcStreamTagHtml(taskId) {
  const r = taskId && gcRuns.get(taskId);
  const label = r?.tool && !r.finishedAt ? `正在执行 ${gcToolLabel(r.tool)}…` : "正在回应";
  return `${label} <span class="gc-stream-cursor"></span>`;
}
/** 把流式文本追加到占位气泡（首帧时去掉打字动画，改为光标） */
function gcAppendStreamDelta(taskId, delta, final = false) {
  const wrap = gcPendingReplies.get(taskId);
  if (!wrap || !delta) return;
  const tag = wrap.querySelector(".gc-stream-tag");
  if (tag && !tag.classList.contains("err")) { tag.classList.add("typing"); tag.innerHTML = gcStreamTagHtml(taskId); }
  const textEl = wrap.querySelector(".gc-msg-text");
  if (textEl) {
    // final=true 表示非流式桥接在 message_end 一次给出的完整文本，直接替换；
    // 否则是逐字 delta，追加（避免真流式 + final 重复）。
    if (final || !textEl.textContent) textEl.textContent = delta;
    else textEl.textContent += delta;
  }
  gcScroll();
}

/** 任务失败：占位气泡改为失败态，保留已生成的部分文本 */
function gcFailStreamReply(taskId, note) {
  const wrap = gcPendingReplies.get(taskId);
  if (!wrap) return;
  wrap.classList.add("failed");
  const tag = wrap.querySelector(".gc-stream-tag");
  if (tag) { tag.className = "gc-stream-tag err"; tag.textContent = "回应失败"; }
  const textEl = wrap.querySelector(".gc-msg-text");
  if (textEl && note && !textEl.textContent.trim()) textEl.textContent = String(note).slice(0, 200);
  gcPendingReplies.delete(taskId);
  gcScroll();
}

/** 正式回应到达：用完整内容定格占位气泡，避免重复成两条 */
function gcFinalizeStreamReply(msg) {
  const wrap = gcPendingReplies.get(msg.ref);
  if (!wrap || !wrap.isConnected) { gcPendingReplies.delete(msg.ref); gcAppendMessage(msg, true, true); return; }
  const name = empById(msg.from)?.name || msg.from;
  const body = String(msg.body || "");
  const info = usageInfo(msg.usage, msg.fx, msg.costCny, msg.priceLabel);
  const usageLine = info ? `<div class="gc-msg-usage">${icon("activity")}<span>${esc(info.short)}</span><em>${esc(info.source)}</em></div>` : "";
  wrap.classList.remove("streaming");
  wrap.classList.add("reply");
  wrap.innerHTML = `
    <div class="gc-avatar">${esc(String(name).slice(0, 1).toUpperCase())}</div>
    <div class="gc-msg-main">
      <div class="gc-msg-head"><b>${esc(name)}</b><span class="gc-reply-tag">${icon("sparkle")}回应</span><span class="gc-msg-time">${fmtTime(msg.createdAt)}</span>${body.trim() ? `<button class="msg-ext-btn msg-summary-btn" data-summary-role="group" onclick="manualSummary(this)" title="对这条回应单独生成精简结论（会额外消耗 token）">${icon("sparkle")}精简</button>` : ""}</div>
      <div class="gc-msg-body"><div class="gc-msg-text">${richMessage(body)}</div></div>
      ${usageLine}
    </div>`;
  if (body.trim()) {
    wrap.dataset.rawText = body.slice(0, 20000);
    const sid = `group:${msg.id || summaryTextKey(`group:${gcState.groupId || ""}`, body)}`;
    wrap.dataset.summaryId = sid;
    const cached = summaryCacheGet(sid);
    if (cached) injectSummaryCard(wrap, cached, ".gc-msg-text", true);
  }
  gcPendingReplies.delete(msg.ref);
  gcScroll();
  const sid = wrap.dataset.summaryId;
  if (gcState.groupId && gcSummaryEnabled(gcState.groupId) && !summaryCacheGet(sid)) {
    gcRenderSummary(wrap, body, sid);
  }
}

/** 追加一条群消息到消息流；scroll=true 时自动滚到底 */
function gcAppendMessage(m, scroll = true, allowSummary = false) {
  const box = $("#gcMessages");
  if (!box) return;
  const welcome = box.querySelector(".gc-welcome");
  if (welcome) welcome.remove();
  if (m.type === "sop_event") { gcAppendSopEvent(m, scroll); return; }
  const mine = m.from === "human";
  const emp = mine ? null : empById(m.from);
  const name = mine ? "我" : (emp?.name || m.from);
  const isReply = m.type === "group_reply";
  const body = String(m.body || "");
  const info = isReply ? usageInfo(m.usage, m.fx, m.costCny, m.priceLabel) : null;
  const usageLine = info ? `<div class="gc-msg-usage">${icon("activity")}<span>${esc(info.short)}</span><em>${esc(info.source)}</em></div>` : "";
  const wrap = document.createElement("div");
  wrap.className = `gc-msg ${mine ? "mine" : "agent"} ${isReply ? "reply" : ""}`;
  wrap.innerHTML = `
    <div class="gc-avatar">${esc(String(name).slice(0, 1).toUpperCase())}</div>
    <div class="gc-msg-main">
      <div class="gc-msg-head"><b>${esc(name)}</b>${isReply ? `<span class="gc-reply-tag">${icon("sparkle")}回应</span>` : ""}<span class="gc-msg-time">${fmtTime(m.createdAt)}</span>${(isReply && !mine && body.trim()) ? `<button class="msg-ext-btn msg-summary-btn" data-summary-role="group" onclick="manualSummary(this)" title="对这条回应单独生成精简结论（会额外消耗 token）">${icon("sparkle")}精简</button>` : ""}</div>
      <div class="gc-msg-body"><div class="gc-msg-text">${richMessage(body)}</div></div>
      ${usageLine}
    </div>`;
  const sid = (isReply && !mine && body.trim()) ? `group:${m.id || summaryTextKey(`group:${gcState.groupId || ""}`, body)}` : "";
  if (sid) {
    wrap.dataset.summaryId = sid;
    wrap.dataset.rawText = body.slice(0, 20000);
    // 刷新回填：命中服务端缓存直接注入，不再调 LLM
    const cached = summaryCacheGet(sid);
    if (cached) injectSummaryCard(wrap, cached, ".gc-msg-text", true);
    else if (!summaryCacheLoaded) summaryCacheEnsure().then(() => {
      const hit = summaryCacheGet(sid);
      if (hit && wrap.isConnected && !wrap.querySelector(".rt-summary")) injectSummaryCard(wrap, hit, ".gc-msg-text", true);
    });
  }
  box.appendChild(wrap);
  if (scroll) gcScroll();
  // 精简总结：已有缓存不再重复生成；仅对无缓存的新回应按开关自动生成
  if (allowSummary && isReply && !mine && gcState.groupId && gcSummaryEnabled(gcState.groupId)) {
    if (!summaryCacheGet(sid)) gcRenderSummary(wrap, body, sid);
  }
}
function gcScroll() { const box = $("#gcMessages"); if (box) box.scrollTop = box.scrollHeight; }

/** SOP 流程事件消息：居中卡片式展示，与普通发言区分 */
function gcAppendSopEvent(m, scroll = true) {
  const box = $("#gcMessages");
  if (!box) return;
  const labels = { start: "流程启动", step_start: "阶段开始", step_done: "阶段完成", retry: "重新执行", revision: "调整重跑", stop: "流程终止", done: "流程完成", blocked: "流程暂停", skip: "阶段跳过" };
  const kind = m.sopEvent || "";
  const wrap = document.createElement("div");
  wrap.className = `gc-sop-event ${kind}`;
  const runId = String(m.sopRunId || m.ref || "");
  wrap.innerHTML = `
    <div class="gc-sop-event-head"><svg class="icon"><use href="#i-layers"/></svg><b>${esc(labels[kind] || "SOP 事件")}</b><span class="gc-msg-time">${fmtTime(m.createdAt)}</span></div>
    <div class="gc-sop-event-body">${esc(String(m.body || ""))}</div>
    ${kind === "done" && runId ? `<div class="gc-sop-artifacts" data-run="${esc(runId)}"><div class="gc-sop-art-hint"><svg class="icon"><use href="#i-file"/></svg> 正在整理产物…</div></div>` : ""}`;
  box.appendChild(wrap);
  if (scroll) gcScroll();
  // 完成事件：异步加载真实产物，渲染成可点击卡片
  if (kind === "done" && runId) gcLoadSopArtifacts(wrap.querySelector(".gc-sop-artifacts"), runId);
}

/** 加载某条 SOP 的产物清单并渲染 */
async function gcLoadSopArtifacts(el, runId) {
  if (!el) return;
  try {
    const d = await api(`/api/sop/artifacts?runId=${encodeURIComponent(runId)}`);
    const arts = d.artifacts || [];
    if (!arts.length) { el.innerHTML = `<div class="gc-sop-art-empty">本次流程未产生文件产物</div>`; return; }
    el.innerHTML = `
      <div class="gc-sop-art-head"><svg class="icon"><use href="#i-file"/></svg><b>流程产物</b><span>${arts.length} 个文件 · 点击查看</span></div>
      <div class="gc-sop-art-grid">${arts.map((a, i) => `
        <button class="gc-sop-art-item" onclick="gcOpenArtifact('${esc(runId)}',${i})" title="${esc(a.path)}">
          <span class="gc-sop-art-ico"><svg class="icon"><use href="#i-file"/></svg></span>
          <span class="gc-sop-art-info"><b>${esc(a.name)}</b><em>${esc(a.step || a.assignee || "产物")} · ${esc(formatBytes(a.size))}</em></span>
          <svg class="icon gc-sop-art-open"><use href="#i-external"/></svg>
        </button>`).join("")}</div>`;
    el._artifacts = arts;
  } catch (e) {
    el.innerHTML = `<div class="gc-sop-art-empty">产物加载失败：${esc(e.message)}</div>`;
  }
}

/** 打开产物预览弹窗：runId + 清单序号，避免把路径暴露在 onclick 里 */
async function gcOpenArtifact(runId, idx) {
  const cards = document.querySelectorAll(".gc-sop-artifacts");
  let art = null;
  for (const el of cards) { if ((el._artifacts || [])[idx] && el.dataset.run === runId) { art = el._artifacts[idx]; break; } }
  if (!art) { toast("产物已失效，请刷新群聊", "err"); return; }
  try {
    const q = new URLSearchParams({ runId, path: art.path });
    const d = await api(`/api/sop/artifact?${q}`);
    $("#artifactTitle").textContent = d.name;
    $("#artifactMeta").textContent = `${formatBytes(d.size)} · ${art.step || art.assignee || "SOP 产物"} · ${d.path}`;
    $("#artifactHint").textContent = `只读 · ${d.path}`;
    const body = $("#artifactBody");
    const isMd = (d.ext || "") === ".md";
    body.innerHTML = isMd ? `<div class="artifact-render">${richMessage(d.text) || `<pre>${esc(d.text)}</pre>`}</div>`
      : `<pre class="artifact-code">${esc(d.text)}</pre>`;
    $("#artifactModal").classList.remove("hidden");
  } catch (e) { toast(e.message, "err"); }
}
function closeArtifactModal() { $("#artifactModal").classList.add("hidden"); }

async function gcSend() {
  if (!gcState.groupId) return;
  const input = $("#gcInput");
  const text = input.value.trim();
  if (!text) return;
  mentionHide();
  refHide();
  // # 引用：视觉标签从发给群的正文剥离，引用会话单独传给后端注入 prompt
  const referenceFiles = gcRefs.map((r) => r.file);
  const cleanText = text.replace(/\s*\[#引用:[^\]]*\]\s*/g, " ").trim() || text;
  const refsBackup = [...gcRefs];
  input.value = "";
  gcState.sending = true;
  try {
    const r = await api(`/api/org/groups/${encodeURIComponent(gcState.groupId)}/messages`, {
      method: "POST", body: JSON.stringify({
        unlocked: true, body: cleanText, chatId: gcState.chatId,
        ...(referenceFiles.length ? { referenceFiles } : {}),
      }),
    });
    gcRefs = [];
    gcRenderRefs();
    // 用户消息由 SSE 广播追加；若 SSE 未连上则手动补一条
    if (!r.message) gcAppendMessage({ from: "human", body: cleanText, createdAt: new Date().toISOString(), type: "group_chat" });
    if (referenceFiles.length) $("#gcHint").textContent = `已带 ${referenceFiles.length} 条会话参考 · 等待成员回应`;
    else if (r.awakened?.length) $("#gcHint").textContent = `已唤醒 ${r.awakened.map((id) => empById(id)?.name || id).join("、")}，完成后会回写群聊`;
    setTimeout(() => {
      const run = gcSopState.run;
      const n = gcSopState.runs.length;
      $("#gcHint").textContent = run?.status === "running"
        ? `${n > 1 ? `${n} 条 SOP 并行 · 当前 ` : ""}阶段 ${run.currentStep + 1}/${run.steps.length} · 输入 /sop next 推进`
        : "@ 成员唤醒执行 · # 引用会话 · 输入 /sop start 启动流程";
    }, 5000);
  } catch (e) {
    toast(e.message, "err");
    input.value = text;
    gcRefs = refsBackup;
    gcRenderRefs();
  } finally {
    gcState.sending = false;
  }
}

function gcKeydown(e) {
  if (refKeydown(e)) return;
  if (mentionKeydown(e)) return;
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); gcSend(); }
}

// ---------- 群聊任务产出文件（只读） ----------
// 群聊链路是「消息 → 任务 → 员工工作区会话」，与会话中心 chatFiles 不同源：
// 先从 /api/org/tasks 反查本群聊会话的任务及其执行会话文件，再复用 /api/files/* 只读浏览。
let gcFilesTasks = [];   // 当前群聊会话最近的任务
let gcFilesTaskId = "";  // 选中的任务
let gcFilesFile = "";    // 选中任务的执行会话文件（决定工作区根目录）
let gcFilesRel = "";     // 当前浏览目录

/* ===== 群聊侧栏：执行记录 / 产物（子会话的独立视图） ===== */
let gcSideTab = "history";
let gcSideRuns = [];
let gcSideRunId = "";

function gcOpenSide(tab) {
  const panel = $("#gcSidePanel"), scrim = $("#gcSideScrim");
  if (!panel) return;
  gcCloseFiles();
  // 两个抽屉都从右侧滑入：打开历史/产物时先收起工作台，避免层叠遮挡
  if (!gcSopState.collapsed) { gcSopState.collapsed = true; gcSopRender(); }
  gcSideTab = tab || "history";
  panel.classList.add("open");
  scrim?.classList.remove("hidden");
  $("#groupChatCard")?.classList.add("gc-side-open");
  gcSwitchSide(gcSideTab);
}
function gcCloseSide() {
  $("#gcSidePanel")?.classList.remove("open");
  $("#gcSideScrim")?.classList.add("hidden");
  $("#groupChatCard")?.classList.remove("gc-side-open");
}
function gcSwitchSide(tab) {
  gcSideTab = tab;
  $$("#gcSideTabs .gc-side-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $("#gcSideTitle").textContent = tab === "history" ? "执行记录" : "产物";
  $("#gcSideSub").textContent = tab === "history" ? "员工会话与执行步骤 · 只读" : "本群流程产出文件 · 点击查看";
  if (tab === "history") gcLoadSideHistory();
  else gcLoadSideArtifacts();
}
/** 拉取该群+会话的全部 SOP 运行 */
async function gcEnsureSideRuns(force = false) {
  if (!force && gcSideRuns.length) return gcSideRuns;
  const body = $("#gcSideBody");
  if (!gcState.groupId) return [];
  try {
    const q = new URLSearchParams({ chatId: gcState.chatId || MAIN_CHAT_ID });
    const d = await api(`/api/org/groups/${encodeURIComponent(gcState.groupId)}/sop/runs?${q}`);
    gcSideRuns = d.runs || [];
  } catch (e) {
    if (body) body.innerHTML = `<div class="gc-side-empty">加载失败：${esc(e.message)}</div>`;
    gcSideRuns = [];
  }
  return gcSideRuns;
}
const GC_RUN_STATUS = { running: "进行中", blocked: "已暂停", done: "已完成", stopped: "已终止" };
/** 执行记录：左侧历史运行列表 + 右侧步骤时间线 */
async function gcLoadSideHistory() {
  const body = $("#gcSideBody");
  if (!body) return;
  body.innerHTML = `<div class="gc-side-loading">加载执行记录…</div>`;
  const runs = await gcEnsureSideRuns(true);
  if (!runs.length) {
    body.innerHTML = `<div class="gc-side-empty"><svg class="icon"><use href="#i-activity"/></svg><b>还没有执行记录</b><span>启动 SOP 或 @ 成员执行任务后，这里会记录每次运行</span></div>`;
    return;
  }
  if (!runs.some((r) => r.id === gcSideRunId)) gcSideRunId = runs[0].id;
  body.innerHTML = `
    <div class="gc-hist-layout">
      <div class="gc-hist-list" id="gcHistList">${runs.map((r) => gcHistRunItem(r)).join("")}</div>
      <div class="gc-hist-detail" id="gcHistDetail"></div>
    </div>`;
  $$("#gcHistList .gc-hist-run").forEach((el) => el.addEventListener("click", () => {
    gcSideRunId = el.dataset.run;
    $$("#gcHistList .gc-hist-run").forEach((x) => x.classList.toggle("active", x.dataset.run === gcSideRunId));
    gcRenderHistDetail();
  }));
  gcRenderHistDetail();
}
function gcHistRunItem(r) {
  const n = (r.steps || []).length;
  const done = (r.steps || []).filter((s) => s.status === "done").length;
  const st = GC_RUN_STATUS[r.status] || r.status;
  return `<button class="gc-hist-run ${r.id === gcSideRunId ? "active" : ""}" data-run="${esc(r.id)}">
    <span class="gc-hist-run-top"><b>${esc(r.templateName || "SOP 流程")}</b><span class="gc-hist-st ${esc(r.status)}">${esc(st)}</span></span>
    <span class="gc-hist-goal">${esc(r.goal || "（无目标）")}</span>
    <span class="gc-hist-run-meta"><svg class="icon"><use href="#i-clock"/></svg>${esc(fmtTime(r.createdAt))} · ${done}/${n} 阶段</span>
  </button>`;
}
function gcRenderHistDetail() {
  const el = $("#gcHistDetail");
  if (!el) return;
  const run = gcSideRuns.find((r) => r.id === gcSideRunId);
  if (!run) { el.innerHTML = `<div class="gc-side-empty">选择左侧一次运行</div>`; return; }
  const steps = run.steps || [];
  el.innerHTML = `
    <div class="gc-hist-detail-head">
      <div><b>${esc(run.templateName || "SOP 流程")}</b><span>${esc(run.goal || "")}</span></div>
      <span class="gc-hist-st ${esc(run.status)}">${esc(GC_RUN_STATUS[run.status] || run.status)}</span>
    </div>
    ${run.revision ? `<div class="gc-hist-revision"><svg class="icon"><use href="#i-refresh"/></svg><span>调整重跑 · 基于 ${esc(String(run.revision.basedOnRunId).slice(-8))} · ${esc(run.revision.note)}</span></div>` : ""}
    <div class="gc-hist-steps">${steps.map((s, i) => gcHistStepHtml(s, i)).join("")}</div>
    ${run.artifacts?.length ? `<div class="gc-hist-art"><b>本次产物（${run.artifacts.length}）</b>${run.artifacts.map((a) => `<button class="gc-hist-art-item" data-path="${esc(a.path)}"><svg class="icon"><use href="#i-file"/></svg>${esc(a.name)}</button>`).join("")}</div>` : ""}
    <div class="gc-hist-actions">
      ${run.status === "running"
        ? `<span class="gc-hist-hint">流程进行中，结束后可继续调整</span>`
        : `<button class="btn primary btn-sm" onclick="openSopRevise('${esc(run.id)}')"><svg class="icon"><use href="#i-refresh"/></svg>继续调整</button><span class="gc-hist-hint">保留本次记录，让员工基于结果修改</span>`}
    </div>`;
  // 让产物按钮能按路径直接打开（gcOpenArtifact 原按序号取，这里按路径查）
  el.querySelectorAll(".gc-hist-art-item").forEach((b) => {
    b.addEventListener("click", () => gcOpenArtifactByPath(run.id, b.dataset.path));
  });
}

/** 基于某次历史执行发起「调整重跑」：原记录不动，新流程从选定阶段继续 */
let sopReviseRunId = "";
function openSopRevise(runId) {
  const run = gcSideRuns.find((r) => r.id === runId);
  const modal = $("#sopReviseModal");
  if (!run || !modal) return;
  sopReviseRunId = runId;
  $("#sopReviseSub").textContent = `${run.templateName || "SOP 流程"} · ${run.goal || "无目标"}`;
  const arts = (run.artifacts || []).length;
  $("#sopReviseBase").innerHTML = `<b>原记录</b><span>${esc(fmtTime(run.createdAt))} · ${esc(GC_RUN_STATUS[run.status] || run.status)} · ${arts} 个产物 · ${(run.steps || []).length} 个阶段</span>`;
  const steps = run.steps || [];
  const sel = $("#sopReviseFrom");
  if (sel) {
    sel.innerHTML = steps.map((s, i) => `<option value="${i}">阶段 ${i + 1} · ${esc(s.name)}${s.status === "done" ? "（已完成，将重做）" : ""}</option>`).join("");
    sel.value = String(Math.max(0, steps.length - 1));
  }
  $("#sopReviseNote").value = "";
  modal.classList.remove("hidden");
  setTimeout(() => $("#sopReviseNote")?.focus(), 0);
}
function closeSopRevise() { $("#sopReviseModal")?.classList.add("hidden"); }
async function submitSopRevise() {
  const note = String($("#sopReviseNote")?.value || "").trim();
  if (note.length < 2) { toast("请填写调整要求，员工才知道要改什么", "warn"); $("#sopReviseNote")?.focus(); return; }
  if (!sopReviseRunId || !gcState.groupId) return;
  const btn = $("#sopReviseOk");
  if (btn?.disabled) return;
  if (btn) btn.disabled = true;
  try {
    const r = await api(`/api/org/groups/${encodeURIComponent(gcState.groupId)}/sop/revise`, {
      method: "POST",
      body: JSON.stringify({
        unlocked: true, runId: sopReviseRunId,
        fromStep: Number($("#sopReviseFrom")?.value || 0),
        note, chatId: gcState.chatId || MAIN_CHAT_ID,
      }),
    });
    closeSopRevise();
    toast("已发起调整重跑，可在流程工作台查看", "ok");
    gcSideRunId = r.run?.id || gcSideRunId;
    await gcLoadSideHistory();
    if (r.runs) { syncSopRuns(r.runs); gcSopRender(); }
  } catch (e) { toast(e.message, "err"); }
  finally { if (btn) btn.disabled = false; }
}

function gcHistStepHtml(s, i) {
  const who = empName(s.assignee) || s.assignee || "待分配";
  const dur = s.startedAt && s.finishedAt ? Math.max(0, Math.round((new Date(s.finishedAt) - new Date(s.startedAt)) / 1000)) : 0;
  const stateCls = s.status === "done" ? "ok" : s.status === "running" ? "run" : s.status === "blocked" ? "block" : "";
  const stateTxt = ({ done: "已完成", running: "进行中", blocked: "已暂停", skipped: "已跳过", pending: "待执行" })[s.status] || s.status;
  return `<div class="gc-hist-step ${stateCls}">
    <span class="gc-hist-step-no">${s.status === "done" ? "✓" : i + 1}</span>
    <div class="gc-hist-step-main">
      <div class="gc-hist-step-top"><b>${esc(s.name)}</b><span>${esc(stateTxt)}${dur ? ` · ${dur}s` : ""}</span></div>
      <div class="gc-hist-step-meta">${esc(who)}${s.role ? ` · ${esc(s.role)}` : ""}${s.model ? ` · ${esc(s.model)}` : ""}${s.attempt > 1 ? ` · 第${s.attempt}次` : ""}</div>
      ${s.result ? `<div class="gc-hist-step-result">${esc(String(s.result).replace(/\s+/g, " ").slice(0, 260))}</div>` : ""}
      ${s.sessionFile ? `<button class="gc-hist-step-open" onclick='openTaskSession(${JSON.stringify(s.sessionFile)},${JSON.stringify("任务 · " + s.name)},"popup")'>查看会话</button>` : ""}
    </div>
  </div>`;
}
/** 产物视图：按 SOP 流程聚合所有产物（修复截图4按单任务工作区过滤看不到产物的问题） */
async function gcLoadSideArtifacts() {
  const body = $("#gcSideBody");
  if (!body) return;
  body.innerHTML = `<div class="gc-side-loading">加载产物…</div>`;
  const runs = await gcEnsureSideRuns(true);
  const all = [];
  for (const r of runs) for (const a of (r.artifacts || [])) all.push({ ...a, runId: r.id, runName: r.templateName });
  if (!all.length) {
    body.innerHTML = `<div class="gc-side-empty"><svg class="icon"><use href="#i-file"/></svg><b>本群还没有产物</b><span>员工在流程中产出的文件会汇总到这里</span></div>`;
    return;
  }
  body.innerHTML = `
    <div class="gc-art-banner"><svg class="icon"><use href="#i-file"/></svg><b>${all.length} 个产物</b><span>来自 ${runs.filter((r) => r.artifacts?.length).length} 次流程 · 点击查看内容</span></div>
    <div class="gc-art-list">${all.map((a) => `
      <button class="gc-art-item" onclick="gcOpenArtifactByPath('${esc(a.runId)}','${esc(a.path)}')">
        <span class="gc-art-ico"><svg class="icon"><use href="#i-file"/></svg></span>
        <span class="gc-art-info"><b>${esc(a.name)}</b><em>${esc(a.runName || "流程")} · ${esc(a.step || a.assignee || "")} · ${esc(formatBytes(a.size))}</em></span>
        <svg class="icon gc-art-open"><use href="#i-external"/></svg>
      </button>`).join("")}</div>`;
}
/** 按 runId + 路径打开产物（执行记录面板用） */
async function gcOpenArtifactByPath(runId, path) {
  try {
    const q = new URLSearchParams({ runId, path });
    const d = await api(`/api/sop/artifact?${q}`);
    $("#artifactTitle").textContent = d.name;
    $("#artifactMeta").textContent = `${formatBytes(d.size)} · ${d.path}`;
    $("#artifactHint").textContent = `只读 · ${d.path}`;
    const body = $("#artifactBody");
    const isMd = (d.ext || "") === ".md";
    body.innerHTML = isMd ? `<div class="artifact-render">${richMessage(d.text) || `<pre>${esc(d.text)}</pre>`}</div>`
      : `<pre class="artifact-code">${esc(d.text)}</pre>`;
    $("#artifactModal").classList.remove("hidden");
  } catch (e) { toast(e.message, "err"); }
}

function gcToggleFiles(ev) {
  const pop = $("#gcFiles");
  if (!pop) return;
  if (pop.classList.contains("hidden")) gcOpenFiles(); else gcCloseFiles();
  ev?.stopPropagation?.();
}
function gcOpenFiles() {
  if (!gcState.groupId) { toast("请先打开一个群聊", "warn"); return; }
  chatCloseFiles(); // 与会话中心文件面板互斥，避免两个浮层叠加
  const pop = $("#gcFiles");
  pop.classList.remove("hidden");
  gcFilesRel = "";
  $("#gcFilesCrumb").innerHTML = "";
  $("#gcFilesView").innerHTML = `<div class="chat-files-empty">选择左侧文件预览</div>`;
  gcFilesLoadTasks();
  setTimeout(() => document.addEventListener("click", gcFilesOutside, { once: true }), 0);
}
function gcCloseFiles() {
  $("#gcFiles")?.classList.add("hidden");
  document.removeEventListener("click", gcFilesOutside);
}
function gcFilesOutside(e) {
  const pop = $("#gcFiles"), btn = $("#gcFilesBtn");
  if (!pop || pop.classList.contains("hidden")) return;
  if (!pop.contains(e.target) && !(btn && btn.contains(e.target))) { gcCloseFiles(); return; }
  setTimeout(() => document.addEventListener("click", gcFilesOutside, { once: true }), 0);
}
function gcFilesStateText(t) {
  return ({ doing: "执行中", review: "待确认", done: "已完成", blocked: "受阻", timeout: "已超时",
    failed: "执行失败", aborted: "已中止", cancelled: "已取消", todo: "待执行" })[t?.status] || t?.status || "";
}
async function gcFilesLoadTasks() {
  const bar = $("#gcFilesTasks"), tree = $("#gcFilesTree"), view = $("#gcFilesView");
  if (!bar) return;
  bar.innerHTML = `<span>加载本群任务…</span>`;
  tree.innerHTML = `<div class="chat-files-empty">加载中…</div>`;
  const gid = gcState.groupId, cid = gcState.chatId || MAIN_CHAT_ID;
  try {
    const all = await api("/api/org/tasks");
    gcFilesTasks = (Array.isArray(all) ? all : [])
      .filter((t) => t.groupId === gid && (t.chatId || MAIN_CHAT_ID) === cid)
      .sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")))
      .slice(0, 20);
    if (!gcFilesTasks.some((t) => t.id === gcFilesTaskId)) gcFilesTaskId = "";
    if (!gcFilesTasks.length) {
      bar.innerHTML = `<span>本群聊还没有可查看的任务</span>`;
      tree.innerHTML = `<div class="chat-files-empty">（暂无任务）</div>`;
      view.innerHTML = `<div class="chat-files-empty">群聊里 @ 成员唤醒执行后，这里可以查看他的工作区产出</div>`;
      gcFilesFile = "";
      return;
    }
    if (!gcFilesTaskId) gcFilesTaskId = gcFilesTasks[0].id;
    bar.innerHTML = `<span>任务</span><select id="gcFilesTaskSel">` +
      gcFilesTasks.map((t) => `<option value="${esc(t.id)}"${t.id === gcFilesTaskId ? " selected" : ""}>${esc(String(t.title || t.id).slice(0, 48))}</option>`).join("") +
      `</select><span class="gc-files-task-status" id="gcFilesTaskStatus"></span>`;
    $("#gcFilesTaskSel").addEventListener("change", (e) => {
      gcFilesTaskId = e.target.value;
      gcFilesRel = ""; gcFilesFile = "";
      $("#gcFilesCrumb").innerHTML = "";
      $("#gcFilesView").innerHTML = `<div class="chat-files-empty">选择左侧文件预览</div>`;
      gcFilesSelectTask();
    });
    await gcFilesSelectTask();
  } catch (err) {
    bar.innerHTML = `<span class="err">加载失败：${esc(err.message)}</span>`;
    tree.innerHTML = `<div class="chat-files-empty err">${esc(err.message)}</div>`;
  }
}
async function gcFilesSelectTask() {
  const t = gcFilesTasks.find((x) => x.id === gcFilesTaskId);
  if (!t) return;
  const tree = $("#gcFilesTree"), view = $("#gcFilesView"), status = $("#gcFilesTaskStatus");
  let file = String(t.sessionFile || "");
  if (!file) {
    // 老任务可能只在 run 里记了会话文件：按需拉一次单任务详情，不做 N 次请求
    try { const d = await api(`/api/org/tasks/${encodeURIComponent(t.id)}`); file = String(d?.runs?.[0]?.sessionFile || ""); } catch {}
  }
  if (status) status.textContent = `${gcFilesStateText(t)} · ${fmtTime(t.updatedAt || t.createdAt)}`;
  if (!file) {
    tree.innerHTML = `<div class="chat-files-empty">该任务还没有执行会话</div>`;
    view.innerHTML = `<div class="chat-files-empty">任务尚未派发给 Pi 执行，没有工作区产出</div>`;
    gcFilesFile = "";
    return;
  }
  gcFilesFile = file;
  await gcFilesLoadDir("");
}
async function gcFilesLoadDir(rel) {
  gcFilesRel = rel || "";
  const tree = $("#gcFilesTree"), crumb = $("#gcFilesCrumb");
  if (!tree || !gcFilesFile) return;
  tree.innerHTML = `<div class="chat-files-empty">加载中…</div>`;
  try {
    const q = new URLSearchParams({ file: gcFilesFile, rel: gcFilesRel });
    const d = await api(`/api/files/list?${q}`);
    const parts = gcFilesRel.split("/").filter(Boolean);
    crumb.innerHTML = `<button data-crumb="" title="工作区根目录">工作区</button>` +
      parts.map((p, i) => `<span>/</span><button data-crumb="${esc(parts.slice(0, i + 1).join("/"))}">${esc(p)}</button>`).join("");
    crumb.querySelectorAll("[data-crumb]").forEach((b) => b.addEventListener("click", () => gcFilesLoadDir(b.dataset.crumb)));
    if (!d.entries.length) { tree.innerHTML = `<div class="chat-files-empty">（空目录）</div>`; return; }
    tree.innerHTML = d.entries.map((e) => {
      const ico = e.type === "dir" ? "i-folder" : "i-file";
      return `<button class="chat-files-item ${e.type === "dir" ? "is-dir" : "is-file"}" data-name="${esc(e.name)}" data-type="${esc(e.type)}" title="${esc(e.name)}">
        <svg class="icon"><use href="#${ico}"/></svg><span class="cf-name">${esc(e.name)}</span><span class="cf-size">${e.type === "file" ? esc(formatBytes(e.size)) : ""}</span>
      </button>`;
    }).join("");
    tree.querySelectorAll("[data-name]").forEach((b) => b.addEventListener("click", () => {
      const name = b.dataset.name;
      const next = gcFilesRel ? `${gcFilesRel}/${name}` : name;
      if (b.dataset.type === "dir") gcFilesLoadDir(next); else gcFilesPreview(next, name);
    }));
  } catch (e) {
    tree.innerHTML = `<div class="chat-files-empty err">${esc(e.message)}</div>`;
  }
}
async function gcFilesPreview(rel, name) {
  const view = $("#gcFilesView");
  if (!view) return;
  view.innerHTML = `<div class="chat-files-empty">读取中…</div>`;
  $("#gcFilesTree")?.querySelectorAll(".chat-files-item").forEach((b) => b.classList.toggle("selected", b.dataset.name === name));
  try {
    const q = new URLSearchParams({ file: gcFilesFile, rel });
    const d = await api(`/api/files/read?${q}`);
    if (d.kind === "binary") {
      const src = `data:${d.mime};base64,${d.data}`;
      view.innerHTML = `<div class="chat-files-preview-head"><span>${esc(name)}</span><span class="cf-size">${esc(formatBytes(d.size))}</span></div>` +
        (d.mime === "application/pdf"
          ? `<object class="chat-files-pdf" data="${esc(src)}" type="application/pdf"></object>`
          : `<img class="chat-files-img" src="${esc(src)}" alt="${esc(name)}">`);
    } else {
      const lang = esc((d.ext || "").replace(".", "") || "text");
      view.innerHTML = `<div class="chat-files-preview-head"><span>${esc(name)}</span><span class="cf-actions"><button class="icon-btn" id="gcfDiffBtn" title="查看 Git diff"><svg class="icon"><use href="#i-git-branch"/></svg></button><span class="cf-size">${esc(formatBytes(d.size))}</span></span></div>
        <pre class="chat-files-code"><code class="lang-${lang}">${esc(d.text)}</code></pre>`;
      $("#gcfDiffBtn")?.addEventListener("click", () => gcFilesShowDiff(rel, name));
    }
  } catch (e) {
    view.innerHTML = `<div class="chat-files-empty err">${esc(e.message)}</div>`;
  }
}
async function gcFilesShowDiff(rel, name) {
  const view = $("#gcFilesView");
  try {
    const q = new URLSearchParams({ file: gcFilesFile, rel });
    const d = await api(`/api/files/diff?${q}`);
    if (!d.hasDiff) { toast("该文件没有未提交的改动", "info"); return; }
    view.innerHTML = `<div class="chat-files-preview-head"><span>${esc(name)} · Git diff</span><button class="icon-btn" id="gcfBackBtn" title="返回文件内容"><svg class="icon"><use href="#i-arrow-right"/></svg></button></div>
      <pre class="chat-files-code diff"><code>${esc(d.diff)}</code></pre>`;
    $("#gcfBackBtn")?.addEventListener("click", () => gcFilesPreview(rel, name));
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 群聊执行状态条（进行中常驻，完成 5 秒后自动收起） ----------
const gcRuns = new Map(); // taskId -> { groupId, chatId, assignee, title, startedAt, tools, tool, toolAt, finishedAt, ok }
const GC_RUN_STALE_MS = 20 * 60 * 1000;
let gcRunTick = null;
// 工具名 → 中文动作，让「正在做什么」一眼可读（未列出的用原工具名）
const GC_TOOL_LABELS = {
  bash: "执行命令", read: "读取文件", write: "写入文件", edit: "编辑文件",
  grep: "搜索内容", find: "查找文件", ls: "列出目录", glob: "匹配文件",
  web_fetch: "抓取网页", web_search: "网络搜索", http: "网络请求",
  browser: "操作浏览器", think: "思考分析", todo: "更新待办",
};
function gcToolLabel(name) {
  const n = String(name || "").trim();
  if (!n) return "";
  return GC_TOOL_LABELS[n.toLowerCase()] || n;
}
function gcRunStart(d) {
  if (!d?.taskId || !d.groupId) return;
  if (!gcRuns.has(d.taskId)) {
    gcRuns.set(d.taskId, {
      groupId: d.groupId, chatId: d.chatId || MAIN_CHAT_ID, assignee: d.assignee || "",
      title: "", startedAt: Date.now(), tools: 0, tool: "", toolAt: 0, finishedAt: 0, ok: true,
    });
  }
  gcRunRender();
}
function gcRunTool(d) {
  const r = d?.taskId && gcRuns.get(d.taskId);
  if (!r || r.finishedAt) return;
  if (d.phase === "start") {
    r.tools += 1;
    r.tool = d.name || "";
    r.toolAt = Date.now();
  }
  // 把当前工具同步到「正在回应」气泡，让用户看到具体在做什么，不再像卡死
  const wrap = gcPendingReplies.get(d.taskId);
  if (wrap?.isConnected && r.tool) {
    const tag = wrap.querySelector(".gc-stream-tag");
    if (tag && !tag.classList.contains("err")) { tag.classList.add("typing"); tag.innerHTML = gcStreamTagHtml(d.taskId); }
  }
  gcRunRender();
}
function gcRunFinish(taskId, ok = true) {
  const r = gcRuns.get(taskId);
  if (!r || r.finishedAt) return;
  r.finishedAt = Date.now();
  r.ok = ok !== false;
  gcRunRender();
  setTimeout(() => { gcRuns.delete(taskId); gcRunRender(); }, 5000);
}
/** 打开群聊时恢复：刷新页面后 SSE 的「开始」事件已经错过，用任务卡的 doing 状态补上 */
async function gcRestoreRunBar() {
  const gid = gcState.groupId, cid = gcState.chatId || MAIN_CHAT_ID;
  if (!gid) return;
  try {
    const all = await api("/api/org/tasks");
    (Array.isArray(all) ? all : []).forEach((t) => {
      if (t.status !== "doing" || t.groupId !== gid || (t.chatId || MAIN_CHAT_ID) !== cid) return;
      if (gcRuns.has(t.id)) return;
      const ts = Date.parse(t.startedAt || t.updatedAt || t.createdAt || "") || Date.now();
      gcRuns.set(t.id, { groupId: gid, chatId: cid, assignee: t.assignee || "", title: t.title || "", startedAt: ts, tools: 0, tool: "", toolAt: 0, finishedAt: 0, ok: true });
    });
    gcRunRender();
  } catch {}
}
function gcClearRunBar() {
  if (gcRunTick) { clearInterval(gcRunTick); gcRunTick = null; }
  $("#gcRunBar")?.classList.add("hidden");
}
function gcRunElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}
function gcRunRender() {
  const bar = $("#gcRunBar");
  if (!bar) return;
  if (!gcState.groupId) { gcClearRunBar(); return; }
  const cid = gcState.chatId || MAIN_CHAT_ID;
  const entries = [...gcRuns.entries()].filter(([, r]) => r.groupId === gcState.groupId && (r.chatId || MAIN_CHAT_ID) === cid);
  // SSE 丢事件时防卡死：超过 20 分钟仍无终态自动收尾
  entries.forEach(([id, r]) => { if (!r.finishedAt && Date.now() - r.startedAt > GC_RUN_STALE_MS) gcRunFinish(id, false); });
  if (!entries.length) { gcClearRunBar(); return; }
  const running = entries.filter(([, r]) => !r.finishedAt);
  const done = entries.filter(([, r]) => r.finishedAt).sort((a, b) => b[1].finishedAt - a[1].finishedAt);
  const picked = running[0] || done[0];
  if (!picked) { gcClearRunBar(); return; }
  const [id, r] = picked;
  const name = empById(r.assignee)?.name || r.assignee || "成员";
  const dur = gcRunElapsed((r.finishedAt || Date.now()) - r.startedAt);
  bar.classList.remove("hidden");
  bar.classList.toggle("done", !!r.finishedAt && r.ok);
  bar.classList.toggle("failed", !!r.finishedAt && !r.ok);
  // 正在执行给出具体动作 + 最近心跳，避免长任务看起来像卡死
  let text;
  if (r.finishedAt) {
    text = `${name} 已${r.ok ? "完成" : "结束"}回应 · 用时 ${dur}`;
  } else if (r.tool) {
    const since = r.toolAt ? `（${gcRunElapsed(Date.now() - r.toolAt)}前更新）` : "";
    text = `${name} 正在执行 ${gcToolLabel(r.tool)}${since}`;
  } else {
    text = `${name} 正在回应${r.title ? `「${r.title}」` : ""}`;
  }
  $("#gcRunText").textContent = text;
  $("#gcRunMeta").textContent = `${r.tools} 次工具 · ${dur}` + (running.length > 1 ? ` · 另有 ${running.length - 1} 个任务` : "");
  const openBtn = $("#gcRunOpen");
  if (openBtn) openBtn.onclick = () => viewTask(id);
  if (running.length && !gcRunTick) gcRunTick = setInterval(gcRunRender, 1000);
  if (!running.length && gcRunTick) { clearInterval(gcRunTick); gcRunTick = null; }
}

// ---------- 群 SOP：模板启动 / 阶段流转 / 实时状态 ----------
const SOP_STEP_LABELS = { pending: "待执行", doing: "执行中", done: "已完成", skipped: "已跳过", blocked: "已暂停" };

/** 同步服务端返回的多流程列表，保持当前选中项（失效则回退到第一条） */
function syncSopRuns(runs) {
  gcSopState.runs = Array.isArray(runs) ? runs : [];
  const found = gcSopState.runs.find((x) => x.id === gcSopState.activeRunId);
  gcSopState.activeRunId = found ? found.id : (gcSopState.runs[0]?.id || "");
  gcSopState.run = found || gcSopState.runs[0] || null;
  if (gcSopState.run && gcSopState.selectedStep >= gcSopState.run.steps.length) gcSopState.selectedStep = null;
}

async function gcSopLoad() {
  if (!gcState.groupId) return;
  try {
    const r = await api(`/api/org/groups/${encodeURIComponent(gcState.groupId)}/sop?chatId=${encodeURIComponent(gcState.chatId)}`);
    syncSopRuns(r.runs || (r.run ? [r.run] : []));
    gcSopState.templates = r.templates || [];
    gcSopRender();
  } catch (e) {
    const steps = $("#gcSopSteps");
    if (steps) steps.innerHTML = `<div class="gc-sop-empty">SOP 状态加载失败：${esc(e.message)}</div>`;
  }
}

/** 切换面板查看的流程 */
function gcSopSelect(runId) {
  gcSopState.activeRunId = runId;
  gcSopState.run = gcSopState.runs.find((x) => x.id === runId) || null;
  gcSopState.selectedStep = null;
  gcSopRender();
}

function gcSopToggle() {
  gcSopState.collapsed = !gcSopState.collapsed;
  gcSopRender();
}

/** 迷你条：摘要始终跟随当前流程，抽屉收起时也能看到进度（不占聊天区高度） */
function gcSopRenderMini(run) {
  const summaryEl = $("#gcSopMiniSummary"), progEl = $("#gcSopMiniProg");
  const miniEl = $("#gcSopMini");
  const done = run ? run.steps.filter((s) => s.status === "done").length : 0;
  if (summaryEl) {
    summaryEl.textContent = run
      ? `${run.templateName}${run.source === "dynamic" ? " · AI 编排" : ""} · ${run.goal || "（未填写目标）"}${run.status === "blocked" ? " · 已暂停" : ""}`
      : "未启用 SOP · 点击展开启动流程";
    summaryEl.title = summaryEl.textContent;
  }
  if (progEl) progEl.textContent = run ? `${done}/${run.steps.length}` : "";
  if (miniEl) miniEl.title = run ? "展开流程工作台（查看详情 / 推进阶段）" : "展开流程工作台（启动 SOP / AI 编排）";
}

function gcSopRender() {
  const panel = $("#gcSopPanel");
  if (!panel) return;
  panel.classList.toggle("open", !gcSopState.collapsed);
  $("#groupChatCard")?.classList.toggle("gc-sop-drawer-open", !gcSopState.collapsed);
  const scrim = $("#gcSopScrim");
  if (scrim) scrim.classList.toggle("hidden", gcSopState.collapsed);
  const miniEl = $("#gcSopMini");
  if (miniEl) miniEl.classList.toggle("hidden", !gcSopState.collapsed); // 抽屉展开时收起迷你条，避免两个标题重复
  const miniArrow = miniEl?.querySelector(".gc-sop-mini-arrow");
  if (miniArrow) miniArrow.style.transform = gcSopState.collapsed ? "rotate(-90deg)" : "rotate(90deg)";

  // 多流程切换条：仅在进行中流程 >= 1 时显示，当前选中的高亮
  const tabsEl = $("#gcSopTabs");
  if (tabsEl) {
    const runs = gcSopState.runs;
    tabsEl.innerHTML = runs.length
      ? `<span class="gc-sop-tabs-label">进行中 ${runs.length}</span>`
        + runs.map((x) => {
          const done = x.steps.filter((s) => s.status === "done").length;
          const st = x.status === "blocked" ? "paused" : x.status;
          return `<button type="button" class="gc-sop-tab ${st} ${x.id === gcSopState.activeRunId ? "active" : ""}" onclick="gcSopSelect('${esc(x.id)}')" title="${esc(x.goal || x.templateName)}">
            <span class="gc-sop-tab-name">${esc(x.templateName)}</span>
            <span class="gc-sop-tab-prog">${done}/${x.steps.length}</span>
          </button>`;
        }).join("")
        + `<button type="button" class="gc-sop-tab-add" onclick="openSopStart()" title="再启动一条流程">${icon("plus")}</button>`
      : "";
    tabsEl.classList.toggle("hidden", !runs.length);
  }

  const run = gcSopState.run;
  const nameEl = $("#gcSopName"), descEl = $("#gcSopDesc"), progEl = $("#gcSopProgress");
  const actionsEl = $("#gcSopActions"), stepsEl = $("#gcSopSteps"), detailEl = $("#gcSopDetail");
  const traceEl = $("#gcSopTrace");
  if (!run) {
    gcSopRenderMini(null);
    nameEl.textContent = "未启用 SOP";
    descEl.textContent = "按标准流程推进群内协作";
    progEl.innerHTML = "";
    actionsEl.innerHTML = `<button class="btn ghost btn-sm" onclick="openSopStart('template')"><svg class="icon"><use href="#i-layers"/></svg>启动 SOP</button>`
      + `<button class="btn ghost btn-sm" onclick="openSopStart('plan')" title="AI 自动拆解目标并组队"><svg class="icon"><use href="#i-zap"/></svg>AI 编排</button>`;
    stepsEl.innerHTML = `<div class="gc-sop-empty">选一个流程模板，或用「AI 编排」让 AI 自动拆解目标、组队执行。</div>`;
    detailEl.innerHTML = "";
    if (traceEl) traceEl.innerHTML = "";
    return;
  }
  gcSopRenderMini(run);

  const doneCount = run.steps.filter((s) => s.status === "done").length;
  const pct = Math.round((doneCount / Math.max(1, run.steps.length)) * 100);
  const statusLabel = { done: " · 已完成", stopped: " · 已终止", blocked: " · 已暂停" }[run.status] || "";
  // 模板名本身已是「AI 编排」时不再重复挂同名徽标，只保留带模型信息的 title
  const srcBadge = run.source === "dynamic" && !/AI\s*编排/.test(run.templateName || "")
    ? ` <span class="gc-sop-ai-badge" title="${esc(run.plannedBy ? `由 ${run.plannedBy} 编排` : "AI 编排")}${run.planNote ? ` · ${esc(run.planNote)}` : ""}">AI 编排</span>` : "";
  nameEl.innerHTML = `${esc(run.templateName)}${srcBadge}${statusLabel}`;
  descEl.textContent = run.goal || "（未填写目标）";
  progEl.innerHTML = `<span>${doneCount}/${run.steps.length}</span><div class="gc-sop-bar-track"><i style="width:${pct}%"></i></div>`;
  const paused = run.status === "blocked";
  const active = run.status === "running" || paused;
  // 暂停态给一个明确的「继续」主按钮：休眠/重启中断走断点续跑；阶段失败走重试当前阶段（前序不重跑）。
  // 同时隐藏「推进」——失败阶段不该被人工确认成完成。
  const continueBtn = paused
    ? run.interrupted
      ? `<button class="btn btn-sm gc-sop-continue-btn" onclick="gcSopAction('resume')" title="从中断的阶段继续执行，已完成阶段不重跑">▶ 继续</button>`
      : `<button class="btn btn-sm gc-sop-continue-btn" onclick="gcSopAction('retry')" title="重新派活当前失败的阶段，从暂停处继续；已完成阶段不重跑">▶ 继续</button>`
    : "";
  actionsEl.innerHTML = active
    ? continueBtn
      + (paused ? "" : `<button class="btn ghost btn-sm" onclick="gcSopAction('next')" title="确认当前阶段完成，进入下一步">推进</button>
       <button class="btn ghost btn-sm" onclick="gcSopAction('retry')" title="重新派活当前阶段">重试</button>`)
      + `<button class="btn ghost btn-sm" onclick="gcSopAction('skip')" title="跳过当前阶段">跳过</button>
       <button class="btn ghost btn-sm danger" onclick="gcSopAction('stop')">终止</button>`
    : `<button class="btn ghost btn-sm" onclick="openSopStart()">重新发起</button>`;

  stepsEl.innerHTML = run.steps.map((s, i) => {
    const who = empById(s.assignee)?.name || s.assignee || "待分配";
    const cls = [s.status, i === run.currentStep && active ? "current" : "", s.interrupted ? "interrupted" : ""].filter(Boolean).join(" ");
    const warn = s.assigneeMismatch ? `<span class="gc-sop-step-warn" title="${esc(s.assigneeReason || "岗位不匹配")}">!</span>` : "";
    const stateLabel = s.interrupted ? "已中断" : (SOP_STEP_LABELS[s.status] || s.status);
    const retryTag = s.attempt > 1 ? `<span class="gc-sop-step-attempt" title="已执行 ${s.attempt} 次">×${s.attempt}</span>` : "";
    return `<button type="button" class="gc-sop-step ${cls}" onclick="gcSopShowStep(${i})" title="${esc(s.name)}">
      <span class="gc-sop-step-no">${s.status === "done" ? "✓" : i + 1}</span>
      <span class="gc-sop-step-name">${esc(s.name)}${warn}${retryTag}</span>
      <span class="gc-sop-step-who">${esc(who)}</span>
      <span class="gc-sop-step-state">${stateLabel}</span>
    </button>`;
  }).join("");

  const idx = Number.isInteger(gcSopState.selectedStep) ? gcSopState.selectedStep : run.currentStep;
  const step = run.steps[idx];
  if (step) {
    const dur = gcSopDuration(step);
    const meta = [dur ? `耗时 ${dur}` : "", step.model ? `模型 ${esc(step.model)}` : "", step.attempt > 1 ? `第 ${step.attempt} 次` : ""].filter(Boolean).join(" · ");
    detailEl.innerHTML = `
      <div class="gc-sop-detail-head"><b>阶段 ${idx + 1} · ${esc(step.name)}</b><span>${esc(empById(step.assignee)?.name || step.assignee || "待分配")}${step.role ? ` · ${esc(step.role)}` : ""}${step.skill ? ` · /${esc(step.skill)}` : ""}</span></div>
      ${meta ? `<p class="gc-sop-detail-meta">${meta}</p>` : ""}
      ${paused && !step.interrupted ? `<p class="gc-sop-detail-pause"><svg class="icon"><use href="#i-alert"/></svg><span>流程已暂停：当前阶段执行失败。</span><b>点右上角「▶ 继续」</b>重新派活本阶段即可往下走（已完成阶段不重跑）；也可跳过或终止。</p>` : ""}
      ${step.interrupted ? `<p class="gc-sop-detail-warn"><svg class="icon"><use href="#i-alert"/></svg>此阶段因${run.interruptReason === "restart" ? "服务重启" : "休眠"}中断，点「▶ 继续 · 断点续跑」从此处继续（已完成阶段不重跑）</p>` : ""}
      ${step.assigneeMismatch ? `<p class="gc-sop-detail-warn"><svg class="icon"><use href="#i-alert"/></svg>${esc(step.assigneeReason || "岗位未匹配，由群 leader 代执行")}</p>` : ""}
      <p class="gc-sop-detail-instruction">${esc(gcSopInstruction(step, run.goal))}</p>
      ${step.acceptance ? `<p class="gc-sop-detail-accept"><b>验收：</b>${esc(step.acceptance)}</p>` : ""}
      ${step.status === "done" && step.result ? `<details class="gc-sop-result"><summary>查看阶段结论</summary><pre>${esc(String(step.result).slice(0, 4000))}</pre></details>` : ""}`;
  } else detailEl.innerHTML = "";

  // P2：执行轨迹时间线（含「执行中」实时行）
  if (traceEl) traceEl.innerHTML = gcSopTraceHtml(run);
  // 有执行中阶段时，每秒只刷新那一行的耗时/工具，不整块重绘
  const hasLive = run && run.status === "running" && (run.steps || []).some((s) => s.status === "doing");
  if (hasLive && !gcSopTraceTick) gcSopTraceTick = setInterval(gcSopTickLive, 1000);
  if (!hasLive && gcSopTraceTick) { clearInterval(gcSopTraceTick); gcSopTraceTick = null; }
}

/** 步骤耗时：后端算好的 startedAt/finishedAt，前端只做展示格式化 */
function gcSopDuration(step) {
  if (!step?.startedAt || !step?.finishedAt) return "";
  const d = Date.parse(step.finishedAt) - Date.parse(step.startedAt);
  if (!Number.isFinite(d) || d < 0) return "";
  return d < 1000 ? `${d}ms` : d < 60000 ? `${(d / 1000).toFixed(1)}s` : `${Math.floor(d / 60000)}m${Math.round((d % 60000) / 1000)}s`;
}

const SOP_TRACE_META = {
  start: { label: "启动", cls: "start" }, step_start: { label: "派活", cls: "run" },
  step_done: { label: "完成", cls: "done" }, step_failed: { label: "失败", cls: "fail" },
  interrupted: { label: "中断", cls: "warn" }, resumed: { label: "续跑", cls: "run" },
  retry: { label: "重试", cls: "run" }, revision: { label: "调整重跑", cls: "run" }, blocked: { label: "暂停", cls: "warn" },
  stopped: { label: "终止", cls: "fail" }, done: { label: "收尾", cls: "done" },
};
/** 渲染执行轨迹（老 run 无 trace 时给空提示） */
function gcSopLiveTraceHtml(run) {
  // 当前正在执行的阶段：实时插入一条「执行中」虚拟行（不落盘），让轨迹也能看到"现在在干嘛"
  if (!run || run.status !== "running") return "";
  const idx = Number.isInteger(run.currentStep) ? run.currentStep : (run.steps || []).findIndex((s) => s.status === "doing");
  const step = (run.steps || [])[idx];
  if (!step || step.status !== "doing") return "";
  const who = empById(step.assignee)?.name || step.assignee || "待分配";
  // 实时工具：按负责人反查正在跑的gcRuns（SOP 阶段任务也会触发 task_stream_start/task_tool）
  const live = gcSopLiveState(step);
  const bits = [`${idx + 1}/${run.steps.length}`, step.name, who, step.model].filter(Boolean).map(esc).join(" · ");
  const elapsed = step.startedAt ? gcSopElapsed(step.startedAt) : "";
  return `<li class="gc-sop-trace-item live" data-live="1" data-step="${idx}">
    <span class="gc-sop-trace-dot"></span>
    <span class="gc-sop-trace-label">执行中</span>
    <span class="gc-sop-trace-body"><b>${bits}</b><em class="gc-sop-live-line">${live}${elapsed ? ` · 已耗时 ${esc(elapsed)}` : ""}</em></span>
    <time>现在</time>
  </li>`;
}
/** 当前阶段的实时状态文案：正在执行 <工具> / 正在回应 */
function gcSopLiveState(step) {
  for (const [, r] of gcRuns) {
    if (r.finishedAt) continue;
    if (r.assignee && step.assignee && r.assignee === step.assignee) {
      return r.tool ? `正在执行 ${gcToolLabel(r.tool)}` : "正在回应";
    }
  }
  return "正在回应";
}
/** 实时耗时文案（startedAt 至今） */
function gcSopElapsed(startedAt) {
  const t = Date.parse(startedAt || "");
  if (!Number.isFinite(t)) return "";
  const ms = Math.max(0, Date.now() - t);
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(s / 3600)}h${String(Math.floor(s % 3600 / 60)).padStart(2, "0")}m`;
}
/** 每秒只刷新轨迹里「执行中」那一行的耗时/工具，避免整块重绘闪烁 */
function gcSopTickLive() {
  const box = $("#gcSopTrace");
  const liveEl = box?.querySelector(".gc-sop-trace-item.live");
  if (!box || !liveEl) return;
  const run = gcSopState.run;
  if (!run || run.status !== "running") return;
  const idx = Number(liveEl.dataset.step || 0);
  const step = (run.steps || [])[idx];
  if (!step || step.status !== "doing") return;
  const live = gcSopLiveState(step);
  const elapsed = step.startedAt ? ` · 已耗时 ${gcSopElapsed(step.startedAt)}` : "";
  const line = liveEl.querySelector(".gc-sop-live-line");
  if (line) line.textContent = `${live}${elapsed}`;
}
/** 渲染执行轨迹（老 run 无 trace 时给空提示） */
function gcSopTraceHtml(run) {
  const trace = Array.isArray(run.trace) ? run.trace : [];
  const live = gcSopLiveTraceHtml(run);
  if (!trace.length && !live) return `<div class="gc-sop-trace-empty">尚无执行轨迹记录（后续阶段开始后会显示）</div>`;
  const fmtTime = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("zh-CN", { hour12: false }); };
  const rows = trace.slice().reverse().map((t) => {
    const m = SOP_TRACE_META[t.event] || { label: t.event, cls: "" };
    const dur = t.durationMs ? (t.durationMs < 1000 ? `${t.durationMs}ms` : `${(t.durationMs / 1000).toFixed(1)}s`) : "";
    const bits = [t.stepName, t.actor, t.model, dur].filter(Boolean).map(esc).join(" · ");
    return `<li class="gc-sop-trace-item ${m.cls}">
      <span class="gc-sop-trace-dot"></span>
      <span class="gc-sop-trace-label">${m.label}</span>
      <span class="gc-sop-trace-body">${bits ? `<b>${bits}</b>` : ""}${t.detail ? `<em>${esc(t.detail)}</em>` : ""}</span>
      <time>${fmtTime(t.at)}</time>
    </li>`;
  }).join("");
  const total = trace.length + (live ? 1 : 0);
  return `<details class="gc-sop-trace-box" open><summary>执行轨迹 <span>${total}</span></summary><ul>${live}${rows}</ul></details>`;
}

/** 展示用：把模板里的 {{goal}} 占位符替换成本次目标（前序结果不在 run 上逐字保存，保留占位说明） */
function gcSopInstruction(step, goal) {
  return String(step.instruction || "（无指令）")
    .replace(/\{\{goal\}\}/g, goal || "（未提供目标）")
    .replace(/\{\{prev\}\}/g, "（前序阶段结果）");
}

/** 点击步骤查看该阶段详情 */
function gcSopShowStep(index) {
  gcSopState.selectedStep = index;
  gcSopRender();
}

/** 手动推进 / 跳过 / 重试 / 终止 */
async function gcSopAction(action) {
  if (gcSopState.busy) return;
  const meta = {
    next: { title: "确认推进", message: "确认当前阶段已完成，进入下一阶段？", okText: "确认推进", tone: "info", icon: "arrow-right" },
    skip: { title: "跳过当前阶段", message: "当前阶段会被标记为「已跳过」，直接进入下一阶段。", okText: "确认跳过", tone: "warn", icon: "alert" },
    retry: { title: "继续执行当前阶段", message: "会重新派活当前阶段，原阶段结果将被覆盖；已完成的阶段不会重跑。", okText: "继续", tone: "info", icon: "refresh" },
    resume: { title: "断点续跑", message: "从被中断的阶段继续执行，之前已完成的阶段不会重跑。", okText: "断点续跑", tone: "info", icon: "refresh" },
    stop: { title: "终止 SOP 流程", message: "流程将停止，后续阶段不再自动执行。", okText: "确认终止", tone: "danger", icon: "x" },
  }[action];
  if (meta && !await appConfirm({ ...meta, subtitle: `群 SOP · ${gcSopState.run?.templateName || ""}`, safe: false })) return;
  gcSopState.busy = true;
  try {
    const r = await api(`/api/org/groups/${encodeURIComponent(gcState.groupId)}/sop`, {
      method: "POST", body: JSON.stringify({ unlocked: true, action, runId: gcSopState.activeRunId, chatId: gcState.chatId }),
    });
    syncSopRuns(r.runs || (r.run ? [r.run] : []));
    gcSopState.selectedStep = null;
    gcSopRender();
    toast(r.note || "SOP 已更新", "ok");
  } catch (e) { toast(e.message, "err"); }
  finally { gcSopState.busy = false; }
}

function openSopStart(mode = "template") {
  const modal = $("#sopStartModal");
  if (!modal) return;
  gcSopState.mode = mode === "plan" ? "plan" : "template";
  gcSopState.plan = null; gcSopState.planRisk = null;
  switchSopMode(gcSopState.mode);
  if (gcSopState.mode === "template") {
    if (!gcSopState.templates.length) {
      toast("模板还在加载，请稍后再试", "err");
      gcSopLoad();
      return;
    }
    gcSopState.selectedTpl = gcSopState.selectedTpl || gcSopState.templates[0].id;
    renderSopTemplates();
  } else {
    const pi = $("#planGoalInput");
    if (pi) pi.value = planGoalSuggestion();
    loadPlanModelOptions();
    renderPlanPreview();
    loadPlanSettings();
  }
  // 自动带入群里最近一条发言作为目标，用户可直接改或留空（服务端也会兜底）
  const goalInput = $("#sopGoalInput");
  if (goalInput) goalInput.value = gcState.lastUserText || "";
  modal.classList.remove("hidden");
  setTimeout(() => (gcSopState.mode === "plan" ? $("#planGoalInput") : goalInput)?.focus(), 80);
}
function closeSopStart() {
  $("#sopStartModal")?.classList.add("hidden");
  clearInterval(planLoadingTimer); // 关闭弹窗时停掉生成状态轮播，避免空转
  planLoadingTimer = null;
}

function switchSopMode(mode) {
  gcSopState.mode = mode === "plan" ? "plan" : "template";
  $("#sopModeTabs")?.querySelectorAll(".sop-mode-tab").forEach((b) =>
    b.classList.toggle("active", b.dataset.mode === gcSopState.mode));
  $("#sopTemplatePane")?.classList.toggle("hidden", gcSopState.mode !== "template");
  $("#sopPlanPane")?.classList.toggle("hidden", gcSopState.mode !== "plan");
  $("#sopGoalRow")?.classList.toggle("hidden", gcSopState.mode === "plan");
  $("#sopPreview")?.classList.toggle("hidden", gcSopState.mode === "plan");
  const startBtn = $("#sopStartBtn");
  if (startBtn) {
    startBtn.classList.toggle("hidden", gcSopState.mode === "plan");
  }
  const hint = $("#sopFootHint");
  if (hint) hint.innerHTML = gcSopState.mode === "plan"
    ? '<svg class="icon"><use href="#i-zap"/></svg> AI 编排 · 敏感步骤需确认'
    : '<svg class="icon"><use href="#i-shield"/></svg> 每阶段完成后自动流转';
}

async function loadPlanSettings() {
  try {
    const s = await api("/api/org/sop/plan-settings");
    const hint = $("#planCostHint");
    if (hint) hint.textContent = s.confirmSensitive
      ? `生成后默认直接启动；含敏感操作的步骤需你确认 · 每日上限 ${s.dailyLimit}`
      : `自动生成并启动（敏感确认已关闭）· 每日上限 ${s.dailyLimit}`;
  } catch {}
}

/** AI 编排：只在群内最后发言是「实质任务」时才预填目标，纯确认/@ 招呼一律留空 */
function planGoalSuggestion() {
  const raw = String(gcState.lastUserText || "").trim();
  if (!raw) return "";
  // 去掉 @某人 前缀后判断
  const body = raw.replace(/^@[^\s]+\s*/g, "").trim();
  if (!body || body.length < 12) return "";
  // 纯确认/寒暄短句，不作为编排目标
  if (/^(好的|好|收到| ok|okay|嗯|行|可以|明白|了解|同意|确认|谢谢|感谢|是的|对|没问题|辛苦了|已处理|已完成)[。！!~～.\s]*$/i.test(body)) return "";
  return raw;
}

/** AI 编排：已配置模型列表（用于指定编排模型），沿用触发器的缓存口径 */
let planModelOptions = null;
async function loadPlanModelOptions() {
  const sel = $("#planModelSelect");
  if (!sel) return;
  if (!planModelOptions) {
    try {
      const data = await api("/api/models/configured");
      planModelOptions = (data.providers || []).map((p) =>
        `<optgroup label="${esc(p.label)}">${(p.models || []).map((m) =>
          `<option value="${esc(p.id)}|${esc(m.id)}">${esc(m.name || m.id)} · ${esc(p.id)}</option>`).join("")}</optgroup>`).join("");
    } catch { planModelOptions = ""; }
  }
  sel.innerHTML = `<option value="">系统默认（跟随设置）</option>${planModelOptions}`;
}

/** AI 编排：岗位下拉（内置+自定义岗位，value=岗位id，文案=中文名） */
let planRoleOptions = null;
async function loadPlanRoleOptions() {
  if (planRoleOptions) return planRoleOptions;
  try {
    const roles = await api("/api/org/roles");
    planRoleOptions = (Array.isArray(roles) ? roles : []).map((r) =>
      ({ id: r.id, label: r.label || r.id }));
  } catch { planRoleOptions = []; }
  return planRoleOptions;
}

let planLoadingTimer = null;

/** 生成计划时的可见状态：按钮转圈 + 预览区骨架/轮播文案，避免"以为卡死" */
function planSetGenerating(on) {
  const btn = $("#planGenBtn"), regen = $("#planRegenBtn");
  for (const b of [btn, regen]) {
    if (!b) continue;
    b.disabled = !!on;
    b.innerHTML = on
      ? '<span class="plan-spinner"></span>正在生成…'
      : b === btn
        ? '<svg class="icon"><use href="#i-zap"/></svg>生成计划'
        : '<svg class="icon"><use href="#i-refresh"/></svg>重新生成';
  }
  clearInterval(planLoadingTimer);
  planLoadingTimer = null;
  if (!on) return;
  const steps = ["正在理解目标…", "正在拆解阶段…", "正在匹配负责人…", "正在校验敏感操作…"];
  let i = 0;
  const paint = () => {
    const el = $("#planLoadingStatus");
    if (el) el.textContent = steps[i % steps.length];
    i++;
  };
  const box = $("#planPreview");
  if (box) {
    box.innerHTML = `<div class="plan-loading">
      <div class="plan-loading-head"><span class="plan-spinner big"></span><b>AI 正在生成计划</b></div>
      <p class="plan-loading-status" id="planLoadingStatus">${steps[0]}</p>
      <div class="plan-skeleton">
        <div class="plan-skel-card"><i></i><i></i><i></i></div>
        <div class="plan-skel-card"><i></i><i></i><i></i></div>
      </div>
      <p class="plan-loading-tip">模型拆解通常需要几十秒，请保持弹窗打开；结果会自动显示在这里</p>
    </div>`;
    box.scrollTop = 0;
  }
  i = 1;
  planLoadingTimer = setInterval(paint, 2400);
}

/** 调规划器生成计划（不派活），渲染成可编辑卡片 */
async function generatePlan() {
  if (gcSopState.busy) return;
  const goal = String($("#planGoalInput")?.value || "").trim();
  if (!goal) { toast("请先填写目标", "err"); return; }
  gcSopState.busy = true;
  planSetGenerating(true);
  try {
    const pick = String($("#planModelSelect")?.value || "");
    const [provider, modelId] = pick.includes("|") ? pick.split("|") : ["", ""];
    const r = await api(`/api/org/groups/${encodeURIComponent(gcState.groupId)}/sop/plan`, {
      method: "POST",
      body: JSON.stringify({ unlocked: true, goal, chatId: gcState.chatId, provider, modelId }),
    });
    await loadPlanRoleOptions();
    gcSopState.plan = r.plan;
    gcSopState.planRisk = r.risk;
    gcSopState.plannedBy = r.model;
    renderPlanPreview();
    toast(r.needsConfirm ? "计划已生成，含敏感操作需确认后启动" : "计划已生成，可直接启动", r.needsConfirm ? "warn" : "ok");
  } catch (e) {
    renderPlanPreview(); // 失败时恢复上一次的计划/空态，别停在骨架上
    toast(`生成失败：${e.message}`, "err");
  } finally {
    gcSopState.busy = false;
    planSetGenerating(false);
  }
}

function renderPlanPreview() {
  const box = $("#planPreview");
  if (!box) return;
  const plan = gcSopState.plan;
  if (!plan) {
    box.innerHTML = '<div class="plan-empty">填写目标后点「生成计划」，AI 会拆解阶段并匹配员工</div>';
    return;
  }
  const risk = gcSopState.planRisk || { risky: false, reasons: [] };
  const emps = planEmployees();
  const opts = emps.map((e) => `<option value="${esc(e.id)}">${esc(e.name)} · ${esc(e.role || "")}</option>`).join("");
  const roleOpts = (planRoleOptions || []).map((r) =>
    `<option value="${esc(r.id)}">${esc(r.label)}</option>`).join("");
  let html = "";
  if (plan.note) html += `<div class="plan-note"><svg class="icon"><use href="#i-info"/></svg>${esc(plan.note)}</div>`;
  if (Array.isArray(plan.warnings) && plan.warnings.length)
    html += `<div class="plan-warn">校验提示：${esc(plan.warnings.join("；"))}</div>`;
  if (risk.risky) html += `<div class="plan-risk"><svg class="icon"><use href="#i-alert"/></svg>含敏感操作：${esc(risk.reasons.join("；"))}</div>`;
  html += (plan.steps || []).map((s, i) => {
    const risky = (risk.riskySteps || []).includes(i);
    return `<div class="plan-step ${risky ? "risky" : ""}">
      <div class="plan-step-head">
        <span class="plan-step-no">${i + 1}</span>
        <input class="plan-step-name" value="${esc(s.name)}" onchange="planStepEdit(${i},'name',this.value)" placeholder="阶段名" maxlength="80">
        ${risky ? '<span class="plan-risk-tag">敏感</span>' : ""}
        <button class="icon-btn" title="上移" ${i === 0 ? "disabled" : ""} onclick="planStepMove(${i},-1)"><svg class="icon"><use href="#i-chevron" style="transform:rotate(-90deg)"/></svg></button>
        <button class="icon-btn" title="下移" onclick="planStepMove(${i},1)"><svg class="icon"><use href="#i-chevron" style="transform:rotate(90deg)"/></svg></button>
        <button class="icon-btn" title="删除阶段" onclick="planStepRemove(${i})"><svg class="icon"><use href="#i-trash"/></svg></button>
      </div>
      <div class="plan-step-fields">
        <label>负责人 <select onchange="planStepEdit(${i},'assignee',this.value)"><option value="">按岗位自动选人</option>${opts.replace(`value="${esc(s.assignee)}"`, `value="${esc(s.assignee)}" selected`)}</select></label>
        <label>岗位 <select onchange="planStepEdit(${i},'role',this.value)"><option value="">不指定</option>${roleOpts.replace(`value="${esc(s.role)}"`, `value="${esc(s.role)}" selected`)}</select></label>
      </div>
      <textarea class="plan-step-inst" onchange="planStepEdit(${i},'instruction',this.value)" placeholder="具体指令：输入、动作、产出" rows="2">${esc(s.instruction)}</textarea>
      <input class="plan-step-accept" value="${esc(s.acceptance || "")}" onchange="planStepEdit(${i},'acceptance',this.value)" placeholder="验收标准（选填）" maxlength="1000">
    </div>`;
  }).join("");
  html += `<div class="plan-actions">
    <button class="btn" id="planRegenBtn" onclick="generatePlan()"><svg class="icon"><use href="#i-refresh"/></svg>重新生成</button>
    <button class="btn primary" id="planConfirmBtn" onclick="confirmDynamicStart()"><svg class="icon"><use href="#i-zap"/></svg>${risk.risky ? "确认敏感操作并启动" : "直接启动"}</button>
  </div>`;
  box.innerHTML = html;
}

function planStepEdit(i, key, value) {
  if (!gcSopState.plan?.steps?.[i]) return;
  gcSopState.plan.steps[i][key] = value;
  if (key === "assignee" || key === "instruction") {
    const employees = planEmployees();
    gcSopState.planRisk = assessPlanRiskLocal(gcSopState.plan.steps, employees);
    renderPlanPreview();
  }
}

/** AI 编排：拿活跃员工列表（群聊页可能未加载 orgData，多来源兜底） */
function planEmployees() {
  const all = companyData?.employees || employeesCache || orgData?.employees || [];
  return (Array.isArray(all) ? all : []).filter((e) => e.status !== "archived");
}

function assessPlanRiskLocal(steps, employees) {
  const patterns = [/rm\s+-[rf]{1,2}\b/i, /git\s+push\b/i, /git\s+reset\s+--hard/i, /curl\s+[^\n]*-X\s*(post|put|delete)/i, /wget\s/i, /sudo\b/i, /drop\s+table/i, /truncate\s+table/i, /delete\s+from/i, /删除.{0,12}(会话|数据库|全部|所有)/i, /清空.{0,12}(数据库|会话)/i, /shutdown\b/i, /poweroff\b/i, /kill\s+-9\b/i, /npm\s+publish\b/i, /brew\s+install/i, /apt(-get)?\s+(install|remove)/i];
  const riskySteps = [], reasons = [];
  (steps || []).forEach((s, i) => {
    const rs = [];
    const text = `${s.name || ""} ${s.instruction || ""} ${s.acceptance || ""}`;
    const hit = patterns.find((re) => re.test(text));
    if (hit) rs.push(`指令含敏感操作（${hit.source}）`);
    const emp = employees.find((e) => e.id === s.assignee);
    if (emp?.permissions?.commands === "full") rs.push("员工拥有完整命令权限");
    if (emp?.permissions?.network === "allow") rs.push("员工拥有无限制网络权限");
    if (rs.length) { riskySteps.push(i); reasons.push(`第 ${i + 1} 步「${s.name || "未命名"}」：${rs.join("；")}`); }
  });
  return { risky: riskySteps.length > 0, riskySteps, reasons };
}

function planStepMove(i, dir) {
  const steps = gcSopState.plan?.steps;
  if (!steps) return;
  const j = i + dir;
  if (j < 0 || j >= steps.length) return;
  [steps[i], steps[j]] = [steps[j], steps[i]];
  renderPlanPreview();
}
function planStepRemove(i) {
  if (!gcSopState.plan?.steps) return;
  gcSopState.plan.steps.splice(i, 1);
  gcSopState.planRisk = assessPlanRiskLocal(gcSopState.plan.steps, planEmployees());
  renderPlanPreview();
}

async function confirmDynamicStart() {
  if (gcSopState.busy || !gcSopState.plan) return;
  gcSopState.busy = true; // 先占住，避免确认弹窗打开期间重复点击
  const btn = $("#planConfirmBtn");
  const btnHtml = btn?.innerHTML || "";
  const risk = gcSopState.planRisk || { risky: false };
  let confirmed = false;
  if (risk.risky) {
    // 不用浏览器原生 confirm：嵌入式窗口会静默拦截，点了像没反应
    confirmed = await appConfirm({
      title: "确认敏感操作",
      subtitle: "此计划含敏感步骤，确认后才会派发给员工执行",
      message: (risk.reasons || ["含敏感操作"]).join("；"),
      detail: `共 ${gcSopState.plan.steps?.length || 0} 个阶段 · 编排模型 ${gcSopState.plannedBy || "系统默认"}`,
      tone: "warn",
      icon: "alert",
      okText: "确认并启动",
      safe: false,
    });
    if (!confirmed) { gcSopState.busy = false; return; }
  }
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="plan-spinner"></span>正在启动…'; }
  try {
    const r = await api(`/api/org/groups/${encodeURIComponent(gcState.groupId)}/sop`, {
      method: "POST",
      body: JSON.stringify({
        unlocked: true, action: "start", mode: "dynamic",
        plan: gcSopState.plan, plannedBy: gcSopState.plannedBy || "manual",
        confirmed, chatId: gcState.chatId,
      }),
    });
    syncSopRuns(r.runs || (r.run ? [r.run] : []));
    gcSopState.activeRunId = r.run.id;
    gcSopState.run = r.run;
    gcSopState.selectedStep = null;
    closeSopStart();
    $("#planGoalInput").value = "";
    gcSopRender();
    toast(`AI 编排已启动「${r.run.templateName}」，第一阶段已派活`, "ok");
  } catch (e) {
    toast(e.message, "err");
  } finally {
    gcSopState.busy = false;
    if (btn) { btn.disabled = false; btn.innerHTML = btnHtml; }
  }
}

function renderSopTemplates() {
  const list = $("#sopTemplateList");
  if (!list) return;
  list.innerHTML = gcSopState.templates.map((t) => `
    <button type="button" class="sop-tpl ${t.id === gcSopState.selectedTpl ? "active" : ""}" onclick="selectSopTemplate('${esc(t.id)}')">
      <b>${esc(t.name)}</b><span>${esc(t.description || "")}</span><em>${(t.steps || []).length} 阶段</em>
    </button>`).join("");
  const tpl = gcSopState.templates.find((t) => t.id === gcSopState.selectedTpl);
  const preview = $("#sopPreview");
  if (preview) {
    preview.innerHTML = tpl ? `<div class="sop-preview-label">阶段顺序</div><div class="sop-preview-steps">${(tpl.steps || []).map((s, i) => `<span><i>${i + 1}</i>${esc(s.name)}</span>`).join("")}</div>` : "";
  }
}
function selectSopTemplate(id) {
  gcSopState.selectedTpl = id;
  renderSopTemplates();
}

async function confirmSopStart() {
  if (gcSopState.busy) return;
  const goal = String($("#sopGoalInput")?.value || "").trim(); // 可留空，服务端自动取群最近发言
  if (!gcSopState.selectedTpl) { toast("请选择流程模板", "err"); return; }
  gcSopState.busy = true;
  try {
    const r = await api(`/api/org/groups/${encodeURIComponent(gcState.groupId)}/sop`, {
      method: "POST", body: JSON.stringify({ unlocked: true, action: "start", templateId: gcSopState.selectedTpl, goal, chatId: gcState.chatId }),
    });
    syncSopRuns(r.runs || (r.run ? [r.run] : []));
    gcSopState.activeRunId = r.run.id; // 切到刚启动的流程
    gcSopState.run = r.run;
    gcSopState.selectedStep = null;
    closeSopStart();
    $("#sopGoalInput").value = "";
    gcSopRender();
    toast(`已启动「${r.run.templateName}」，第一阶段已派活`, "ok");
  } catch (e) { toast(e.message, "err"); }
  finally { gcSopState.busy = false; }
}

// ---------- 任务看板 ----------
// 自主工作（定时巡检）每轮都会建一张任务卡，日积月累会把人工任务淹没。
// 看板分三个视图：人工任务（默认）/ 自主工作（运行记录）/ 全部（原样）。
const TASK_SCOPE_KEY = "pi-admin-task-scope";
const TASK_DAYS_KEY = "pi-admin-task-recent-days";
const TASK_DAYS_DEFAULT = "14";
const TASK_SCOPES = ["human", "auto", "all"];
const AUTO_BAD_STATUS = ["timeout", "failed", "cancelled", "aborted", "blocked"];
let taskScope = "human";
let autoRunLimit = 12;
try {
  const savedScope = localStorage.getItem(TASK_SCOPE_KEY);
  if (TASK_SCOPES.includes(savedScope)) taskScope = savedScope;
} catch {}

/** 只认触发器直接发起的巡检任务；群聊/SOP/派发出去的工单不算自主工作 */
function isAutoTask(t) {
  return !!(t && (t.source === "trigger" || t.triggerId || (t.tags || []).includes("autonomous")));
}
function setTaskScope(scope) {
  if (!TASK_SCOPES.includes(scope)) return;
  taskScope = scope;
  autoRunLimit = 12;
  try { localStorage.setItem(TASK_SCOPE_KEY, scope); } catch {}
  renderBoard();
}
function taskMoreAutoRuns() { autoRunLimit += 20; renderBoard(); }

/** 顶部摘要：隐藏自主任务卡，但不隐藏它「在不在跑、跑得好不好」 */
function renderAutoTaskBar() {
  const seg = $("#taskScopeSeg");
  if (seg) [...seg.querySelectorAll(".atb-btn")].forEach((b) => b.classList.toggle("active", b.dataset.scope === taskScope));
  const box = $("#autoTaskSummary");
  if (!box) return;
  const autos = (taskBoards || []).filter(isAutoTask);
  if (!autos.length) { box.innerHTML = `<span class="atb-muted">暂无自主工作</span>`; return; }
  const dayAgo = Date.now() - 24 * 3600000;
  const recent = autos.filter((t) => new Date(t.createdAt || 0).getTime() >= dayAgo);
  const ok = recent.filter((t) => t.status === "done").length;
  const bad = recent.filter((t) => AUTO_BAD_STATUS.includes(t.status)).length;
  const running = autos.filter((t) => t.status === "doing").length;
  const lastAt = autos.reduce((m, t) => (t.createdAt || "") > m ? t.createdAt : m, "");
  const parts = [
    `<span class="atb-stat">近 24h 自主运行 <b>${recent.length}</b> 次</span>`,
    `<span class="atb-stat atb-ok">成功 ${ok}</span>`,
    `<span class="atb-stat ${bad ? "atb-bad" : "atb-muted"}">异常 ${bad}</span>`,
  ];
  if (running) parts.push(`<span class="atb-stat atb-running"><span class="atb-pulse"></span>运行中 ${running}</span>`);
  parts.push(`<span class="atb-stat atb-muted">最近 ${esc(fmtTime(lastAt))}</span>`);
  if (taskScope === "human") parts.push(`<span class="atb-stat atb-muted">· 看板已收起 ${autos.length} 条巡检记录</span>`);
  box.innerHTML = parts.join("");
}

/** 自主工作视图：统计 + 异常/正常分组的紧凑运行记录，不再平铺成上百张同名卡片 */
function renderAutoRuns(board) {
  board.classList.add("board-auto");
  const list = taskFiltered().slice().sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  const bad = list.filter((t) => AUTO_BAD_STATUS.includes(t.status));
  const good = list.filter((t) => !AUTO_BAD_STATUS.includes(t.status) && t.status !== "doing");
  const running = list.filter((t) => t.status === "doing");
  const stats = [
    ["累计运行", list.length, ""],
    ["异常 / 超时", bad.length, bad.length ? "warn" : ""],
    ["正常完成", good.length, "ok"],
    ["正在执行", running.length, ""],
  ];
  const row = (t) => {
    const badS = AUTO_BAD_STATUS.includes(t.status);
    const cls = t.status === "doing" ? "running" : badS ? "bad" : "ok";
    return `<div class="auto-run-row" onclick="viewTask('${esc(t.id)}')">
      <span class="arr-time">${esc(fmtTime(t.createdAt))}</span>
      <span class="arr-status ${cls}">${esc(taskStatusLabel(t.status))}</span>
      <span class="arr-title" title="${esc(t.title)}">${esc(t.title)}</span>
      <span class="arr-open">详情 ›</span>
    </div>`;
  };
  const group = (title, items, empty) => {
    const shown = items.slice(0, autoRunLimit);
    const more = items.length > shown.length
      ? `<div class="auto-run-more"><button class="btn ghost btn-sm" onclick="taskMoreAutoRuns()">显示更多（还有 ${items.length - shown.length} 条）</button></div>` : "";
    return `<div class="auto-run-group"><div class="auto-run-head">${title}<span class="badge">${items.length}</span></div>
      ${shown.length ? shown.map(row).join("") : `<div class="board-empty">${empty}</div>`}${more}</div>`;
  };
  board.innerHTML = `<div class="auto-run-panel">
    <div class="auto-run-stats">${stats.map(([label, num, cls]) => `<div class="auto-run-stat ${cls}"><div class="ars-num">${num}</div><div class="ars-label">${label}</div></div>`).join("")}</div>
    ${group("异常 / 需关注", bad, "近况无异常")}
    ${running.length ? group("正在执行", running, "") : ""}
    ${group("正常运行记录", good, "暂无运行记录")}
    <div class="atb-muted" style="font-size:11px">这里只显示自主工作本身；它派发出去的工单属于人工任务，在「人工任务」视图中查看。</div>
  </div>`;
}
async function loadTasks() {
  await loadCompany();
  const tasks = companyData.tasks || [];
  taskBoards = tasks;
  // 填充筛选下拉
  const sel = $("#taskFilterAssignee");
  if (sel) sel.innerHTML = `<option value="">全部负责人</option>` + (companyData.employees || []).map((e) => `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join("");
  renderBoard();
}
function taskFiltered() {
  const fa = $("#taskFilterAssignee")?.value || "";
  const fp = $("#taskFilterPriority")?.value || "";
  const fk = ($("#taskFilterKeyword")?.value || "").toLowerCase();
  const daysRaw = $("#taskRecentDays")?.value;
  const days = daysRaw === "" || daysRaw == null ? null : Math.max(1, Number(daysRaw) || 0);
  const cutoff = days ? Date.now() - days * 86400000 : null;
  const terminal = (s) => ["done", "blocked", "cancelled", "timeout", "failed", "aborted"].includes(s);
  const anchorTime = (t) => {
    const ts = t.doneAt || t.updatedAt || t.createdAt;
    const n = ts ? new Date(ts).getTime() : NaN;
    return Number.isFinite(n) ? n : 0;
  };
  return taskBoards.filter((t) => {
    // 视图分流：默认隐藏定时巡检任务卡；「自主工作」视图反过来只留巡检任务
    if (taskScope === "human" && isAutoTask(t)) return false;
    if (taskScope === "auto" && !isAutoTask(t)) return false;
    if (fa && t.assignee !== fa) return false;
    if (fp && t.priority !== fp) return false;
    if (fk && !t.title.toLowerCase().includes(fk)) return false;
    // 终态任务按完成/更新时间限制天数；自主工作视图用自己的「显示更多」分页，不受此限
    if (taskScope !== "auto" && cutoff && terminal(t.status) && anchorTime(t) < cutoff) return false;
    return true;
  });
}
function clearRecentDays() { const el = $("#taskRecentDays"); if (el) { el.value = ""; saveTaskDays(); renderBoard(); } }
/** 终态任务天数：刷新后保留上次选择，未设置过则用默认 14 天 */
function loadTaskDays() {
  const el = $("#taskRecentDays");
  if (!el) return;
  let saved = null;
  try { saved = localStorage.getItem(TASK_DAYS_KEY); } catch {}
  el.value = saved === null ? TASK_DAYS_DEFAULT : saved;
}
function saveTaskDays() {
  const el = $("#taskRecentDays");
  if (!el) return;
  try { localStorage.setItem(TASK_DAYS_KEY, el.value); } catch {}
}
function renderBoard() {
  const board = $("#taskBoard");
  if (!board) return;
  renderAutoTaskBar();
  if (taskScope === "auto") { renderAutoRuns(board); return; }
  board.classList.remove("board-auto");
  const cols = [["todo","待执行","grid"],["doing","执行中","activity"],["review","待确认","eye"],["done","执行完成","circle-check"],["blocked","受阻/异常","circle-alert"]];
  const dotColor = { todo: "var(--text-3)", doing: "var(--state-running)", review: "var(--amber)", done: "var(--green)", blocked: "var(--red)" };
  const list = taskFiltered();
  board.innerHTML = cols.map(([key, label]) => {
    const group = list.filter((t) => key === "blocked"
      ? ["blocked", "cancelled", "timeout", "failed", "aborted"].includes(t.status)
      : t.status === key);
    const cards = group.map((t) => {
      const running = key === "doing";
      const timeHint = [
        t.createdAt ? `创建 ${fmtTime(t.createdAt)}` : null,
        t.doneAt ? `完成 ${fmtTime(t.doneAt)}` : null,
      ].filter(Boolean).join(" · ");
      return `<div class="task-card ${running ? "running" : ""}" onclick="viewTask('${esc(t.id)}')"><div class="task-card-top"><span class="prio ${esc(t.priority)}">${esc(t.priority)}</span>${running ? `<span class="running-pulse"></span>` : ""}<span class="badge" style="margin-left:auto">${esc(t.source === "trigger" ? "自动" : t.source === "group" ? "团队" : "手动")}</span></div><h4>${esc(t.title)}</h4><div class="t-assignee">${icon("users")}${esc(t.assignee ? empName(t.assignee) : t.groupId ? "团队:" + (companyData.groups || []).find((g) => g.id === t.groupId)?.name || t.groupId : "未指派")}</div><div class="t-time" title="${esc(timeHint || "无时间记录")}">${icon("clock")}${fmtSessionTime(t.createdAt)}</div>${t.tags?.length ? `<div class="t-tags">${t.tags.slice(0,3).map((tag) => `<span class="t-tag">${esc(tag)}</span>`).join("")}</div>` : ""}${t.sessionFile ? `<div class="t-session-actions"><button class="t-session-btn" title="跳转到会话中心打开最新会话" onclick='event.stopPropagation();openTaskSession(${JSON.stringify(t.sessionFile)},${JSON.stringify("任务 · " + t.title)},"jump")'>${icon("external")}跳转会话</button><button class="t-session-btn" title="弹窗打开最新会话" onclick='event.stopPropagation();openTaskSession(${JSON.stringify(t.sessionFile)},${JSON.stringify("任务 · " + t.title)},"popup")'>${icon("terminal")}弹窗打开</button></div>` : ""}</div>`;
    }).join("") || `<div class="board-empty">暂无${label}任务</div>`;
    return `<div class="board-col"><div class="board-col-head"><span class="dot" style="background:${dotColor[key]}"></span>${label}<span class="badge">${group.length}</span></div><div class="board-col-body">${cards}</div></div>`;
  }).join("");
}
function toggleTaskFilters() { const bar = $("#taskFilterBar"); bar.style.display = bar.style.display === "none" ? "flex" : "none"; }
function resetTaskFilters() { $("#taskFilterAssignee").value = ""; $("#taskFilterPriority").value = ""; $("#taskFilterKeyword").value = ""; renderBoard(); }
["taskFilterAssignee","taskFilterPriority","taskFilterKeyword","taskRecentDays"].forEach((id) => document.addEventListener("input", (e) => {
  if (e.target.id !== id) return;
  if (id === "taskRecentDays") saveTaskDays();
  renderBoard();
}));
loadTaskDays();

function openTaskModal(id = "") {
  loadCompany().then(() => {
    const t = taskBoards.find((x) => x.id === id);
    $("#taskId").value = t?.id || "";
    $("#taskModalTitle").textContent = t ? "编辑任务" : "新建任务";
    $("#taskTitle").value = t?.title || "";
    $("#taskDesc").value = t?.description || "";
    $("#taskAcceptance").value = t?.acceptance || "";
    $("#taskPriority").value = t?.priority || "medium";
    $("#taskTags").value = (t?.tags || []).join(", ");
    const emps = companyData.employees || [];
    $("#taskAssignee").innerHTML = `<option value="">暂不指派</option>` + emps.map((e) => `<option value="${esc(e.id)}" ${t?.assignee === e.id ? "selected" : ""}>${esc(e.name)} · ${esc(e.role || "")}</option>`).join("");
    $("#taskGroup").innerHTML = `<option value="">不指派团队</option>` + (companyData.groups || []).map((g) => `<option value="${esc(g.id)}" ${t?.groupId === g.id ? "selected" : ""}>${esc(g.name)}</option>`).join("");
    $("#taskExecute").checked = true; // 派活即执行：新建任务默认立即执行
    $("#taskModal").classList.remove("hidden");
  });
}
function closeTaskModal() { $("#taskModal").classList.add("hidden"); }
async function submitTask() {
  const payload = {
    unlocked: true, id: $("#taskId").value || undefined, title: $("#taskTitle").value.trim(),
    description: $("#taskDesc").value, acceptance: $("#taskAcceptance").value, priority: $("#taskPriority").value,
    tags: $("#taskTags").value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
    assignee: $("#taskAssignee").value, groupId: $("#taskGroup").value,
  };
  if (!payload.title) { toast("请填写任务标题", "err"); return; }
  try {
    const r = await api("/api/org/tasks", { method: "POST", body: JSON.stringify(payload) });
    closeTaskModal(); toast("任务已创建", "ok");
    // 若指派了且需要立即执行
    if ($("#taskExecute").checked && (payload.assignee)) {
      try { await api(`/api/org/tasks/${encodeURIComponent(r.task.id)}/run`, { method: "POST", body: JSON.stringify({ unlocked: true }) }); toast("任务已开始执行", "ok"); connectOrgEvents(); }
      catch (e) { toast(`派活成功，执行失败：${e.message}`, "err"); }
    }
    loadTasks();
  } catch (e) { toast(e.message, "err"); }
}

async function viewTask(id) {
  try {
    const d = await api(`/api/org/tasks/${encodeURIComponent(id)}`);
    const t = d.task;
    const latestSession = (d.runs || []).find((r) => r.sessionFile)?.sessionFile || t.sessionFile || "";
    $("#tdTitle").textContent = t.title;
    const timeMeta = [
      t.createdAt ? `创建 ${fmtTime(t.createdAt)}` : "",
      t.doneAt ? `完成 ${fmtTime(t.doneAt)}` : "",
      !t.doneAt && t.updatedAt && t.createdAt && t.updatedAt !== t.createdAt ? `更新 ${fmtTime(t.updatedAt)}` : "",
    ].filter(Boolean).join(" · ");
    $("#tdMeta").textContent = `${taskStatusLabel(t.status)} · ${esc(t.priority)} · ${t.assignee ? "负责人 " + empName(t.assignee) : t.groupId ? "团队任务" : "未指派"}${timeMeta ? " · " + timeMeta : ""}`;
    let html = "";
    // 操作区
    html += `<div class="td-section"><h3>操作</h3><div class="td-actions">`;
    if (latestSession) html += `<button class="btn btn-sm" onclick='openTaskSession(${JSON.stringify(latestSession)},${JSON.stringify("任务 · " + t.title)},"jump")'>${icon("external")}跳转会话</button><button class="btn btn-sm" onclick='openTaskSession(${JSON.stringify(latestSession)},${JSON.stringify("任务 · " + t.title)},"popup")'>${icon("terminal")}弹窗打开会话</button>`;
    if (!t.assignee && !t.groupId) html += `<button class="btn btn-sm" onclick="openAssignModal('${esc(t.id)}')">${icon("users")}派活</button>`;
    if (t.assignee && ["todo","blocked","review","timeout","failed","aborted"].includes(t.status)) html += `<button class="btn primary btn-sm" onclick="runTask('${esc(t.id)}')">${icon("zap")}调用 Pi 执行</button>`;
    if (t.status === "review") html += `<button class="btn btn-sm" style="color:var(--green)" onclick="transitionTask('${esc(t.id)}','done','验收通过')">${icon("check")}验收通过</button><button class="btn btn-sm" onclick="transitionTask('${esc(t.id)}','doing','验收不通过，返工')">${icon("refresh")}返工</button>`;
    // 终态不是死状态：受阻/取消/超时/失败/中止/已完成都可重新打开回到待办
    if (["blocked","cancelled","done","timeout","failed","aborted"].includes(t.status)) html += `<button class="btn btn-sm" onclick="transitionTask('${esc(t.id)}','todo','重新打开')">${icon("refresh")}重新打开</button>`;
    if (!["done","cancelled","timeout","failed","aborted"].includes(t.status)) html += `<button class="btn btn-sm" onclick="transitionTask('${esc(t.id)}','cancelled','手动取消')">取消任务</button>`;
    html += `</div></div>`;
    html += `<div class="td-section"><h3>任务描述</h3><div class="td-desc">${esc(t.description || "（无描述）")}</div></div>`;
    if (t.acceptance) html += `<div class="td-section"><h3>验收标准</h3><div class="td-desc">${esc(t.acceptance)}</div></div>`;
    if (t.lastResult) html += `<div class="td-section"><h3>执行结果</h3><div class="td-result">${esc(t.lastResult)}</div></div>`;
    html += `<div class="td-section"><h3>流转记录</h3><div class="td-timeline">${(t.history || []).map((h) => `<div class="td-tl-item"><div class="td-tl-dot"></div><div><div class="td-tl-text"><b>${taskStatusLabel(h.from) || "创建"} → ${taskStatusLabel(h.to)}</b> · ${esc(h.note || "")}</div><div class="td-tl-time">${esc((h.at || "").slice(0, 19).replace("T", " "))}</div></div></div>`).join("") || `<div class="board-empty">无记录</div>`}</div></div>`;
    if (d.runs?.length) html += `<div class="td-section"><h3>执行记录</h3>${d.runs.map((r) => `<div class="mem-item"><span class="mem-type">${esc(r.status)}</span><span class="mem-content">${icon("clock")} ${esc((r.startedAt || "").slice(0, 19).replace("T", " "))} · 会话 ${esc((r.sessionFile || "").split("/").pop()?.slice(0, 16) || "")}</span></div>`).join("")}</div>`;
    $("#taskDetailBody").innerHTML = html;
    $("#tdHint").textContent = `任务 ID ${t.id} · 产物 ${(t.artifacts || []).length} 个 · 消息 ${d.messages?.length || 0} 条`;
    $("#taskDetailModal").classList.remove("hidden");
    window._currentTaskId = id;
  } catch (e) { toast(e.message, "err"); }
}
function closeTaskDetail() { $("#taskDetailModal").classList.add("hidden"); }
let assignTaskId = null;
function openAssignModal(id) {
  const t = taskBoards.find((x) => x.id === id);
  const emps = companyData?.employees || [];
  const groups = companyData?.groups || [];
  assignTaskId = id;
  $("#assignTaskName").textContent = t ? `为「${t.title}」选择负责人 · 确认后立即执行` : "选择员工或团队，确认后立即执行";
  // 用 optgroup 分组，员工/团队一眼可辨，避免手输 emp:xxx / grp:xxx
  let opts = `<option value="">-- 请选择员工或团队 --</option>`;
  if (emps.length) opts += `<optgroup label="员工（${emps.length}）">` + emps.map((e) => `<option value="emp:${esc(e.id)}">${esc(e.name)}${e.role ? " · " + esc(e.role) : ""}</option>`).join("") + `</optgroup>`;
  if (groups.length) opts += `<optgroup label="团队（${groups.length}）">` + groups.map((g) => `<option value="grp:${esc(g.id)}">${esc(g.name)}</option>`).join("") + `</optgroup>`;
  $("#assignTarget").innerHTML = opts;
  $("#assignTarget").value = "";
  $("#assignModal").classList.remove("hidden");
  $("#assignTarget").focus();
}
function closeAssignModal() { $("#assignModal").classList.add("hidden"); }
async function submitAssign() {
  if (!assignTaskId) return;
  const choice = $("#assignTarget").value;
  if (!choice) { toast("请先从列表中选择员工或团队", "err"); return; }
  const payload = choice.startsWith("emp:") ? { assignee: choice.slice(4) } : { groupId: choice.slice(4) };
  try {
    const r = await api(`/api/org/tasks/${encodeURIComponent(assignTaskId)}/assign`, { method: "POST", body: JSON.stringify({ unlocked: true, ...payload, execute: true }) });
    closeAssignModal();
    closeTaskDetail();
    loadTasks();
    connectOrgEvents();
    if (r.spawned?.length) toast(`已派活，${r.spawned.length} 个子任务开始执行`, "ok");
    else if (r.note?.includes("失败")) toast(r.note, "err");
    else toast("已派活并启动执行，可在协作中心看实时汇报", "ok");
  } catch (e) { toast(e.message, "err"); }
}
async function runTask(id) {
  try { await api(`/api/org/tasks/${encodeURIComponent(id)}/run`, { method: "POST", body: JSON.stringify({ unlocked: true }) }); toast("任务已开始执行，可在协作中心看实时汇报", "ok"); connectOrgEvents(); closeTaskDetail(); loadTasks(); }
  catch (e) { toast(e.message, "err"); }
}
/** 任务验收后：用全局精简总结模型从任务卡 + 人工验收意见提炼候选记忆。
 * 失败静默（服务未重启/模型不可用都不影响验收主流程），候选需到员工工作台确认。 */
async function triggerMemoryExtract(taskId, note) {
  const model = summaryModelParams() || {};
  try {
    const r = await api("/api/org/memory/extract", {
      method: "POST",
      body: JSON.stringify({ unlocked: true, taskId, note, ...model }),
    });
    if (r && r.added > 0) toast(`已识别 ${r.added} 条待确认记忆，到员工工作台「记忆」页确认`, "ok");
  } catch {}
}

async function transitionTask(id, status, note) {
  try {
    await api(`/api/org/tasks/${encodeURIComponent(id)}/transition`, { method: "POST", body: JSON.stringify({ unlocked: true, status, note }) });
    toast(`状态已更新：${taskStatusLabel(status)}`, "ok"); closeTaskDetail(); loadTasks();
    // 只有人工验收通过才提炼；返工/取消不触发，避免无意义消耗
    if (status === "done") triggerMemoryExtract(id, note);
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 协作中心 ----------
// 频道名是给人看的：task:task_xxx 用任务标题代替内部 ID
function channelLabel(c, taskMap, grouped) {
  if (typeof c !== "string") return String(c ?? "");
  if (c.startsWith("task:")) {
    const id = c.slice(5);
    const t = taskMap?.get?.(id);
    if (t) return `任务 · ${t.title}`;
    // 任务已删除时，尽量从该频道的历史消息还原一个可读标题
    const list = grouped?.get(c) || [];
    const card = list.map((m) => m.body || "").find((b) => /任务卡[：:]/.test(b));
    const title = card?.match(/任务卡[：:]\s*([^\n]+)/)?.[1]?.trim();
    if (title) return `任务 · ${title}`;
    const first = list.find((m) => m.from === "human")?.body?.trim();
    if (first) return `任务 · ${first.slice(0, 18)}${first.length > 18 ? "…" : ""}（历史）`;
    return `任务 · ${id.slice(-6)}（历史）`;
  }
  if (c === "general") return "公共频道";
  if (c === "org-events") return "组织动态";
  return c;
}

async function loadCollab() {
  await loadCompany();
  let msgs = [];
  try { msgs = await api("/api/org/messages?limit=500"); } catch {}
  const taskMap = new Map((companyData?.tasks || []).map((t) => [t.id, t]));
  const grouped = new Map();
  msgs.forEach((m) => {
    if (!m.channel) return;
    if (!grouped.has(m.channel)) grouped.set(m.channel, []);
    grouped.get(m.channel).push(m);
  });
  // 按最后一条消息的时间倒序，最近有人说话的频道排在最前
  const lastTs = (arr) => arr.reduce((mx, m) => (m.createdAt || "") > mx ? m.createdAt : mx, "");
  const channels = [...grouped.keys()].sort((a, b) => lastTs(grouped.get(a)) < lastTs(grouped.get(b)) ? 1 : -1);
  if (!channels.includes(currentChannel)) channels.unshift(currentChannel);
  $("#channelList").innerHTML = channels.map((c) => {
    const label = channelLabel(c, taskMap, grouped);
    return `<div class="channel-item ${c === currentChannel ? "active" : ""}" onclick='switchChannel(${JSON.stringify(c)})' title="${esc(label)}">${icon("list")}<span>${esc(label)}</span><span class="badge">${grouped.get(c)?.length || 0}</span></div>`;
  }).join("");
  $("#channelTitle").textContent = `# ${channelLabel(currentChannel, taskMap, grouped)}`;
  const list = msgs.filter((m) => m.channel === currentChannel);
  $("#messageCount").textContent = `${list.length} 条`;
  $("#messageStream").innerHTML = list.length ? list.map((m) => `<div class="msg-card from-${m.from === "human" ? "human" : "agent"}"><div class="msg-head"><span>${esc(m.from === "human" ? "你" : empName(m.from))}</span><span class="msg-type">${esc(msgTypeLabel(m.type))}</span><span>${esc((m.createdAt || "").slice(5, 16).replace("T", " "))}</span></div><div class="msg-body">${esc(m.body)}</div>${m.ref ? `<div style="margin-top:7px;font-size:10.5px;opacity:.7">${esc(channelLabel(`task:${m.ref}`, taskMap))}</div>` : ""}</div>`).join("") : `<div class="msg-empty">${icon("activity")}<p>这个频道还没有消息</p><button class="btn primary btn-sm" onclick="openMessageModal()">发第一条消息</button></div>`;
  const box = $("#messageStream"); if (box) box.scrollTop = box.scrollHeight;
}
function switchChannel(c) { currentChannel = c; $("#msgChannel").value = c; loadCollab(); }
function openMessageModal() { $("#msgChannel").value = currentChannel; $("#messageModal").classList.remove("hidden"); }
function closeMessageModal() { $("#messageModal").classList.add("hidden"); }
async function submitMessage() {
  const payload = { unlocked: true, channel: $("#msgChannel").value.trim() || "general", from: $("#msgFrom").value.trim() || "human", to: $("#msgTo").value.trim(), type: $("#msgType").value, body: $("#msgBody").value };
  if (!payload.body.trim()) { toast("请输入消息内容", "err"); return; }
  try {
    const r = await api("/api/org/messages", { method: "POST", body: JSON.stringify(payload) });
    closeMessageModal(); toast(r.spawnedTask ? `消息已发送，已为 ${payload.to} 创建任务 ${r.spawnedTask}` : "消息已发送", "ok");
    currentChannel = payload.channel; loadCollab();
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 自主工作 ----------
const TRIGGER_DAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"];
let triggerSelectedDays = [1, 2, 3, 4, 5]; // 默认工作日

/** 星期数组的可读标签：空/全选 → 每天；工作日/周末单独称呼 */
function trgDayLabel(days) {
  const d = (Array.isArray(days) ? days.map(Number) : []).filter((x) => x >= 0 && x <= 6);
  if (!d.length || d.length === 7) return "每天";
  if (d.length === 5 && [1, 2, 3, 4, 5].every((x) => d.includes(x))) return "工作日";
  if (d.length === 2 && d.includes(0) && d.includes(6)) return "周末";
  return `周${[...new Set(d)].sort((a, b) => a - b).map((x) => TRIGGER_DAY_LABELS[x]).join("、")}`;
}
/** 定时规则的一行摘要：列表与员工工作台共用 */
function trgScheduleText(t) {
  if (t.type === "window")
    return `${trgDayLabel(t.days)} ${esc(t.startTime || "09:00")}–${esc(t.endTime || "18:00")} · 每 ${t.intervalMin} 分钟`;
  if (t.type === "interval") return `每 ${t.intervalMin} 分钟`;
  if (t.type === "once") return "一次性";
  return esc(t.cron || "自定义");
}
function renderTriggerDays() {
  const box = $("#triggerDays");
  if (!box) return;
  box.innerHTML = TRIGGER_DAY_LABELS.map((label, i) =>
    `<button type="button" class="trg-day ${triggerSelectedDays.includes(i) ? "on" : ""}" data-day="${i}" title="${i === 0 ? "周日" : "周" + label}" onclick="toggleTriggerDay(${i})">${label}</button>`).join("");
}
function toggleTriggerDay(day) {
  const at = triggerSelectedDays.indexOf(day);
  if (at >= 0) triggerSelectedDays.splice(at, 1); else triggerSelectedDays.push(day);
  renderTriggerDays();
}

async function loadTriggers() {
  await loadCompany();
  const triggers = companyData.triggers || [];
  $("#triggerCount").textContent = `${triggers.filter((t) => t.enabled).length} 启用 / ${triggers.length}`;
  const emps = companyData.employees || [];
  $("#triggerList").innerHTML = triggers.length ? triggers.map((t) => {
    const modelTag = (t.model || t.dispatchModel)
      ? `<div class="trg-model-tags">${t.model ? `<span class="trg-tag run" title="任务运行模型">${icon("zap")}${esc(t.model.split("|").pop())}</span>` : ""}${t.dispatchModel ? `<span class="trg-tag dispatch" title="派生会话模型">${icon("external")}${esc(t.dispatchModel.split("|").pop())}</span>` : ""}</div>`
      : "";
    return `<div class="trigger-item"><div class="trigger-info"><h4>${icon("zap")} ${esc(t.name)}</h4><div class="t-meta">员工 ${esc(empName(t.employeeId))} · ${trgScheduleText(t)} · 已运行 ${t.runCount || 0}${t.maxRuns ? "/" + t.maxRuns : ""} 次 · 上次 ${t.lastRunAt ? esc(t.lastRunAt.slice(5, 16).replace("T", " ")) : "从未"}</div>${modelTag}</div><label class="switch"><input type="checkbox" ${t.enabled ? "checked" : ""} onchange="toggleTrigger('${esc(t.id)}',this.checked)"><span class="slider"></span></label><div class="trigger-actions"><button class="btn btn-sm" onclick="fireTrigger('${esc(t.id)}')">${icon("zap")}立即运行</button><button class="btn btn-sm" onclick="openTriggerModal('${esc(t.id)}')">${icon("sliders")}编辑</button><button class="btn btn-sm danger" onclick="deleteTrigger('${esc(t.id)}')">${icon("trash")}</button></div></div>`;
  }).join("") : `<div class="empty-state"><div class="empty-illustration">${icon("zap")}</div><h3>还没有自主工作</h3><p>把验证过的稳定任务设为定时自动开工</p><button class="btn primary" onclick="openTriggerModal()">${icon("plus")}新建自主工作</button></div>`;
  loadTaskTimeout();
}
/** 加载任务执行超时配置 */
async function loadTaskTimeout() {
  try {
    const cfg = await api("/api/task-settings");
    $("#taskTimeoutMinutes").value = String(cfg.timeoutMinutes || 8);
    const src = cfg.source === "env" ? "环境变量覆盖" : cfg.source === "file" ? "自定义" : "默认值";
    $("#taskTimeoutSource").textContent = src;
    $("#taskTimeoutHint").textContent = cfg.source === "env"
      ? `当前由环境变量 PI_ADMIN_TASK_TIMEOUT_MIN 控制（${cfg.timeoutMinutes} 分钟），页面修改会被覆盖。`
      : `默认 8 分钟，可设 1–1440 分钟。修改后新执行的任务生效。`;
  } catch {}
}
/** 保存任务执行超时配置 */
async function saveTaskTimeout() {
  const min = Number($("#taskTimeoutMinutes").value);
  if (!Number.isInteger(min) || min < 1 || min > 1440) { toast("超时时间需在 1-1440 分钟之间", "err"); return; }
  try {
    await api("/api/task-settings", { method: "PUT", body: JSON.stringify({ unlocked: true, timeoutMinutes: min }) });
    toast(`任务超时已设为 ${min} 分钟`, "ok");
    loadTaskTimeout();
  } catch (e) { toast(e.message || "保存失败", "err"); }
}
/** 触发器变更后同步刷新「自主工作」页与员工工作台（若正打开该 tab） */
function refreshTriggerViews() {
  loadTriggers().catch(() => {});
  const modal = $("#empDetailModal");
  if (modal && !modal.classList.contains("hidden") && currentEdEmployee && currentEdTab === "autonomous") {
    renderEdAutonomous().catch(() => {});
  }
}

let triggerModelOptions = null;
async function loadTriggerModelOptions() {
  if (triggerModelOptions) return triggerModelOptions;
  try {
    const data = await api("/api/models/configured");
    triggerModelOptions = (data.providers || []).map((p) =>
      `<optgroup label="${esc(p.label)}">${(p.models || []).map((m) =>
        `<option value="${esc(p.id)}|${esc(m.id)}">${esc(m.name || m.id)} · ${esc(p.id)}</option>`).join("")}</optgroup>`).join("");
  } catch (e) { triggerModelOptions = ""; }
  return triggerModelOptions;
}
function onTriggerTypeChange() {
  const type = $("#triggerType")?.value;
  const isWindow = type === "window";
  const row = $("#triggerIntervalRow");
  if (row) row.style.display = type === "once" ? "none" : "";
  const label = $("#triggerIntervalLabel");
  if (label) label.innerHTML = isWindow ? '窗口内间隔（分钟）<span>在时段内每隔多久触发一次</span>' : "间隔（分钟）";
  const winRow = $("#triggerWindowRow");
  if (winRow) winRow.style.display = isWindow ? "" : "none";
}
async function openTriggerModal(id = "", employeeIdHint = "") {
  const t = (companyData?.triggers || []).find((x) => x.id === id);
  $("#triggerId").value = t?.id || "";
  $("#triggerModalTitle").textContent = t ? "编辑自主工作" : "新建自主工作";
  $("#triggerName").value = t?.name || "";
  $("#triggerEmployee").innerHTML = `<option value="">选择员工</option>` + (companyData?.employees || []).map((e) => `<option value="${esc(e.id)}" ${t?.employeeId === e.id ? "selected" : ""}>${esc(e.name)}</option>`).join("");
  // 从员工工作台新建时预选当前员工，省得再选一次
  if (!t && employeeIdHint) $("#triggerEmployee").value = employeeIdHint;
  $("#triggerType").value = t?.type || "interval";
  onTriggerTypeChange();
  triggerSelectedDays = Array.isArray(t?.days) && t.days.length ? [...t.days].map(Number) : [1, 2, 3, 4, 5];
  renderTriggerDays();
  $("#triggerStartTime").value = t?.startTime || "09:00";
  $("#triggerEndTime").value = t?.endTime || "18:00";
  $("#triggerInterval").value = t?.intervalMin || 60;
  $("#triggerMaxRuns").value = t?.maxRuns || 0;
  $("#triggerTaskTitle").value = t?.taskTitle || "";
  $("#triggerPrompt").value = t?.prompt || "";
  $("#triggerEnabled").checked = t ? t.enabled : true;
  $("#triggerModal").classList.remove("hidden");
  // 模型下拉：两个选择器共享同一份已配置模型列表；先弹窗再异步填充，避免等待网络
  const model = t?.model || "", dispatchModel = t?.dispatchModel || "";
  const opts = await loadTriggerModelOptions();
  // 弹窗可能在等待期间被关闭或切换到别的记录，校验当前编辑的仍是同一条
  if ($("#triggerModal").classList.contains("hidden") || $("#triggerId").value !== (t?.id || "")) return;
  const runSel = $("#triggerRunModel"), dispatchSel = $("#triggerDispatchModel");
  if (runSel) runSel.innerHTML = `<option value="">跟随全局默认模型</option>${opts}`;
  if (dispatchSel) dispatchSel.innerHTML = `<option value="">跟随运行模型</option>${opts}`;
  if (runSel) runSel.value = model;
  if (dispatchSel) dispatchSel.value = dispatchModel;
}
function closeTriggerModal() { $("#triggerModal").classList.add("hidden"); }
async function submitTrigger() {
  const payload = { unlocked: true, id: $("#triggerId").value || undefined, name: $("#triggerName").value.trim(), employeeId: $("#triggerEmployee").value, type: $("#triggerType").value, intervalMin: Number($("#triggerInterval").value), days: triggerSelectedDays.slice(), startTime: $("#triggerStartTime")?.value || "09:00", endTime: $("#triggerEndTime")?.value || "18:00", maxRuns: Number($("#triggerMaxRuns").value), taskTitle: $("#triggerTaskTitle").value.trim(), prompt: $("#triggerPrompt").value, enabled: $("#triggerEnabled").checked, model: $("#triggerRunModel")?.value || "", dispatchModel: $("#triggerDispatchModel")?.value || "" };
  if (!payload.name || !payload.taskTitle) { toast("请填写名称和任务标题", "err"); return; }
  if (payload.type === "window" && !(payload.intervalMin >= 1)) { toast("请填写窗口内间隔（≥1 分钟）", "err"); return; }
  if (payload.type === "window" && payload.startTime >= payload.endTime) { toast("结束时间需晚于开始时间", "err"); return; }
  try { await api("/api/org/triggers", { method: "POST", body: JSON.stringify(payload) }); toast("自主工作已保存", "ok"); closeTriggerModal(); refreshTriggerViews(); }
  catch (e) { toast(e.message, "err"); }
}
async function toggleTrigger(id, enabled) {
  const t = (companyData?.triggers || []).find((x) => x.id === id); if (!t) return;
  try { await api("/api/org/triggers", { method: "POST", body: JSON.stringify({ unlocked: true, ...t, enabled }) }); toast(enabled ? "已启用" : "已停用", "ok"); refreshTriggerViews(); }
  catch (e) { toast(e.message, "err"); refreshTriggerViews(); }
}
async function fireTrigger(id) {
  try { const r = await api(`/api/org/triggers/${encodeURIComponent(id)}/fire`, { method: "POST", body: JSON.stringify({ unlocked: true }) }); toast(`已触发任务 ${r.taskId}`, "ok"); connectOrgEvents(); refreshTriggerViews(); }
  catch (e) { toast(e.message, "err"); }
}
async function deleteTrigger(id) {
  if (!(await appConfirm({
    title: "删除自主工作", subtitle: "由触发器发起的自动任务",
    message: "确定删除这个自主工作吗？",
    detail: "删除后该触发规则不再执行，已产生的任务与会话保留。",
    okText: "确认删除", icon: "zap",
  }))) return;
  try { await api(`/api/org/triggers/${encodeURIComponent(id)}/delete`, { method: "POST", body: JSON.stringify({ unlocked: true }) }); toast("已删除", "ok"); refreshTriggerViews(); }
  catch (e) { toast(e.message, "err"); }
}

// ---------- 数据源管理：数据库网关（只读查询 + 审核 + 审计） ----------
let dsCache = [];
const DS_ENV_LABEL = { dev: "开发", test: "测试", prod: "生产" };
const DS_ST_LABEL = { pending: "待审核", approved: "已放行", rejected: "已拒绝" };

// 驱动状态：检测 mysql2/pg 是否已装到 Pi 根目录，缺失时可一键安装
let dsDriverState = null;
let dsDriverTimer = null;
async function loadDbDrivers() {
  const box = $("#dsDrivers");
  if (!box) return;
  try { dsDriverState = await api("/api/org/db-drivers"); }
  catch { dsDriverState = null; }
  renderDbDrivers();
  // 安装中：轮询状态直到结束
  if (dsDriverState?.install?.running) {
    if (dsDriverTimer) clearInterval(dsDriverTimer);
    dsDriverTimer = setInterval(pollDbDriverInstall, 1500);
  } else if (dsDriverTimer) {
    clearInterval(dsDriverTimer); dsDriverTimer = null;
  }
}

function renderDbDrivers() {
  const box = $("#dsDrivers");
  if (!box || !dsDriverState) { if (box) box.innerHTML = ""; return; }
  const drivers = dsDriverState.drivers || [];
  const inst = dsDriverState.install || {};
  const missing = drivers.filter((d) => !d.installed);
  const rows = drivers.map((d) => `
    <div class="ds-driver ${d.installed ? "ok" : "missing"}">
      <span class="ds-driver-dot"></span>
      <b>${esc(d.label)}</b><code>${esc(d.pkg)}</code>
      <span class="ds-driver-st">${d.installed ? "已安装" : "未安装"}</span>
      ${d.installed ? "" : `<button class="btn btn-sm" onclick="installDbDrivers(['${esc(d.name)}'])" ${inst.running ? "disabled" : ""}>安装</button>`}
    </div>`).join("");
  box.innerHTML = `
    <div class="ds-driver-head">
      <span>${icon("database")} <b>数据库驱动</b>${missing.length ? ` · ${missing.length} 个缺失，装到 Pi 根目录` : " · 全部就绪"}</span>
      ${missing.length > 1 ? `<button class="btn btn-sm primary" onclick="installDbDrivers(null)" ${inst.running ? "disabled" : ""}>安装全部</button>` : ""}
    </div>
    <div class="ds-driver-list">${rows}</div>
    ${inst.running ? `<div class="ds-driver-note loading">${icon("refresh")} 正在安装依赖，请稍候（通常几秒到几十秒）…</div>`
      : inst.finishedAt ? `<div class="ds-driver-note ${inst.ok ? "ok" : "err"}">${inst.ok
        ? `✓ 安装完成。动态驱动需重启服务后生效 → <button class="inline-link" onclick="openRestartModal()">立即重启</button>`
        : `安装失败：${esc(inst.error || "未知错误")}`}</div>` : ""}`;
}

async function pollDbDriverInstall() {
  try {
    const st = await api("/api/org/db-drivers");
    dsDriverState = st;
    renderDbDrivers();
    if (!st.install?.running && dsDriverTimer) { clearInterval(dsDriverTimer); dsDriverTimer = null; }
  } catch {}
}

async function installDbDrivers(names) {
  try {
    const body = { drivers: names || (dsDriverState?.drivers || []).filter((d) => !d.installed).map((d) => d.name) };
    await api("/api/org/db-drivers/install", { method: "POST", body: JSON.stringify(body) });
    toast("已开始安装驱动", "ok");
    await loadDbDrivers();
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 插件市场：精选目录（来自 pi.dev/packages，离线内置） ----------
// 只展示元数据；安装仍走服务端白名单校验与 Pi CLI，前端拿不到任何凭据。
const PI_MARKET = [
  { name: "billion-context", source: "npm:billion-context", author: "ranxianglei", type: "package", cat: "上下文/记忆", dl: 400, age: 4, desc: "上下文压缩插件：小窗口也能跑长会话，5 倍省 token，支持 Pi / OpenCode / Codex / Claude Code。", tags: ["压缩", "长会话"] },
  { name: "pi-mcp-adapter", source: "npm:pi-mcp-adapter", author: "nicopreme", type: "extension", cat: "MCP", dl: 230, age: 29, desc: "为 Pi 接入 Model Context Protocol，让外部 MCP 服务器成为可用的工具与资源。", tags: ["MCP", "工具"] },
  { name: "modern-web-guidance", source: "npm:modern-web-guidance", author: "paulirish", type: "package", cat: "开发辅助", dl: 130, age: 3, desc: "把最新 Web 开发最佳实践持续注入到你的编码智能体。", tags: ["前端", "规范"] },
  { name: "pi-web-access", source: "npm:pi-web-access", author: "nicopreme", type: "extension", cat: "联网搜索", dl: 100, age: 18, desc: "网页搜索、URL 抓取、GitHub 克隆、PDF 提取、YouTube 与本地视频理解，支持多家搜索与抓取服务。", tags: ["搜索", "PDF", "视频"] },
  { name: "pi-subagents", source: "npm:pi-subagents", author: "nicopreme", type: "extension", cat: "子代理", dl: 82, age: 11, desc: "单代理委派与脚本化多代理工作流，把复杂任务拆给多个 Pi 协作完成。", tags: ["委派", "工作流"] },
  { name: "pi-mcp-extension", source: "npm:pi-mcp-extension", author: "irahardianto", type: "extension", cat: "MCP", dl: 54, age: 5, desc: "轻量完整的 MCP 扩展：stdio / SSE / Streamable HTTP、OAuth 2.1、惰性或即时连接。", tags: ["MCP", "OAuth"] },
  { name: "pi-sleep-agent", source: "npm:pi-sleep-agent", author: "aydinnyunus", type: "extension", cat: "上下文/记忆", dl: 39, age: 27, desc: "为 Pi 增加可审阅的睡眠与梦境周期，整理并沉淀长期记忆。", tags: ["记忆", "复盘"] },
  { name: "openwiki", source: "npm:openwiki", author: "basproul", type: "package", cat: "开发辅助", dl: 34, age: 28, desc: "用 DeepAgents 文档智能体为代码库生成并持续维护 OpenWiki。", tags: ["文档", "知识库"] },
  { name: "context-mode", source: "npm:context-mode", author: "mksglu", type: "package", cat: "上下文/记忆", dl: 27, age: 0.4, desc: "本地免费的上下文节省方案：沙箱代码执行、FTS5 搜索与会话连续性。", tags: ["压缩", "搜索"] },
  { name: "pi-deltabox", source: "npm:pi-deltabox", author: "xeonliu", type: "package", cat: "开发辅助", dl: 26, age: 0.8, desc: "Agent 原生沙箱会话，支持 diff / commit / abort，由 deltabox-lite 驱动。", tags: ["沙箱", "隔离"] },
  { name: "@dietrichgebert/ponytail", source: "npm:@dietrichgebert/ponytail", author: "dietrichgebert", type: "skill", cat: "技能/主题", dl: 21, age: 30, desc: "懒人高级开发模式：最好的代码，是你从没写过的代码。", tags: ["技能", "极简"] },
  { name: "cc-safety-net", source: "npm:cc-safety-net", author: "kenryu", type: "package", cat: "安全", dl: 20, age: 0.5, desc: "编码智能体 CLI 钩子：拦截破坏性命令与敏感文件访问。", tags: ["安全", "拦截"] },
  { name: "pi-claude-bridge", source: "npm:pi-claude-bridge", author: "elidickinson", type: "extension", cat: "开发辅助", dl: 20, age: 2, desc: "通过 Agent SDK 把 Claude Code 作为 Pi 的模型提供方。", tags: ["模型", "桥接"] },
  { name: "@juicesharp/rpiv-ask-user-question", source: "npm:@juicesharp/rpiv-ask-user-question", author: "juicesharp", type: "extension", cat: "技能/主题", dl: 20, age: 7, desc: "让模型以结构化问卷代替猜测，提供带类型的选项而非自由输入。", tags: ["问答", "交互"] },
  { name: "glimpseui", source: "npm:glimpseui", author: "haza", type: "prompt", cat: "技能/主题", dl: 19, age: 180, desc: "脚本与智能体的原生微 UI：跨平台 WebView 窗口与双向 JSON 通信。", tags: ["UI", "提示词"] },
  { name: "@postman/postman-plugin", source: "npm:@postman/postman-plugin", author: "gouthamaj", type: "package", cat: "开发辅助", dl: 19, age: 0.3, desc: "Postman 官方 API 工程技能包，适用于 Pi 及多家编码智能体。", tags: ["API", "技能"] },
  { name: "@onkernel/browser-loop", source: "npm:@onkernel/browser-loop", author: "masnwilliams", type: "extension", cat: "联网搜索", dl: 18, age: 90, desc: "浏览器工具集：通用工具目录、按模型编译、Kernel 浏览器执行与 Pi 绑定。", tags: ["浏览器", "工具"] },
  { name: "@tintinweb/pi-subagents", source: "npm:@tintinweb/pi-subagents", author: "tintinweb", type: "extension", cat: "子代理", dl: 14, age: 10, desc: "类 Claude Code 子代理：并行执行、实时组件、舰队视图与运行中引导。", tags: ["子代理", "并行"] },
  { name: "pi-lens", source: "npm:pi-lens", author: "apmantza", type: "extension", cat: "开发辅助", dl: 12, age: 6, desc: "实时代码反馈：LSP、linter、格式化、类型检查与结构分析。", tags: ["LSP", "检查"] },
  { name: "pi-simplify", source: "npm:pi-simplify", author: "mdevy", type: "extension", cat: "开发辅助", dl: 10, age: 120, desc: "审查最近改动的代码，提升清晰度、一致性与可维护性。", tags: ["重构", "评审"] },
  { name: "@datadog/pi-plugin", source: "npm:@datadog/pi-plugin", author: "datadog", type: "package", cat: "MCP", dl: 9, age: 30, desc: "通过预配置 Datadog MCP 在对话中查询日志、指标、追踪与看板。", tags: ["可观测", "MCP"] },
  { name: "@agimon-ai/po-web-components", source: "npm:@agimon-ai/po-web-components", author: "agiflow-ai", type: "theme", cat: "技能/主题", dl: 7, age: 39, desc: "Po 仪表盘共享 Web 组件与主题令牌，基于 Radix 与 shadcn 风格。", tags: ["主题", "组件"] },
  { name: "@gotgenes/pi-permission-system", source: "npm:@gotgenes/pi-permission-system", author: "gotgenes", type: "extension", cat: "安全", dl: 6, age: 1, desc: "为 Pi 增加权限强制校验的扩展，限制工具与路径的可用范围。", tags: ["权限", "安全"] },
  { name: "pi-web-search", source: "npm:pi-web-search", author: "ttttmr", type: "extension", cat: "联网搜索", dl: 5, age: 30, desc: "Provider 原生网页搜索：Gemini、xAI Grok、OpenAI Responses、Anthropic、DeepSeek 等。", tags: ["搜索", "多Provider"] },
];
const MKT_CATS = ["全部", "联网搜索", "MCP", "上下文/记忆", "子代理", "开发辅助", "安全", "技能/主题"];
let MKT_STATE = { tab: "discover", cat: "全部", sort: "hot", q: "" };
let PKG_DETAIL_SOURCE = "";
// 安装/更新等过程状态：直接贴在对应卡片上展示，不再用“正在安装”的系统提示打断操作。
const PKG_BUSY = new Map();
let pkgBusyTimer = null;

function marketDl(dl) { return dl >= 100 ? `${(dl / 100).toFixed(1)}M/月` : `${Math.round(dl * 10)}K/月`; }
function marketAge(a) { return a < 1 ? "今天更新" : a < 30 ? `${a} 天前` : `${Math.round(a / 30)} 个月前`; }
function marketInitial(name) { return String(name || "").replace(/^@/, "").split("/").pop().slice(0, 2).toUpperCase(); }
function marketHue(source) { return (PI_MARKET.findIndex((p) => p.source === source) * 47 + 200) % 360; }
function isMarketInstalled(source) { return PI_PKGS.some((p) => p.source === source); }

function pkgBusy(source) { return PKG_BUSY.get(source) || null; }
function pkgBusyElapsed(source) {
  const b = pkgBusy(source);
  return b ? Math.max(0, Math.floor((Date.now() - b.startedAt) / 1000)) : 0;
}
function pkgBusyText(source) {
  const b = pkgBusy(source);
  return b ? `${b.label}，已用 ${pkgBusyElapsed(source)} 秒` : "";
}
function pkgBusyStart(source, label) {
  PKG_BUSY.set(source, { label, startedAt: Date.now() });
  if (!pkgBusyTimer) {
    pkgBusyTimer = setInterval(() => {
      document.querySelectorAll("[data-pkg-busy]").forEach((el) => {
        el.textContent = pkgBusyText(el.dataset.pkgBusy);
      });
      if (!PKG_BUSY.size) { clearInterval(pkgBusyTimer); pkgBusyTimer = null; }
    }, 1000);
  }
  refreshPkgViews();
}
function pkgBusyEnd(source) {
  PKG_BUSY.delete(source);
  refreshPkgViews();
}
function refreshPkgViews() {
  renderMktCounts();
  renderMarketCats();
  renderMarket();
  renderPiPackages();
  const detail = $("#pkgDetailModal");
  if (detail && !detail.classList.contains("hidden") && PKG_DETAIL_SOURCE) openPkgDetail(PKG_DETAIL_SOURCE);
}
function renderMktCounts() {
  const total = $("#mktCount"), hero = $("#mktInstalledHeroCount"), tab = $("#mktInstalledCount");
  if (total) total.textContent = PI_MARKET.length;
  if (hero) hero.textContent = PI_PKGS.length;
  if (tab) tab.textContent = PI_PKGS.length;
}
function setMktTab(tab) {
  MKT_STATE.tab = tab === "installed" ? "installed" : "discover";
  $("#mktDiscover")?.classList.toggle("hidden", MKT_STATE.tab !== "discover");
  $("#mktInstalled")?.classList.toggle("hidden", MKT_STATE.tab !== "installed");
  document.querySelectorAll(".mkt-tab").forEach((b) => b.classList.toggle("active", b.dataset.mktTab === MKT_STATE.tab));
  if (MKT_STATE.tab === "discover") renderMarket(); else renderPiPackages();
}
function openPkgCustomInstall() {
  setMktTab("installed");
  const el = $("#pkgCustomInstall");
  if (el) {
    el.classList.remove("hidden");
    setTimeout(() => $("#piPkgSource")?.focus(), 0);
  }
}
function togglePkgCustomInstall() { openPkgCustomInstall(); }
function setMktCat(cat) { MKT_STATE.cat = cat; renderMarketCats(); renderMarket(); }
function renderMarketCats() {
  const box = $("#mktCats");
  if (!box) return;
  box.innerHTML = MKT_CATS.map((c) => `<button class="mkt-cat ${MKT_STATE.cat === c ? "active" : ""}" onclick="setMktCat('${esc(c)}')">${esc(c)}</button>`).join("");
}

function renderMarket() {
  const grid = $("#mktGrid");
  if (!grid) return;
  const input = $("#mktSearch");
  if (input) MKT_STATE.q = input.value || "";
  const sortSel = $("#mktSort");
  if (sortSel) MKT_STATE.sort = sortSel.value || "hot";
  const q = MKT_STATE.q.toLowerCase().trim();
  let items = PI_MARKET.filter((p) => {
    const catOk = MKT_STATE.cat === "全部" || p.cat === MKT_STATE.cat;
    const qOk = !q || [p.name, p.author, p.desc, p.source, ...(p.tags || [])].join(" ").toLowerCase().includes(q);
    return catOk && qOk;
  });
  if (MKT_STATE.sort === "hot") items.sort((a, b) => b.dl - a.dl);
  else if (MKT_STATE.sort === "new") items.sort((a, b) => a.age - b.age);
  else items.sort((a, b) => a.name.localeCompare(b.name));
  renderMktCounts();
  if (!items.length) { grid.innerHTML = `<div class="mkt-empty">没有匹配的插件，换个关键词或分类试试。</div>`; return; }
  grid.innerHTML = items.map((p) => {
    const src = esc(p.source), done = isMarketInstalled(p.source), busy = pkgBusy(p.source);
    return `<article class="mkt-card ${done && !busy ? "installed" : ""} ${busy ? "busy" : ""}" style="--mkt-hue:${marketHue(p.source)}" onclick="${busy ? "" : `openPkgDetail('${src}')`}">
      <div class="mkt-card-top">
        <span class="mkt-logo">${esc(marketInitial(p.name))}</span>
        <div class="mkt-card-title"><b>${esc(p.name)}</b><span>by ${esc(p.author)} · ${esc(p.type)}</span></div>
        ${busy ? "" : done ? `<span class="mkt-installed-badge">✓ 已安装</span>` : `<span class="mkt-type">${esc(p.cat)}</span>`}
      </div>
      <p class="mkt-desc">${esc(p.desc)}</p>
      <div class="mkt-tags">${(p.tags || []).slice(0, 3).map((t) => `<span>${esc(t)}</span>`).join("")}</div>
      <div class="mkt-card-foot">
        <span class="mkt-stats">↓ ${esc(marketDl(p.dl))} · ${esc(marketAge(p.age))}</span>
        ${busy
          ? `<button class="mkt-install busy" disabled onclick="event.stopPropagation()"><span class="mkt-spinner"></span><span data-pkg-busy="${src}">${esc(pkgBusyText(p.source))}</span></button>`
          : `<button class="mkt-install ${done ? "installed" : ""}" onclick="event.stopPropagation();${done ? `setMktTab('installed')` : `piPkgInstallFromMarket('${src}')`}">${done ? "管理" : "安装"}</button>`}
      </div>
      ${busy ? `<div class="mkt-progress"><i></i></div>` : ""}
    </article>`;
  }).join("");
}

function openPkgDetail(source) {
  const p = PI_MARKET.find((x) => x.source === source);
  if (!p) return;
  PKG_DETAIL_SOURCE = source;
  const modal = $("#pkgDetailModal");
  if (!modal) return;
  const icon = $("#pkgDetailIcon");
  icon.textContent = marketInitial(p.name);
  icon.style.background = `hsl(${marketHue(source)} 65% 50% / .15)`;
  icon.style.color = `hsl(${marketHue(source)} 65% 45%)`;
  $("#pkgDetailName").textContent = p.name;
  $("#pkgDetailSub").textContent = `by ${p.author} · ${p.type} · ${p.cat}`;
  const done = isMarketInstalled(source), busy = pkgBusy(source);
  $("#pkgDetailBody").innerHTML = `<div class="pkg-detail-desc">${esc(p.desc)}</div>
    <div class="pkg-detail-tags">${(p.tags || []).map((t) => `<span>${esc(t)}</span>`).join("")}</div>
    <div class="pkg-detail-grid"><div><span>热度</span><b>${esc(marketDl(p.dl))}</b></div><div><span>更新</span><b>${esc(marketAge(p.age))}</b></div><div><span>状态</span><b>${busy ? esc(busy.label) + "中…" : done ? "已安装" : "未安装"}</b></div></div>
    <div class="pkg-detail-cmd"><span>安装命令</span><code>pi install ${esc(source)}</code></div>`;
  const btn = $("#pkgDetailInstallBtn");
  btn.classList.toggle("hidden", done || !!busy);
  $("#pkgDetailHint").textContent = busy ? `${busy.label}中，请稍候；进度会显示在插件卡片上` : done ? "已安装，可在「已安装」页签中更新、停用或卸载" : "安装后新建会话或任务才会加载";
  modal.classList.remove("hidden");
}
function closePkgDetail() { $("#pkgDetailModal")?.classList.add("hidden"); PKG_DETAIL_SOURCE = ""; }
async function pkgDetailInstall() { const src = PKG_DETAIL_SOURCE; closePkgDetail(); if (src) await piPkgInstallFromMarket(src); }
async function piPkgInstallFromMarket(source) { if (pkgBusy(source)) return; await piPkgInstall(source); }

// ---------- Pi 包管理：安装 / 卸载 / 更新 / 启停 ----------
let PI_PKGS = [];

function pkgShowOutput(text, ok = true) {
  const el = $("#piPkgOutput");
  if (!el) return;
  el.className = `pkg-output ${ok ? "ok" : "err"}`;
  el.textContent = String(text || "").slice(0, 3000) || (ok ? "完成" : "操作失败");
}

async function loadPiPackages() {
  const box = $("#piPkgList");
  try {
    const d = await api("/api/pi-packages");
    PI_PKGS = d.packages || [];
    const cli = $("#piPkgCliState");
    if (cli) {
      cli.textContent = d.cliAvailable ? "Pi CLI 正常" : "Pi CLI 不可用";
      cli.title = d.warning || (d.settingsPath ? `配置：${d.settingsPath}` : "");
    }
    if (d.warning) pkgShowOutput(d.warning, false);
    renderMktCounts();
    renderPiPackages();
    renderMarketCats();
    renderMarket();
  } catch (e) {
    if (box) box.innerHTML = `<div class="pkg-empty">${esc(e.message)}</div>`;
    toast(e.message, "err");
  }
}

function renderPiPackages() {
  const box = $("#piPkgList");
  if (!box) return;
  if (!PI_PKGS.length) {
    box.innerHTML = `<div class="pkg-empty">还没有安装包。点击右上角「自定义安装」，或在「发现」页签中选择插件安装。</div>`;
    return;
  }
  box.innerHTML = PI_PKGS.map((p) => {
    const src = esc(p.source), busy = pkgBusy(p.source);
    return `<div class="pkg-card ${p.enabled ? "" : "disabled"} ${busy ? "busy" : ""}">
      <div class="pkg-top">
        <div class="pkg-title"><span class="pkg-icon"><svg class="icon"><use href="#i-box"/></svg></span>
          <div><b>${esc(p.name)}</b><span class="pkg-source">${src}</span></div></div>
        <span class="pkg-status ${busy ? "busy" : p.enabled ? "on" : "off"}">${busy ? `<span class="mkt-spinner"></span> <span data-pkg-busy="${src}">${esc(pkgBusyText(p.source))}</span>` : p.enabled ? "已启用" : "已停用"}</span>
      </div>
      <div class="pkg-meta"><span class="badge">${esc(String(p.type || "").toUpperCase())}</span>
        <span>${p.installed ? "已安装" : "未安装"}</span>
        ${(p.filters || []).length ? `<span>过滤：${esc(p.filters.join("、"))}</span>` : ""}
        ${p.orphan ? `<span>配置已移除</span>` : ""}
      </div>
      ${p.installedPath ? `<div class="pkg-path" title="${esc(p.installedPath)}">${esc(p.installedPath)}</div>` : ""}
      <div class="pkg-actions">
        ${p.configurable ? `<button class="btn btn-sm" ${busy ? "disabled" : ""} onclick="openPkgConfig('${src}')"><svg class="icon"><use href="#i-sliders"/></svg>配置</button>` : ""}
        <button class="btn btn-sm" ${busy ? "disabled" : ""} onclick="piPkgAction('update','${src}')">更新</button>
        <button class="btn btn-sm" ${busy ? "disabled" : ""} onclick="piPkgAction('toggle','${src}',${p.enabled ? "false" : "true"})">${p.enabled ? "停用" : "启用"}</button>
        <button class="btn btn-sm danger" ${busy ? "disabled" : ""} onclick="piPkgRemove('${src}')">卸载</button>
      </div>
    </div>`;
  }).join("");
}

function fillPiPackage(source) {
  const input = $("#piPkgSource");
  if (!input) return;
  input.value = source;
  input.focus();
}

function pkgErrText(v, fallback) {
  return String(v || fallback || "操作失败").replace(/\s+/g, " ").slice(0, 160);
}

async function piPkgInstall(marketSource = "") {
  const input = $("#piPkgSource");
  const source = (marketSource || input?.value || "").trim();
  if (!source) { toast("请输入包源", "err"); return; }
  if (pkgBusy(source)) return;
  pkgBusyStart(source, "安装");
  try {
    const d = await api("/api/pi-packages", { method: "POST", body: JSON.stringify({ action: "install", source }) });
    if (!d.ok) {
      if (!marketSource) pkgShowOutput(d.output || "安装失败", false);
      toast(`安装失败：${pkgErrText(d.output)}`, "err");
      return;
    }
    if (input && !marketSource) input.value = "";
    if (!marketSource) pkgShowOutput(d.output || "安装完成");
    toast(`已安装 ${source}，新建会话后生效`, "ok");
    await loadPiPackages();
  } catch (e) {
    if (!marketSource) pkgShowOutput(e.message, false);
    toast(`安装失败：${pkgErrText(e.message)}`, "err");
  } finally {
    pkgBusyEnd(source);
  }
}

async function piPkgAction(action, source, enabled, label) {
  const word = label || ({ update: "更新", remove: "卸载", toggle: enabled ? "启用" : "停用" }[action] || action);
  if (pkgBusy(source)) return;
  pkgBusyStart(source, word);
  try {
    const d = await api("/api/pi-packages", { method: "POST", body: JSON.stringify({ action, source, enabled }) });
    if (!d.ok) { toast(`${word}失败：${pkgErrText(d.output)}`, "err"); return; }
    toast(`${word}完成，新建会话后生效`, "ok");
    await loadPiPackages();
  } catch (e) { toast(`${word}失败：${pkgErrText(e.message)}`, "err"); }
  finally { pkgBusyEnd(source); }
}

// ---------- 插件配置：字段与路径由服务端白名单决定，这里只渲染表单 ----------
let PKG_CONFIG_SOURCE = "";

async function openPkgConfig(source) {
  const modal = $("#pkgConfigModal");
  if (!modal) return;
  PKG_CONFIG_SOURCE = source;
  $("#pkgConfigTitle").textContent = "插件设置";
  $("#pkgConfigSub").textContent = source;
  const body = $("#pkgConfigBody");
  body.innerHTML = `<div class="skeleton-line" style="margin:18px"></div>`;
  $("#pkgConfigSave")?.classList.remove("hidden");
  modal.classList.remove("hidden");
  try {
    const d = await api(`/api/pi-packages/config?source=${encodeURIComponent(source)}`);
    if (PKG_CONFIG_SOURCE !== source) return;
    $("#pkgConfigTitle").textContent = d.label || "插件设置";
    body.innerHTML = (d.fields || []).map((f) => {
      const label = esc(f.label || f.key), hint = esc(f.hint || ""), key = esc(f.key);
      let control = "";
      if (f.type === "bool") {
        control = `<label class="pkg-config-toggle"><input type="checkbox" data-pkg-field="${key}" ${f.value ? "checked" : ""}><span>${f.value ? "已开启" : "已关闭"}</span></label>`;
      } else if (f.type === "enum") {
        control = `<select data-pkg-field="${key}">${(f.options || []).map((o) => `<option value="${esc(o)}" ${o === f.value ? "selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
      } else {
        control = `<input type="text" data-pkg-field="${key}" value="${esc(String(f.value ?? ""))}">`;
      }
      return `<div class="pkg-config-row"><div class="pkg-config-label"><b>${label}</b><span>${hint}</span></div>${control}</div>`;
    }).join("") || `<div class="pkg-empty">这个插件暂无可配置项。</div>`;
    for (const el of body.querySelectorAll('input[type="checkbox"][data-pkg-field]')) {
      el.addEventListener("change", () => {
        const s = el.parentElement?.querySelector("span");
        if (s) s.textContent = el.checked ? "已开启" : "已关闭";
      });
    }
  } catch (e) {
    if (PKG_CONFIG_SOURCE !== source) return;
    body.innerHTML = `<div class="pkg-empty">加载配置失败：${esc(e.message)}</div>`;
    $("#pkgConfigSave")?.classList.add("hidden");
  }
}

function closePkgConfig() {
  $("#pkgConfigModal")?.classList.add("hidden");
  PKG_CONFIG_SOURCE = "";
}

async function savePkgConfig() {
  const source = PKG_CONFIG_SOURCE;
  if (!source) return;
  const values = {};
  for (const el of $$("#pkgConfigBody [data-pkg-field]")) {
    values[el.dataset.pkgField] = el.type === "checkbox" ? el.checked : el.value;
  }
  const btn = $("#pkgConfigSave");
  if (btn) { btn.disabled = true; btn.textContent = "保存中…"; }
  try {
    const d = await api("/api/pi-packages", { method: "POST", body: JSON.stringify({ action: "setConfig", source, values }) });
    if (!d.ok) { toast("保存失败", "err"); return; }
    toast(d.changed?.length ? `已保存 ${d.changed.length} 项设置，新会话生效` : "设置没有变化", "ok");
    closePkgConfig();
  } catch (e) {
    toast(`保存失败：${pkgErrText(e.message)}`, "err");
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = "保存设置"; }
  }
}

async function piPkgRemove(source) {
  const ok = await appConfirm({
    title: "卸载插件包", message: `确定从 Pi 中卸载 ${source}？`,
    detail: "会移除个人配置中的包声明；已下载文件可能保留。操作前自动备份配置。",
    okText: "确认卸载", tone: "danger",
  });
  if (ok) await piPkgAction("remove", source, undefined, "卸载");
}

async function piPkgUpdateAll() {
  const ok = await appConfirm({
    title: "更新全部包", message: "执行 pi update --extensions",
    detail: "会联网检查所有已安装包，可能需要几分钟。", okText: "开始更新", tone: "info", icon: "refresh",
  });
  if (!ok) return;
  try {
    toast("正在更新全部包…");
    const d = await api("/api/pi-packages", { method: "POST", body: JSON.stringify({ action: "update" }) });
    if (!d.ok) { pkgShowOutput(d.output || "更新失败", false); toast("更新失败", "err"); return; }
    pkgShowOutput(d.output || "更新完成");
    toast("更新完成，新建会话后生效", "ok");
    await loadPiPackages();
  } catch (e) { pkgShowOutput(e.message, false); toast(e.message, "err"); }
}

async function loadDataSources() {
  const box = $("#dsList");
  if (!box) return;
  loadDbDrivers();
  box.innerHTML = `<div class="skeleton-line" style="margin:18px"></div>`;
  try {
    const d = await api("/api/org/data-sources");
    dsCache = d.sources || [];
  } catch (e) { toast(e.message, "err"); dsCache = []; }
  if (!dsCache.length) {
    box.innerHTML = `<div class="empty-state"><div class="empty-illustration">${icon("database")}</div><h3>还没有数据源</h3><p>添加后需逐条审核；员工任务通过 MCP 工具只读查询</p><button class="btn primary" onclick="openDataSourceModal()">${icon("plus")}新增数据源</button></div>`;
    return;
  }
  box.innerHTML = dsCache.map((s) => {
    const st = DS_ST_LABEL[s.status] || s.status;
    const canQuery = s.status === "approved" && !(s.env === "prod" && !s.autoAllow);
    const conn = s.type === "sqlite" ? (s.config?.file || "—") : `${s.config?.host || "—"}:${s.config?.port || ""}/${s.config?.database || ""}`;
    return `<div class="ds-card ${esc(s.status)}">
      <div class="ds-card-head">
        <div class="ds-card-title"><span class="ds-type">${esc(s.type)}</span><b>${esc(s.name)}</b><span class="ds-env ${esc(s.env)}">${esc(DS_ENV_LABEL[s.env] || s.env)}</span><span class="ds-st ${esc(s.status)}">${esc(st)}</span></div>
        <div class="ds-card-actions">
          <button class="btn btn-sm" data-dstest-btn="${esc(s.id)}" onclick="testDataSource('${esc(s.id)}')" title="测试连接：只执行 SELECT 1，不读取业务数据">${icon("plug")}测试连接</button>
          <button class="btn btn-sm" onclick="openDbQuery('${esc(s.id)}')" ${canQuery ? "" : "disabled title='需审核通过；生产库需审核时放行'"}>${icon("terminal")}查询</button>
          <button class="btn btn-sm" onclick="openDataSourceModal('${esc(s.id)}')">${icon("sliders")}编辑</button>
          <button class="btn btn-sm danger" onclick="deleteDataSource('${esc(s.id)}')">${icon("trash")}</button>
        </div>
      </div>
      <div class="ds-card-body">
        <p>${esc(s.description || "（无说明）")}</p>
        <div class="ds-meta"><span>${icon("server")}${esc(conn)}</span><span>${icon("list")}最多 ${s.maxRows} 行</span><span>${icon("clock")}${s.timeoutMs}ms</span><span>${icon("shield")}${s.whitelistTables?.length ? `白名单 ${esc(s.whitelistTables.join(", "))}` : "不限表"}</span></div>
        <div class="ds-test-result" data-dstest="${esc(s.id)}"></div>
        <div class="ds-notify-row">
          <label class="ds-notify-toggle"><input type="checkbox" ${s.notify !== false ? "checked" : ""} onchange="toggleDsNotify('${esc(s.id)}', this.checked)"> SQL 监控通知 <span>${s.notify !== false ? "已开启" : "已关闭"}</span></label>
          <label class="ds-notify-sec" title="右侧浮动消息保留时长（1-300 秒）">显示 <input type="number" min="1" max="300" step="1" value="${Number(s.notifySeconds) || 10}" data-dssec="${esc(s.id)}" onchange="setDsNotifySeconds('${esc(s.id)}', this.value)"> 秒</label>
        </div>
        ${s.review ? `<div class="ds-review">审核：${esc(s.review.decision === "approve" ? "通过" : "拒绝")} · ${esc(s.review.by)} · ${esc(fmtTime(s.review.at))}${s.review.note ? ` · ${esc(s.review.note)}` : ""}${s.review.autoAllow ? " · 已放行自动查询" : ""}</div>` : ""}
      </div>
      ${s.status === "pending" ? `<div class="ds-review-bar"><span>配置已变更，需要重新审核后才能使用</span><button class="btn btn-sm" onclick="reviewDataSource('${esc(s.id)}','reject')">拒绝</button><label class="ds-auto"><input type="checkbox" id="dsAuto_${esc(s.id)}"> 自动放行查询</label><button class="btn primary btn-sm" onclick="reviewDataSource('${esc(s.id)}','approve')">审核通过</button></div>` : ""}
      ${s.status === "approved" ? `<div class="ds-review-bar done"><span>${s.env === "prod" && !s.autoAllow ? "生产库未放行查询：员工任务不能查此库" : "已放行：员工任务可通过 MCP 工具查询"}</span><button class="btn btn-sm" onclick="reviewDataSource('${esc(s.id)}','reject')">撤销放行</button></div>` : ""}
    </div>`;
  }).join("");
}

function dsConnFields(type, cfg = {}) {
  if (type === "sqlite") return `<div class="form-row"><label>数据库文件路径（服务端路径）</label><input type="text" id="dsFile" value="${esc(cfg.file || "")}" placeholder="/Users/.../data.db"></div>`;
  if (type === "clickhouse") return `<div class="form-row"><label>HTTP 地址</label><input type="text" id="dsHost" value="${esc(cfg.host || "")}" placeholder="http://127.0.0.1:8123"></div>
    <div class="form-row ds-row-2"><div><label>用户名</label><input type="text" id="dsUser" value="${esc(cfg.user || "")}"></div><div><label>密码 / 环境变量名</label><input type="text" id="dsPassword" placeholder="明文或 env:PI_XXX_ENV"></div></div>
    <p class="ds-form-tip">若填 <code>env:PI_CH_PASSWORD</code>，服务端会从环境变量读取，配置里不留明文。</p>`;
  return `<div class="form-row ds-row-3"><div><label>主机</label><input type="text" id="dsHost" value="${esc(cfg.host || "")}" placeholder="127.0.0.1"></div><div><label>端口</label><input type="number" id="dsPort" value="${esc(cfg.port || (type === "postgres" ? "5432" : "3306"))}"></div><div><label>库名</label><input type="text" id="dsDatabase" value="${esc(cfg.database || "")}"></div></div>
    <div class="form-row ds-row-2"><div><label>用户名</label><input type="text" id="dsUser" value="${esc(cfg.user || "")}"></div><div><label>密码 / 环境变量名</label><input type="text" id="dsPassword" placeholder="明文或 env:PI_XXX_ENV"></div></div>`;
}
function dsOnTypeChange() { const el = $("#dsConn"); if (el) el.innerHTML = dsConnFields($("#dsType").value); }

function openDataSourceModal(id = "") {
  const s = dsCache.find((x) => x.id === id);
  $("#dsId").value = s?.id || "";
  $("#dsModalTitle").textContent = s ? "编辑数据源" : "新增数据源";
  $("#dsModalSub").textContent = s ? "修改连接信息后会自动回到待审核" : "保存后状态为「待审核」，审核通过才允许查询";
  $("#dsName").value = s?.name || "";
  $("#dsType").value = s?.type || "sqlite";
  $("#dsEnv").value = s?.env || "dev";
  $("#dsTables").value = (s?.whitelistTables || []).join(", ");
  $("#dsMaxRows").value = s?.maxRows || 1000;
  $("#dsTimeout").value = s?.timeoutMs || 30000;
  $("#dsDesc").value = s?.description || "";
  $("#dsNotify").checked = s?.notify !== false;
  $("#dsNotifySeconds").value = Number(s?.notifySeconds) || 10;
  dsOnTypeChange();
  if (s) {
    // 密码一律用占位回显，不把真实密文写回前端（脱敏串也不作为新值提交）
    const cfg = { ...(s.config || {}) };
    if (cfg.password) cfg.password = "";
    if (s.type === "sqlite") { const el = $("#dsFile"); if (el) el.value = cfg.file || ""; }
    else {
      const host = $("#dsHost"); if (host) host.value = cfg.host || "";
      const user = $("#dsUser"); if (user) user.value = cfg.user || "";
      const port = $("#dsPort"); if (port) port.value = cfg.port || "";
      const database = $("#dsDatabase"); if (database) database.value = cfg.database || "";
    }
  }
  $("#dataSourceModal").classList.remove("hidden");
}
function closeDataSourceModal() { $("#dataSourceModal")?.classList.add("hidden"); }

function dsCollectConfig() {
  const type = $("#dsType").value;
  const val = (id) => $(id)?.value?.trim() || "";
  const cfg = {};
  if (type === "sqlite") cfg.file = val("#dsFile");
  else {
    cfg.host = val("#dsHost"); cfg.user = val("#dsUser");
    const pwd = val("#dsPassword");
    if (pwd.startsWith("env:")) cfg.passwordRef = pwd.slice(4).trim();
    else if (pwd) cfg.password = pwd;
    if (type !== "clickhouse") { cfg.port = Number(val("#dsPort")) || undefined; cfg.database = val("#dsDatabase"); }
  }
  return cfg;
}
async function submitDataSource() {
  const id = $("#dsId").value;
  const name = $("#dsName").value.trim();
  if (!name) { toast("请填写数据源名称", "warn"); return; }
  const body = {
    name, type: $("#dsType").value, env: $("#dsEnv").value,
    description: $("#dsDesc").value.trim(), config: dsCollectConfig(),
    whitelistTables: $("#dsTables").value.split(/[,，]/).map((x) => x.trim()).filter(Boolean),
    maxRows: Number($("#dsMaxRows").value) || 1000, timeoutMs: Number($("#dsTimeout").value) || 30000,
    notify: !!$("#dsNotify")?.checked,
    notifySeconds: Math.min(300, Math.max(1, Number($("#dsNotifySeconds")?.value) || 10)),
  };
  const btn = $("#dsSaveBtn"); if (btn?.disabled) return; if (btn) btn.disabled = true;
  try {
    const url = id ? `/api/org/data-sources/${encodeURIComponent(id)}/update` : "/api/org/data-sources";
    await api(url, { method: "POST", body: JSON.stringify({ ...body, unlocked: true }) });
    closeDataSourceModal(); toast(id ? "已更新，连接信息有变更需重新审核" : "已添加，请审核后使用", "ok");
    await loadDataSources();
  } catch (e) { toast(e.message, "err"); }
  finally { if (btn) btn.disabled = false; }
}
/** 一键切换数据源的 SQL 监控通知开关（只改 notify，不改连接信息，不会重新审核） */
async function toggleDsNotify(id, checked) {
  const s = dsCache.find((x) => x.id === id);
  if (s) s.notify = checked;
  try {
    await api(`/api/org/data-sources/${encodeURIComponent(id)}/update`, {
      method: "POST", body: JSON.stringify({ notify: checked, unlocked: true }),
    });
  } catch (e) {
    if (s) s.notify = !checked;
    toast(`开关保存失败：${e.message}`, "err");
  }
  loadDataSources();
}
/** 调整数据源的 SQL 浮动通知显示秒数（只改 notifySeconds，不触发重审） */
async function setDsNotifySeconds(id, raw) {
  const n = Math.min(300, Math.max(1, Number(raw) || 10));
  const s = dsCache.find((x) => x.id === id);
  const old = s?.notifySeconds || 10;
  if (s) s.notifySeconds = n;
  try {
    await api(`/api/org/data-sources/${encodeURIComponent(id)}/update`, {
      method: "POST", body: JSON.stringify({ notifySeconds: n, unlocked: true }),
    });
    toast(`显示时长已设为 ${n} 秒`, "ok");
  } catch (e) {
    if (s) s.notifySeconds = old;
    toast(`时长保存失败：${e.message}`, "err");
  }
  loadDataSources();
}
async function reviewDataSource(id, decision) {
  const autoAllow = decision === "approve" && !!$(`#dsAuto_${CSS.escape(id)}`)?.checked;
  const note = await appConfirm({
    title: decision === "approve" ? "审核通过数据源" : (dsCache.find((x) => x.id === id)?.status === "approved" ? "撤销放行" : "拒绝数据源"),
    subtitle: dsCache.find((x) => x.id === id)?.name || id,
    message: decision === "approve"
      ? (autoAllow ? "通过后员工任务可自动查询该数据源；生产库请确认白名单表已配置。" : "通过后员工任务可查询该数据源；生产库仍需单独放行。")
      : "该数据源将无法被查询，直到重新审核通过。",
    input: { label: "审核备注（可选）", placeholder: "审核意见", value: "" },
    okText: decision === "approve" ? "确认通过" : "确认", tone: decision === "approve" ? "info" : "warn", icon: "shield", safe: false,
  });
  if (note === false) return;
  try {
    await api(`/api/org/data-sources/${encodeURIComponent(id)}/review`, {
      method: "POST", body: JSON.stringify({ unlocked: true, decision, note: String(note || ""), autoAllow }),
    });
    toast("审核已提交", "ok"); await loadDataSources();
  } catch (e) { toast(e.message, "err"); }
}
async function deleteDataSource(id) {
  if (!await appConfirm({ title: "删除数据源", message: "删除后员工任务将无法再查询该数据源，历史审计保留。", okText: "确认删除", tone: "danger", safe: false })) return;
  try { await api(`/api/org/data-sources/${encodeURIComponent(id)}/delete`, { method: "POST", body: JSON.stringify({ unlocked: true }) }); toast("已删除", "ok"); await loadDataSources(); }
  catch (e) { toast(e.message, "err"); }
}

/** 测试数据源连接：只跑固定 SELECT 1 探针，不读业务数据；结果直接显示在卡片内 */
async function testDataSource(id) {
  const btn = document.querySelector(`[data-dstest-btn="${id}"]`);
  const box = document.querySelector(`[data-dstest="${id}"]`);
  if (!box) return;
  if (btn?.disabled) return;
  if (btn) { btn.disabled = true; btn.classList.add("busy"); }
  box.className = "ds-test-result testing";
  box.innerHTML = `${icon("refresh")}正在连接…`;
  try {
    const d = await api(`/api/org/data-sources/${encodeURIComponent(id)}/test`, {
      method: "POST", body: JSON.stringify({ unlocked: true }),
    });
    const r = d.result || {};
    if (r.ok) {
      box.className = "ds-test-result ok";
      box.innerHTML = `${icon("circle-check")}<span>连接正常 · ${esc(r.durationMs)}ms <em>（SELECT 1 探针，未读取业务数据）</em></span>`;
    } else {
      box.className = "ds-test-result fail";
      box.innerHTML = `${icon("circle-alert")}<span>连接失败 · ${esc(r.error || "未知错误")}</span>`;
    }
  } catch (e) {
    box.className = "ds-test-result fail";
    box.innerHTML = `${icon("circle-alert")}<span>测试失败 · ${esc(e.message)}</span>`;
  } finally {
    if (btn) { btn.disabled = false; btn.classList.remove("busy"); }
  }
}

let dbqSourceId = "";
function openDbQuery(id = "") {
  dbqSourceId = id || dsCache.find((s) => s.status === "approved")?.id || "";
  const s = dsCache.find((x) => x.id === dbqSourceId);
  $("#dbqTitle").textContent = s ? `查询 · ${s.name}` : "查询测试";
  $("#dbqMeta").textContent = s ? `${s.type} · ${s.env} · 白名单 ${s.whitelistTables?.length ? s.whitelistTables.join(", ") : "不限"}` : "—";
  $("#dbqResult").innerHTML = `<div class="chat-files-empty">输入只读 SQL 后点「执行查询」</div>`;
  $("#dbQueryModal").classList.remove("hidden");
}
function closeDbQuery() { $("#dbQueryModal")?.classList.add("hidden"); }
async function runDbQuery() {
  const sql = $("#dbqSql").value.trim();
  if (!sql) { toast("请输入 SQL", "warn"); return; }
  const btn = $("#dbqRun"); if (btn?.disabled) return; if (btn) btn.disabled = true;
  const out = $("#dbqResult");
  out.innerHTML = `<div class="chat-files-empty">查询中…</div>`;
  try {
    const d = await api("/api/db/query", { method: "POST", body: JSON.stringify({ unlocked: true, dataSourceId: dbqSourceId, sql }) });
    const cols = d.columns || [];
    out.innerHTML = `<div class="dbq-summary">${d.rowCount} 行${d.truncated ? "（已截断）" : ""} · ${d.durationMs}ms · ${esc(d.dataSourceName)}</div>
      <div class="dbq-table-wrap"><table class="dbq-table"><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${d.rows.map((r) => `<tr>${cols.map((c) => `<td>${esc(r[c] === null ? "—" : String(r[c]))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  } catch (e) { out.innerHTML = `<div class="dbq-error">${esc(e.message)}</div>`; }
  finally { if (btn) btn.disabled = false; }
}
async function openDbAudit() {
  const box = $("#dbaBody"); if (!box) return;
  box.innerHTML = `加载中…`;
  $("#dbAuditModal").classList.remove("hidden");
  try {
    const d = await api("/api/db/audit");
    const list = d.entries || [];
    box.innerHTML = list.length ? list.map((e) => `<div class="dba-item ${e.ok ? "ok" : "fail"}">
      <div class="dba-top"><span class="dba-ev">${esc(e.event)}</span><b>${esc(e.name || e.dataSourceId || "—")}</b><span class="dba-actor">${esc(e.actor || "—")}</span><time>${esc(fmtTime(e.at))}</time></div>
      <div class="dba-detail">${esc(e.sql || e.note || e.error || "")}</div>
      ${e.rowCount !== undefined ? `<div class="dba-meta">${e.rowCount} 行 · ${e.durationMs}ms · ${e.env}${e.truncated ? " · 已截断" : ""}</div>` : ""}
    </div>`).join("") : `<div class="empty-state"><h3>暂无审计记录</h3></div>`;
  } catch (e) { box.innerHTML = `<div class="dbq-error">${esc(e.message)}</div>`; }
}
function closeDbAudit() { $("#dbAuditModal")?.classList.add("hidden"); }

// ---------- 知识库 ----------
async function loadKnowledge() {
  let items = [];
  try { items = await api("/api/org/knowledge"); } catch (e) { toast(e.message, "err"); }
  const grid = $("#knowledgeGrid");
  grid.innerHTML = items.length ? items.map((k) => `<div class="kb-card"><h4>${icon("file")}${esc(k.title)}</h4><div class="kb-content">${esc(k.content)}</div><div class="kb-card-foot">${(k.tags || []).map((t) => `<span class="t-tag">${esc(t)}</span>`).join("")}<div style="margin-left:auto;display:flex;gap:6px"><button class="btn btn-sm" onclick="openKnowledgeModal('${esc(k.id)}')">${icon("sliders")}编辑</button><button class="btn btn-sm danger" onclick="deleteKnowledge('${esc(k.id)}')">${icon("trash")}</button></div></div></div>`).join("") : `<div class="empty-state" style="grid-column:1/-1"><div class="empty-illustration">${icon("database")}</div><h3>知识库为空</h3><p>添加稳定的资料，员工执行任务时会自动引用</p><button class="btn primary" onclick="openKnowledgeModal()">${icon("plus")}新增知识</button></div>`;
}
function openKnowledgeModal(id = "") {
  // 知识条目需要缓存以回填
  api("/api/org/knowledge").then((items) => {
    const k = items.find((x) => x.id === id);
    $("#kbId").value = k?.id || "";
    $("#knowledgeModalTitle").textContent = k ? "编辑知识" : "新增知识";
    $("#kbTitle").value = k?.title || "";
    $("#kbContent").value = k?.content || "";
    $("#kbTags").value = (k?.tags || []).join(", ");
    $("#knowledgeModal").classList.remove("hidden");
  });
}
function closeKnowledgeModal() { $("#knowledgeModal").classList.add("hidden"); }
async function submitKnowledge() {
  const payload = { unlocked: true, id: $("#kbId").value || undefined, title: $("#kbTitle").value.trim(), content: $("#kbContent").value, tags: $("#kbTags").value.split(/[,，]/).map((s) => s.trim()).filter(Boolean) };
  if (!payload.title) { toast("请填写标题", "err"); return; }
  try { await api("/api/org/knowledge", { method: "POST", body: JSON.stringify(payload) }); toast("知识已保存", "ok"); closeKnowledgeModal(); loadKnowledge(); }
  catch (e) { toast(e.message, "err"); }
}
async function deleteKnowledge(id) {
  if (!(await appConfirm({
    title: "删除知识", subtitle: "从知识库中移除",
    message: "确定删除这条知识吗？",
    detail: "删除后员工将无法再引用这条内容，操作前会先备份。",
    okText: "确认删除", icon: "file",
  }))) return;
  try { await api(`/api/org/knowledge/${encodeURIComponent(id)}/delete`, { method: "POST", body: JSON.stringify({ unlocked: true }) }); toast("已删除", "ok"); loadKnowledge(); }
  catch (e) { toast(e.message, "err"); }
}

// 让员工列表的操作列支持「工作台」入口（点击姓名打开详情）
document.addEventListener("click", (e) => {
  const el = e.target.closest?.("[data-emp-detail]");
  if (el) { e.preventDefault(); openEmpDetail(el.getAttribute("data-emp-detail")); }
});

// ---------- 命令面板 ----------
const COMMANDS = [
  { group: "导航", label: "概览", hint: "系统状态与环境", icon: "grid", run: () => switchTab("overview") },
  { group: "导航", label: "资源管理", hint: "启停扩展 / 技能", icon: "plug", run: () => switchTab("resources") },
  { group: "导航", label: "组织概览", hint: "查看组织架构图", icon: "network", run: () => switchTab("org") },
  { group: "导航", label: "员工管理", hint: "创建与管理数字员工", icon: "users", run: () => switchTab("employees") },
  { group: "导航", label: "团队 Group", hint: "组建协作团队", icon: "briefcase", run: () => switchTab("groups") },
  { group: "导航", label: "任务看板", hint: "派活与执行", icon: "list", run: () => switchTab("tasks") },
  { group: "导航", label: "协作中心", hint: "消息与交接", icon: "activity", run: () => switchTab("collab") },
  { group: "导航", label: "自主工作", hint: "定时自动开工", icon: "zap", run: () => switchTab("autonomous") },
  { group: "导航", label: "知识库", hint: "组织共享知识", icon: "database", run: () => switchTab("knowledge") },
  { group: "导航", label: "会话中心", hint: "浏览历史会话（N）", icon: "clock", run: () => switchTab("sessions") },
  { group: "导航", label: "专注模式", hint: "只显示会话中心，最大化工作区（Alt+F / Esc 退出）", icon: "focus", run: () => toggleFocusMode() },
  { group: "导航", label: "管家", hint: "问系统配置、让它代劳", icon: "sparkle", run: () => openButler() },
  { group: "导航", label: "设置编辑", hint: "编辑配置 JSON", icon: "sliders", run: () => switchTab("settings") },
  { group: "导航", label: "通知设置", hint: "任务完成的桌面通知与提示音", icon: "bell", run: () => switchTab("notifications") },
  { group: "导航", label: "模型与认证", hint: "管理模型端点", icon: "cpu", run: () => switchTab("models") },
  { group: "操作", label: "新增模型", hint: "配置一个新的模型端点", icon: "plus", run: () => { switchTab("models"); setTimeout(openAddModel, 120); } },
  { group: "操作", label: "新增员工", hint: "创建一个数字员工", icon: "plus", run: () => { switchTab("employees"); setTimeout(() => openEmployeeModal(), 120); } },
  { group: "操作", label: "新建任务", hint: "创建并派活", icon: "plus", run: () => { switchTab("tasks"); setTimeout(openTaskModal, 120); } },
  { group: "操作", label: "新建团队", hint: "组建协作团队", icon: "plus", run: () => { switchTab("groups"); setTimeout(openGroupModal, 120); } },
  { group: "操作", label: "新建自主工作", hint: "配置定时任务", icon: "plus", run: () => { switchTab("autonomous"); setTimeout(openTriggerModal, 120); } },
  { group: "操作", label: "刷新数据", hint: "重新加载概览", icon: "refresh", run: () => refreshAll() },
  { group: "操作", label: "重启服务", hint: "停止并重新拉起管理服务", icon: "restart", run: () => openRestartModal() },
  { group: "操作", label: "导入技能与工作流", hint: "从 QoderWake 导出目录批量导入", icon: "wand", run: () => openImportModal() },
  { group: "外观", label: "切换浅色主题", hint: "明亮界面", icon: "sun", run: () => applyTheme("light") },
  { group: "外观", label: "切换深色主题", hint: "护眼界面", icon: "moon", run: () => applyTheme("dark") },
];

// ---------- 快捷键自定义（Esc 为系统保留键，不可改） ----------
const SHORTCUTS_KEY = "pi-admin-shortcuts";
// 侧栏全部菜单页（来自 TAB_TITLES）+ 4 个全局浮层操作；未配置的默认留空＝未设置
const SHORTCUT_DEFAULTS = { command: "mod+k", focus: "alt+f", sessions: "n", msg: "m", butler: "b" };
const SHORTCUT_DEFS = [
  { id: "command", label: "命令面板", hint: "打开 / 关闭命令面板", group: "全局操作" },
  { id: "focus", label: "专注模式", hint: "最大化会话中心，Esc 退出", group: "全局操作" },
  { id: "msg", label: "消息中心", hint: "唤起 / 收起消息中心", group: "全局操作" },
  { id: "butler", label: "管家", hint: "唤起 / 收起浮动管家", group: "全局操作" },
  ...Object.entries(TAB_TITLES).map(([id, label]) => ({ id, label, hint: `快速跳转到「${label}」`, group: "菜单导航" })),
];
let shortcutMap = {};
let shortcutCaptureId = null;

function isTypingTarget(t) {
  return !!(t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable));
}
/** 从键盘事件生成规范键位串：mod=⌘/Ctrl，alt=⌥/Alt，单键用物理码避免 macOS Option 特殊字符 */
function shortcutFromEvent(e) {
  if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(e.key)) return null;
  const parts = [];
  if (e.metaKey || e.ctrlKey) parts.push("mod");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  let k = "";
  const code = e.code || "";
  if (/^Key[A-Z]$/.test(code)) k = code.slice(3).toLowerCase();
  else if (/^Digit[0-9]$/.test(code)) k = code.slice(5);
  else if (/^F\d{1,2}$/.test(code)) k = code.toLowerCase();
  else k = (e.key || "").toLowerCase();
  if (k === " ") k = "space";
  if (!k) return null;
  parts.push(k);
  return parts.join("+");
}
function shortcutDisplay(spec) {
  if (!spec) return "未设置";
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || "");
  return spec.split("+").map((p) => {
    if (p === "mod") return isMac ? "⌘" : "Ctrl";
    if (p === "alt") return isMac ? "⌥" : "Alt";
    if (p === "shift") return isMac ? "⇧" : "Shift";
    return p.length === 1 ? p.toUpperCase() : p;
  }).join(isMac ? "" : "+");
}
function loadShortcuts() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(SHORTCUTS_KEY) || "{}") || {}; } catch {}
  shortcutMap = {};
  // 老用户已存的键位保留；新项默认取 SHORTCUT_DEFAULTS，没有则留空（未设置）
  for (const d of SHORTCUT_DEFS) shortcutMap[d.id] = typeof saved[d.id] === "string" ? saved[d.id] : (SHORTCUT_DEFAULTS[d.id] || "");
  applyShortcutBadges();
}
function saveShortcuts() {
  try { localStorage.setItem(SHORTCUTS_KEY, JSON.stringify(shortcutMap)); } catch {}
  applyShortcutBadges();
  renderShortcutList();
}
function applyShortcutBadges() {
  // 侧栏固定角标：command / focus / butler，未设置则隐藏
  $$("[data-shortcut-badge]").forEach((el) => {
    const spec = shortcutMap[el.dataset.shortcutBadge];
    el.classList.toggle("hidden", !spec);
    if (spec) el.textContent = shortcutDisplay(spec);
  });
  // 菜单页角标：有快捷键才动态插入 kbd，未设置不显示
  $$(".nav-item[data-tab]").forEach((btn) => {
    const spec = shortcutMap[btn.dataset.tab];
    let kbd = btn.querySelector(":scope > kbd.nav-shortcut");
    if (!spec) { if (kbd) kbd.remove(); return; }
    if (!kbd) { kbd = document.createElement("kbd"); kbd.className = "nav-shortcut"; btn.appendChild(kbd); }
    kbd.textContent = shortcutDisplay(spec);
  });
  // 命令面板：给已设快捷键的命令项补上键位提示
  const labelToId = Object.fromEntries(SHORTCUT_DEFS.map((d) => [d.label, d.id]));
  for (const c of COMMANDS) {
    const base = COMMON_CMD_HINTS[c.label];
    if (!base) continue;
    const spec = shortcutMap[labelToId[c.label]];
    c.hint = spec ? `${base}（${shortcutDisplay(spec)}）` : base;
  }
}
const COMMON_CMD_HINTS = {
  "会话中心": "浏览历史会话",
  "专注模式": "只显示会话中心，最大化工作区",
  "管家": "问系统配置、让它代劳",
};
function runShortcut(id) {
  if (id === "command") $("#commandModal").classList.contains("hidden") ? openCommandPalette() : closeCommandPalette();
  else if (id === "focus") toggleFocusMode();
  else if (id === "msg") toggleMsgCenter();
  else if (id === "butler") toggleButlerFloat();
  else switchTab(id); // 其余均为菜单页 tab
}
function renderShortcutList() {
  const box = $("#shortcutList");
  if (!box) return;
  let html = "", lastGroup = "";
  for (const d of SHORTCUT_DEFS) {
    if (d.group !== lastGroup) { html += `<div class="shortcut-group">${esc(d.group)}</div>`; lastGroup = d.group; }
    const spec = shortcutMap[d.id];
    html += `<div class="shortcut-row">
      <div class="shortcut-info"><strong>${esc(d.label)}</strong><span>${esc(d.hint)}</span></div>
      <button class="shortcut-key ${spec ? "" : "unset"} ${shortcutCaptureId === d.id ? "capturing" : ""}" data-shortcut="${d.id}" onclick="startShortcutCapture('${d.id}')">${shortcutCaptureId === d.id ? "请按键…" : esc(shortcutDisplay(spec))}</button>
      <button class="btn ghost btn-sm" onclick="resetOneShortcut('${d.id}')" title="恢复此项默认">↺</button>
    </div>`;
  }
  box.innerHTML = html;
}
function startShortcutCapture(id) {
  shortcutCaptureId = id;
  renderShortcutList();
  toast("请按下新的组合键，Esc 取消", "info");
}
function cancelShortcutCapture() { shortcutCaptureId = null; renderShortcutList(); }
function applyCapturedShortcut(spec) {
  const id = shortcutCaptureId;
  shortcutCaptureId = null;
  const conflict = SHORTCUT_DEFS.find((d) => d.id !== id && shortcutMap[d.id] === spec);
  if (conflict) { toast(`「${conflict.label}」已占用该键位，请换一个`, "err"); renderShortcutList(); return; }
  shortcutMap[id] = spec;
  saveShortcuts();
  toast(`已设置为 ${shortcutDisplay(spec)}`, "ok");
}
function resetOneShortcut(id) {
  if (!SHORTCUT_DEFS.some((x) => x.id === id)) return;
  shortcutMap[id] = SHORTCUT_DEFAULTS[id] || "";
  saveShortcuts();
}
function resetShortcuts() {
  for (const d of SHORTCUT_DEFS) shortcutMap[d.id] = SHORTCUT_DEFAULTS[d.id] || "";
  saveShortcuts();
  toast("快捷键已恢复默认", "ok");
}
loadShortcuts();

// ---------- 桌面通知 + 提示音（配置存本地，触发挂在 mcPush） ----------
const NOTIF_KEY = "pi-admin-notifications";
// 事件清单与消息中心 kind 对齐；done/failed/confirm/approval 是任务类，默认开
const NOTIF_EVENTS = [
  { kind: "done", label: "任务完成", desc: "任务执行成功" },
  { kind: "failed", label: "任务失败 / 受阻", desc: "执行失败或受阻" },
  { kind: "confirm", label: "待你确认", desc: "任务需要验收确认" },
  { kind: "approval", label: "待你审批", desc: "有审批请求待处理" },
  { kind: "message", label: "员工回复", desc: "员工在会话里回复了你" },
  { kind: "mention", label: "群聊 @我", desc: "员工在群里提到你" },
  { kind: "memory", label: "待确认记忆", desc: "新记忆需确认才注入" },
  { kind: "info", label: "其它通知", desc: "其余一般通知" },
];
// 常规事件只渲染一份：开关与时机同时作用于系统通知和浏览器通知，避免页面里两列重复卡片
const COMMON_NOTIFY_EVENTS = NOTIF_EVENTS.map((e) => ({ ...e, onlyBrowser: e.kind === "mention" || e.kind === "memory" }));
const AUTO_NOTIFY_DEFAULT_EVENTS = { done: false, failed: true, confirm: true, approval: true, info: false, message: false };
// 单个事件的提醒时机：空=跟随全局；always/background=单独覆盖
const EVENT_WHEN_OPTIONS = [["", "跟随全局"], ["always", "总是提醒"], ["background", "仅后台"]];
function cleanEventWhen(m) {
  const out = {};
  if (m && typeof m === "object") for (const [k, v] of Object.entries(m)) if (v === "always" || v === "background") out[k] = v;
  return out;
}
function eventWhenControl(scope, kind, value) {
  const cur = value === "always" || value === "background" ? value : "";
  const opts = EVENT_WHEN_OPTIONS.map(([v, label]) => `<option value="${v}" ${cur === v ? "selected" : ""}>${label}</option>`).join("");
  return `<div class="event-when-wrap"><span>时机</span><select class="event-when${cur ? " has-override" : ""}" onchange="eventWhenChange('${scope}','${kind}',this.value)" title="提醒时机：跟随全局 / 总是提醒 / 仅后台">${opts}</select></div>`;
}
function eventWhenChange(scope, kind, value) {
  const v = value === "always" || value === "background" ? value : "";
  if (scope === "auto") { autoCfg.eventWhen[kind] = v; syncAutoCfg(); return; }
  // 常规事件的时机和全局时机一样，两种通知共用；改任一侧都同步到另一侧
  notifCfg.eventWhen[kind] = v;
  nativeCfg.eventWhen[kind] = v;
  saveNotifCfg();
  saveNativeCfg();
}
function renderCommonEvents() {
  const box = $("#commonEventList");
  if (!box) return;
  box.innerHTML = COMMON_NOTIFY_EVENTS.map((e) => {
    const on = e.onlyBrowser ? notifCfg.events[e.kind] !== false : (nativeCfg.events?.[e.kind] !== false);
    return `<div class="shortcut-row" title="${esc(e.desc)}">
      <label class="pkg-config-toggle"><input type="checkbox" data-common-kind="${e.kind}" ${on ? "checked" : ""} onchange="commonEventChange('${e.kind}', this.checked)"><span></span></label>
      <div class="shortcut-info"><strong>${esc(e.label)}</strong><span>${esc(e.desc)}${e.onlyBrowser ? " · 仅浏览器" : ""}</span></div>
      ${eventWhenControl("common", e.kind, notifCfg.eventWhen[e.kind])}
    </div>`;
  }).join("");
}
function commonEventChange(kind, checked) {
  if (kind === "mention" || kind === "memory") {
    // 浏览器通知专有事件：系统通知不投递这类事件，开关只写浏览器配置
    notifCfg.events[kind] = !!checked;
    saveNotifCfg();
    return;
  }
  notifCfg.events[kind] = !!checked;
  nativeCfg.events[kind] = !!checked;
  saveNotifCfg();
  saveNativeCfg();
}
const NOTIF_DEFAULTS = { enabled: false, sound: true, when: "background", eventWhen: {}, auto: { enabled: true, events: { ...AUTO_NOTIFY_DEFAULT_EVENTS }, eventWhen: {} } };
let notifCfg = {};
let notifAudioCtx = null;
let autoCfg = { enabled: true, events: { ...AUTO_NOTIFY_DEFAULT_EVENTS }, eventWhen: {} };
let notifyPageForeground = false; // 与服务端同步：页面是否被看到，决定 background 时机是否静默

function loadNotifCfg() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(NOTIF_KEY) || "{}") || {}; } catch {}
  const savedAuto = saved.auto && typeof saved.auto === "object" ? saved.auto : {};
  notifCfg = {
    ...NOTIF_DEFAULTS, ...saved,
    eventWhen: cleanEventWhen(saved.eventWhen),
    auto: { enabled: savedAuto.enabled !== false, events: { ...AUTO_NOTIFY_DEFAULT_EVENTS, ...(savedAuto.events || {}) }, eventWhen: cleanEventWhen(savedAuto.eventWhen) },
  };
  if (!saved.events || typeof saved.events !== "object") {
    notifCfg.events = Object.fromEntries(NOTIF_EVENTS.map((e) => [e.kind, true]));
  } else {
    notifCfg.events = { ...Object.fromEntries(NOTIF_EVENTS.map((e) => [e.kind, true])), ...saved.events };
  }
  autoCfg = { enabled: notifCfg.auto.enabled, events: { ...notifCfg.auto.events }, eventWhen: { ...notifCfg.auto.eventWhen } };
  renderNotifUI();
}
function saveNotifCfg() {
  try { localStorage.setItem(NOTIF_KEY, JSON.stringify(notifCfg)); } catch {}
  renderNotifUI();
}
/** 通知权限状态：unsupported / denied / granted / default */
function notifPermission() {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}
function renderNotifyTiming() {
  const when = $("#notifWhen");
  if (when) when.value = notifCfg.when || "background";
  const hint = $("#notifWhenHint");
  if (hint) {
    hint.textContent = notifCfg.when === "always"
      ? "默认总弹 · 事件可覆盖"
      : notifyPageForeground ? "默认前台静默 · 可覆盖" : "默认后台提醒 · 可覆盖";
  }
}
function renderNotifUI() {
  const enabled = $("#notifEnabled"), sound = $("#notifSound");
  if (enabled) enabled.checked = !!notifCfg.enabled;
  if (sound) sound.checked = !!notifCfg.sound;
  renderNotifyTiming();
  const perm = notifPermission();
  const hint = $("#notifPermHint");
  if (hint) {
    hint.textContent = perm === "granted" ? "已授权" : perm === "denied" ? "权限被拒绝 · 点右侧查看开启步骤" : perm === "unsupported" ? "浏览器不支持桌面通知" : "尚未授权";
    hint.style.color = perm === "granted" ? "var(--green)" : perm === "denied" ? "var(--red)" : "var(--text-3)";
  }
  const chip = $("#browserStatusChip");
  if (chip) {
    const on = !!notifCfg.enabled && perm === "granted";
    chip.textContent = perm === "unsupported" ? "浏览器 · 不支持" : perm === "denied" ? "浏览器 · 权限被拒" : on ? "浏览器 · 已启用" : "浏览器 · 未启用";
    chip.classList.toggle("on", on);
    chip.classList.toggle("warn", perm === "denied");
  }
  const permBtn = $("#notifPermBtn");
  if (permBtn) {
    permBtn.classList.toggle("hidden", perm === "granted" || perm === "unsupported");
    permBtn.disabled = false; // 被拒绝时也要可点：弹开启指引并可重新检测
    permBtn.textContent = perm === "denied" ? "查看开启方法" : "授权通知";
    permBtn.classList.toggle("primary", perm === "default");
  }
  renderCommonEvents();
}
function notifConfigChange() {
  notifCfg.enabled = !!$("#notifEnabled")?.checked;
  notifCfg.sound = !!$("#notifSound")?.checked;
  notifCfg.when = $("#notifWhen")?.value || "background";
  nativeCfg.when = notifCfg.when;
  saveNotifCfg();
  saveNativeCfg(); // 提醒时机是全局配置，同步给服务端，系统通知也跟着变
  if (notifCfg.enabled && notifPermission() === "default") notifRequestPermission();
}
async function notifRequestPermission() {
  if (notifPermission() === "unsupported") { toast("当前浏览器不支持桌面通知", "err"); return; }
  if (notifPermission() === "denied") { openNotifGuide(); return; }
  try {
    const r = await Notification.requestPermission();
    renderNotifUI();
    if (r === "granted") toast("通知已授权", "ok");
    else toast("未授权，桌面通知不会弹出", "warn");
  } catch (e) { toast("授权失败：" + e.message, "err"); }
}
/** 授权按钮统一入口：未授权直接请求；被拒绝时弹开启指引（浏览器不允许 JS 重新弹框） */
function notifPermAction() {
  const perm = notifPermission();
  if (perm === "unsupported") { toast("当前浏览器不支持桌面通知", "err"); return; }
  if (perm === "granted") { toast("通知已授权", "ok"); return; }
  if (perm === "denied") { openNotifGuide(); return; }
  notifRequestPermission();
}
function openNotifGuide() { $("#notifGuideModal")?.classList.remove("hidden"); }
function closeNotifGuide() { $("#notifGuideModal")?.classList.add("hidden"); }
/** 用户在浏览器设置里改完后重新读取权限，无需刷新页面 */
async function notifRecheckPermission() {
  const perm = notifPermission();
  if (perm === "granted") {
    closeNotifGuide();
    renderNotifUI();
    toast("通知已授权，可以开始接收提醒了", "ok");
    return;
  }
  if (perm === "default") {
    closeNotifGuide();
    await notifRequestPermission();
    return;
  }
  if (perm === "unsupported") {
    toast("当前浏览器不支持桌面通知", "err");
    return;
  }
  toast("还是被拒绝状态，请按上面的步骤把通知改成「允许」后再试", "warn");
}
/** Web Audio 生成短提示音，无需外部音频文件 */
function notifPlaySound(kind) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!notifAudioCtx) notifAudioCtx = new Ctx();
    if (notifAudioCtx.state === "suspended") notifAudioCtx.resume();
    const fail = kind === "failed";
    const notes = fail ? [440, 330] : [660, 880];
    notes.forEach((freq, i) => {
      const osc = notifAudioCtx.createOscillator();
      const gain = notifAudioCtx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const t0 = notifAudioCtx.currentTime + i * 0.14;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.18, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.13);
      osc.connect(gain).connect(notifAudioCtx.destination);
      osc.start(t0); osc.stop(t0 + 0.14);
    });
  } catch {}
}
/** 通知点击后直达对应会话：群聊走群聊会话，其余走 Pi 会话文件 */
async function openNotifyTarget(target) {
  if (!target || typeof target !== "object") return;
  const t = target.target && typeof target.target === "object" ? target.target : target;
  if (!t.groupId && !t.file) return;
  try { window.focus(); } catch {}
  switchTab("sessions");
  try { await loadSessions(); } catch {}
  try {
    if (t.groupId) {
      await viewGroupSession(String(t.groupId), String(t.chatId || MAIN_CHAT_ID));
      toast("已打开通知对应的群聊会话", "ok");
    } else {
      const file = String(t.file);
      const s = sessionsCache.find((x) => x.file === file) || groupSessions().find((x) => x.file === file);
      if (s?.isGroup) await viewGroupSession(s.groupId, s.chatId);
      else await viewSession(file, s?.name || "");
      toast("已打开通知对应的会话", "ok");
    }
  } catch (e) { toast("打开会话失败：" + (e?.message || "未知错误"), "err"); }
}
/** 由 mcPush 调用：按配置决定是否弹系统通知 + 播放提示音 */
function maybeNotify(m) {
  if (!notifCfg.enabled || !m) return;
  const kind = String(m.kind || "info");
  const isAuto = !!m.auto && autoCfg.enabled !== false;
  const events = isAuto ? autoCfg.events : notifCfg.events;
  if (events[kind] === false) return;
  const override = isAuto ? autoCfg.eventWhen?.[kind] : notifCfg.eventWhen?.[kind];
  const when = override === "always" || override === "background" ? override : notifCfg.when;
  if (when === "background" && !document.hidden) return;
  if (notifCfg.sound) notifPlaySound(kind);
  if (notifPermission() === "granted") {
    try {
      const target = m.target || (m.groupId ? { groupId: m.groupId, chatId: m.chatId || MAIN_CHAT_ID } : m.file ? { file: m.file } : null);
      const n = new Notification(m.title || "Pi Admin 提醒", {
        body: String(m.body || "").slice(0, 160),
        tag: String(m.key || `pi-${Date.now()}`),
        silent: !notifCfg.sound,
        data: target || {},
      });
      n.onclick = () => {
        try { openNotifyTarget(n.data || target); } catch {}
        try { window.focus(); } catch {} try { n.close(); } catch {}
      };
    } catch {}
  }
}
function notifTest() {
  if (notifCfg.sound) notifPlaySound("done");
  if (notifPermission() === "granted") {
    try { new Notification("Pi Admin 测试通知", { body: "看到这条就说明桌面通知可用了", tag: "pi-notif-test" }); toast("测试通知已发送", "ok"); }
    catch (e) { toast("通知发送失败：" + e.message, "err"); }
  } else toast("提示音已播放；桌面通知需先授权", "warn");
}

// ---------- 系统通知（服务端直发 macOS 通知中心，不依赖浏览器授权） ----------
const AUTO_NOTIFY_EVENTS = [
  { kind: "done", label: "例行完成", desc: "定时巡检 / 群聊 / SOP 完成（默认静音）" },
  { kind: "failed", label: "失败 / 受阻", desc: "异常仍提醒，默认开" },
  { kind: "confirm", label: "待确认", desc: "需要人工验收" },
  { kind: "approval", label: "待审批", desc: "工具执行需要确认" },
  { kind: "message", label: "例行回复", desc: "自主任务会话里的员工回复（默认静音）" },
  { kind: "info", label: "其它提醒", desc: "任务交接等其它事件" },
];
let nativeCfg = { enabled: false, sound: true, when: "background", events: {}, eventWhen: {}, platform: "", icon: false, auto: { enabled: true, events: { ...AUTO_NOTIFY_DEFAULT_EVENTS }, eventWhen: {} } };
function loadNativeCfg() {
  api("/api/native-notify").then((r) => {
    if (!r?.ok) return;
    nativeCfg = {
      enabled: !!r.config?.enabled,
      sound: r.config?.sound !== false,
      when: r.config?.when === "always" ? "always" : "background",
      events: r.config?.events || {},
      eventWhen: cleanEventWhen(r.config?.eventWhen),
      platform: r.platform || "",
      icon: !!r.appIcon,
      auto: { enabled: r.config?.auto?.enabled !== false, events: { ...AUTO_NOTIFY_DEFAULT_EVENTS, ...(r.config?.auto?.events || {}) }, eventWhen: cleanEventWhen(r.config?.auto?.eventWhen) },
    };
    notifyPageForeground = !!r.foreground;
    notifCfg.when = nativeCfg.when;
    notifCfg.eventWhen = { ...nativeCfg.eventWhen };
    autoCfg = { enabled: nativeCfg.auto.enabled, events: { ...nativeCfg.auto.events }, eventWhen: { ...nativeCfg.auto.eventWhen } };
    renderNotifUI(); renderNativeUI(); renderAutoUI();
  }).catch(() => {});
}
function renderNativeUI() {
  const en = $("#nativeEnabled"), snd = $("#nativeSound"), hint = $("#nativeNotifyHint");
  if (en) en.checked = !!nativeCfg.enabled;
  if (snd) snd.checked = !!nativeCfg.sound;
  const mac = nativeCfg.platform === "darwin";
  if (hint) {
    const iconText = nativeCfg.icon ? "Pi Admin 图标" : "服务端直发";
    const timingText = nativeCfg.when === "always" ? "总是提醒" : notifyPageForeground ? "前台静默" : "后台提醒";
    hint.textContent = mac
      ? (nativeCfg.enabled ? `已启用 · ${iconText} · ${timingText}` : "未启用")
      : "仅 macOS 可用（当前非 macOS）";
    hint.style.color = !mac ? "var(--text-3)" : nativeCfg.enabled ? "var(--green)" : "var(--text-3)";
  }
  const chip = $("#nativeStatusChip");
  if (chip) {
    const on = mac && nativeCfg.enabled;
    chip.textContent = !mac ? "系统通知 · 仅 macOS" : on ? "系统通知 · 已启用" : "系统通知 · 未启用";
    chip.classList.toggle("on", on);
  }
  renderCommonEvents();
}
function renderAutoUI() {
  const en = $("#autoSeparateEnabled");
  if (en) en.checked = autoCfg.enabled !== false;
  const chip = $("#autoStatusChip");
  if (chip) {
    const separate = autoCfg.enabled !== false;
    chip.textContent = separate ? "自主任务 · 独立策略" : "自主任务 · 跟随常规";
    chip.classList.toggle("on", separate);
  }
  const hint = $("#autoPolicyHint");
  if (hint) hint.textContent = autoCfg.enabled !== false ? "完成静音 · 异常提醒" : "跟随常规事件规则";
  const box = $("#autoEventList");
  if (box) {
    box.innerHTML = AUTO_NOTIFY_EVENTS.map((e) => `
      <div class="shortcut-row" title="${esc(e.desc)}">
        <label class="pkg-config-toggle"><input type="checkbox" data-auto-kind="${e.kind}" ${autoCfg.events[e.kind] !== false ? "checked" : ""} onchange="autoEventChange('${e.kind}', this.checked)"><span></span></label>
        <div class="shortcut-info"><strong>${esc(e.label)}</strong><span>${esc(e.desc)}</span></div>
        ${eventWhenControl("auto", e.kind, autoCfg.eventWhen[e.kind])}
      </div>`).join("");
  }
}
function saveNativeCfg() {
  api("/api/native-notify", { method: "POST", body: JSON.stringify(nativeCfg) }).then(() => renderNativeUI()).catch((e) => toast(e.message, "err"));
}
/** 自主任务策略同时写服务端（系统通知）和本浏览器（浏览器通知），避免两条通道行为不一致 */
function syncAutoCfg() {
  const auto = { enabled: autoCfg.enabled !== false, events: { ...autoCfg.events }, eventWhen: { ...autoCfg.eventWhen } };
  nativeCfg.auto = auto;
  notifCfg.auto = { enabled: auto.enabled, events: { ...auto.events }, eventWhen: { ...auto.eventWhen } };
  saveNativeCfg();
  saveNotifCfg();
  renderAutoUI();
}
function nativeCfgChange() {
  nativeCfg.enabled = !!$("#nativeEnabled")?.checked;
  nativeCfg.sound = !!$("#nativeSound")?.checked;
  saveNativeCfg();
}
function autoCfgChange() { autoCfg.enabled = !!$("#autoSeparateEnabled")?.checked; syncAutoCfg(); }
function autoEventChange(kind, checked) { autoCfg.events[kind] = !!checked; syncAutoCfg(); }
function nativeNotifyTest(auto = false) {
  api("/api/native-notify/test", { method: "POST", body: JSON.stringify({ auto: !!auto }) }).then((r) => {
    if (r?.ok) toast(auto ? "自主任务测试通知已发出，看右上角通知中心" : "系统通知已发出，看右上角通知中心", "ok");
    else toast(r?.platform !== "darwin" ? "仅 macOS 支持系统通知" : "发送失败，请检查服务日志", "err");
  }).catch((e) => toast(e.message, "err"));
}
loadNotifCfg();
loadNativeCfg();
renderAutoUI();
/** 页面可见性实时上报：when=background 时服务端据此决定要不要弹系统通知 */
function reportNotifyFocus(background = document.hidden) {
  notifyPageForeground = !background;
  api("/api/native-notify/focus", { method: "POST", body: JSON.stringify({ background }) }).catch(() => {});
  renderNotifyTiming();
  renderNativeUI();
}
document.addEventListener("visibilitychange", () => reportNotifyFocus());
window.addEventListener("pagehide", () => reportNotifyFocus(true));
reportNotifyFocus();

let cmdIndex = 0;
let cmdMatches = [];

function renderCommands(q = "") {
  cmdMatches = COMMANDS.filter((c) => !q || `${c.label} ${c.hint} ${c.group}`.toLowerCase().includes(q.toLowerCase()));
  cmdIndex = 0;
  let html = "", lastGroup = "";
  cmdMatches.forEach((c, i) => {
    if (c.group !== lastGroup) { html += `<div class="command-group">${c.group}</div>`; lastGroup = c.group; }
    html += `<button class="command-item ${i === 0 ? "selected" : ""}" data-i="${i}">${icon(c.icon)}<span class="cmd-label">${esc(c.label)}</span><span class="cmd-hint">${esc(c.hint)}</span></button>`;
  });
  $("#commandList").innerHTML = html || `<div class="empty-state"><div class="empty-illustration">${icon("search")}</div><h3>没有匹配的命令</h3><p>换个关键词试试</p></div>`;
  $$(".command-item").forEach((el) => el.addEventListener("click", () => runCommand(Number(el.dataset.i))));
}

function openCommandPalette() {
  $("#commandModal").classList.remove("hidden");
  $("#commandInput").value = "";
  renderCommands();
  $("#commandInput").focus();
}
function closeCommandPalette() { $("#commandModal").classList.add("hidden"); }
function runCommand(i) {
  const cmd = cmdMatches[i];
  if (!cmd) return;
  closeCommandPalette();
  setTimeout(() => cmd.run(), 60);
}

$("#commandInput")?.addEventListener("input", (e) => renderCommands(e.target.value));
document.addEventListener("keydown", (e) => {
  // 录制快捷键时：任意按键即录入（Esc 取消），不走正常分发
  if (shortcutCaptureId) {
    e.preventDefault();
    if (e.key === "Escape") { cancelShortcutCapture(); return; }
    const spec = shortcutFromEvent(e);
    if (spec) applyCapturedShortcut(spec);
    return;
  }
  // 统一分发：按当前映射匹配快捷键
  const spec = shortcutFromEvent(e);
  if (spec) {
    const typing = isTypingTarget(e.target);
    const cmdOpen = !$("#commandModal")?.classList.contains("hidden");
    const bare = !spec.includes("+"); // 无修饰键的单键
    for (const d of SHORTCUT_DEFS) {
      if (shortcutMap[d.id] !== spec) continue;
      // 命令面板项任何时候可 toggle；其余在面板打开时不触发，单键在输入框内不触发
      if (d.id !== "command" && (cmdOpen || (bare && typing))) continue;
      e.preventDefault();
      runShortcut(d.id);
      return;
    }
  }
  if (e.key === "Escape") {
    if ($("#gcFiles") && !$("#gcFiles").classList.contains("hidden")) { gcCloseFiles(); return; }
    if ($("#msgCenterPanel") && !$("#msgCenterPanel").classList.contains("hidden")) closeMsgCenter();
    else if ($("#groupInfoModal") && !$("#groupInfoModal").classList.contains("hidden")) closeGroupInfo();
    else if ($("#groupModal") && !$("#groupModal").classList.contains("hidden")) closeGroupModal();
    else if ($("#notifGuideModal") && !$("#notifGuideModal").classList.contains("hidden")) closeNotifGuide();
    else if (!$("#confirmModal").classList.contains("hidden")) resolveConfirm(false);
    else if (!$("#sopStartModal").classList.contains("hidden")) closeSopStart();
    else if (!gcSopState.collapsed && $("#gcSopPanel")) { gcSopState.collapsed = true; gcSopRender(); }
    else if (gcState.host === "session" && !$("#sessionGroupHost")?.classList.contains("hidden")) closeGroupChat();
    else if (!$("#groupChatModal").classList.contains("hidden")) closeGroupChat();
    else if (!$("#commandModal").classList.contains("hidden")) closeCommandPalette();
    else if (!$("#assignModal").classList.contains("hidden")) closeAssignModal();
    else if (!$("#employeeModal").classList.contains("hidden")) closeEmployeeModal();
    else if (!$("#departmentModal").classList.contains("hidden")) closeDepartmentModal();
    else if (!$("#modelModal").classList.contains("hidden")) closeAddModel();
    else if (!$("#setDefaultModal").classList.contains("hidden")) closeSetDefault();
    else if (!$("#employeeChatModal").classList.contains("hidden")) closeEmployeeChat();
    else if (!$("#retentionConfirmModal").classList.contains("hidden")) closeRetentionConfirm();
    else if (!$("#backupCleanupModal").classList.contains("hidden")) closeBackupCleanupConfirm();
    else if ($("#butlerFloat") && !$("#butlerFloat").classList.contains("hidden")) closeButlerFloat();
    else if (document.body.classList.contains("focus-mode")) toggleFocusMode(false);
    return;
  }
  if (!$("#commandModal").classList.contains("hidden") && cmdMatches.length) {
    if (e.key === "ArrowDown") { e.preventDefault(); cmdIndex = (cmdIndex + 1) % cmdMatches.length; highlightCmd(); }
    if (e.key === "ArrowUp") { e.preventDefault(); cmdIndex = (cmdIndex - 1 + cmdMatches.length) % cmdMatches.length; highlightCmd(); }
    if (e.key === "Enter") { e.preventDefault(); runCommand(cmdIndex); }
  }
});
function highlightCmd() {
  $$(".command-item").forEach((el, i) => el.classList.toggle("selected", i === cmdIndex));
  $$(".command-item")[cmdIndex]?.scrollIntoView({ block: "nearest" });
}

// ---------- 时钟 / 问候 ----------
function tickClock() {
  const now = new Date();
  $("#clock").textContent = now.toLocaleTimeString("zh-CN", { hour12: false });
  const h = now.getHours();
  const g = h < 6 ? "夜深了" : h < 11 ? "早上好" : h < 14 ? "中午好" : h < 18 ? "下午好" : "晚上好";
  const el = $("#greeting");
  if (el && !el.textContent.startsWith(g)) el.textContent = `${g}，一切都就绪`;
}
setInterval(tickClock, 1000);
tickClock();

async function refreshAll() {
  try {
    await loadOverview();
    if ($("#view-resources").classList.contains("active")) await loadResources();
    if ($("#view-skilllib").classList.contains("active")) await loadSkillLib();
    if ($("#view-org").classList.contains("active")) await loadOrgOverview();
    if ($("#view-employees").classList.contains("active")) await loadEmployees();
    if ($("#view-groups").classList.contains("active")) await loadGroups();
    if ($("#view-tasks").classList.contains("active")) await loadTasks();
    if ($("#view-collab").classList.contains("active")) await loadCollab();
    if ($("#view-autonomous").classList.contains("active")) await loadTriggers();
    if ($("#view-knowledge").classList.contains("active")) await loadKnowledge();
    if ($("#view-packages").classList.contains("active")) await loadPiPackages();
    toast("数据已刷新", "ok");
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 管家与导入 ----------
let importItems = [];

// ===== 浮动管家：独立 SSE 通道，不占用会话中心的 chatFile / chatES =====
// 会话中心保持原样，管家独自持有 fixed 会话与连接；打开/关闭互不影响。
const bfState = {
  file: null, es: null, streaming: false,
  streamEl: null, streamText: "", toolRecords: [], runTools: null,
  model: null, usage: null, costCny: 0, costLabels: new Set(),
  reconnectTimer: null,
  thinkingEl: null,   // 「正在思考」占位气泡：点发送到首个正文之间显示
};

function bfBox() { return $("#butlerFloat"); }
function bfMessages() { return $("#butlerMessages"); }
function bfSetStatus(kind, text) {
  const el = $("#butlerFloatStatus");
  if (!el) return;
  el.textContent = text || "";
  el.className = kind || "";
  if (kind === "err") el.title = "点击重新连接";
  else el.title = "";
}
/** SSE 断线处理：EventSource 自带自动重连，先显示「重连中」，超时仍未恢复才标记断开 */
function bfMarkReconnecting() {
  if (bfState.reconnectTimer) clearTimeout(bfState.reconnectTimer);
  if (bfState.es?.readyState === EventSource.CLOSED) bfSetStatus("err", "连接断开");
  else bfSetStatus("busy", "重连中…");
  bfState.reconnectTimer = setTimeout(() => {
    if (!bfState.es || bfState.es.readyState !== EventSource.OPEN) bfSetStatus("err", "连接断开");
  }, 8000);
}
function bfMarkOnline(d) {
  if (bfState.reconnectTimer) { clearTimeout(bfState.reconnectTimer); bfState.reconnectTimer = null; }
  if (d?.model) bfSetModelDisplay(d.model);
  bfSetStatus("ok", "在线");
}
function bfScroll() {
  const box = bfMessages();
  if (box) box.scrollTop = box.scrollHeight;
}
function bfBubble(role, text, meta = "", rich = false) {
  const wrap = document.createElement("div");
  wrap.className = `chat-msg ${role}`;
  const label = role === "user" ? "你" : "管家";
  const avatar = role === "user" ? "我" : "Pi";
  wrap.innerHTML = `<div class="chat-avatar ${role}">${esc(avatar)}</div>
    <div class="chat-msg-body"><div class="chat-msg-head"><b>${esc(label)}</b>${meta ? `<span class="chat-msg-meta">${esc(meta)}</span>` : ""}</div>
    <div class="chat-msg-text"></div></div>`;
  const el = wrap.querySelector(".chat-msg-text");
  if (rich) el.innerHTML = richMessage(text); else el.textContent = text;
  // 与会话中心同理：思考占位先显示，SSE user_echo 才送来用户消息，
  // 此时要把用户消息插到占位前面，保证「我 → 正在思考」的上下顺序。
  const box = bfMessages();
  if (role === "user" && bfState.thinkingEl?.isConnected && bfState.thinkingEl.parentNode === box) {
    box.insertBefore(wrap, bfState.thinkingEl);
  } else {
    box.appendChild(wrap);
  }
  bfScroll();
  return wrap;
}

/**
 * 管家「正在思考」占位气泡：与会话中心一致，点发送后立刻显示，
 * 模型思考阶段（无正文 delta）不再空白。首个正文到达时由 bfHideThinking 移除。
 */
function bfShowThinking() {
  if (bfState.thinkingEl?.isConnected) return;
  if (bfState.streamEl) return; // 已有正在输出的气泡（steer 排队场景），不重复占位
  const el = bfBubble("assistant", "");
  if (!el) return;
  const textEl = el.querySelector(".chat-msg-text");
  textEl.classList.add("chat-thinking");
  textEl.innerHTML = `<span class="ct-dots"><i></i><i></i><i></i></span><span class="ct-label">正在思考…</span>`;
  bfState.thinkingEl = el;
  bfScroll();
}
/** 移除占位（首个正文 / 结束 / 报错 / 重连 / 断开） */
function bfHideThinking() {
  try { bfState.thinkingEl?.remove(); } catch {}
  bfState.thinkingEl = null;
}
/** 思考阶段工具调用时更新占位文案 */
function bfThinkingStep(name) {
  if (!bfState.thinkingEl?.isConnected) return;
  const label = bfState.thinkingEl.querySelector(".ct-label");
  if (label) label.textContent = name ? `正在执行 ${name}…` : "正在思考…";
}

/** 历史过程块折叠：与会话中心一致的多步骤合并规则 */
function bfProcessFold(blocks) {
  if (!blocks?.length) return;
  const details = document.createElement("details");
  details.className = "chat-process";
  const tools = blocks.filter((b) => b.kind === "tool");
  const thinkings = blocks.filter((b) => b.kind === "thinking");
  const results = blocks.filter((b) => b.kind === "toolResult");
  const steps = tools.length || results.length;
  const hasThink = thinkings.length > 0;
  let summary = "过程细节", summaryIcon = "chevron";
  if (steps > 1 || (steps > 0 && hasThink)) {
    summary = `${hasThink ? "深度思考 · " : ""}查看 ${steps} 个步骤`;
    summaryIcon = "eye";
  } else if (steps === 1) {
    summary = `已完成 ${(tools[0] || results[0]).name || "工具"}`;
    summaryIcon = "circle-check";
  } else if (hasThink) {
    summary = "深度思考";
    summaryIcon = "sparkle";
  }
  let body = "";
  if (thinkings.length) body += thinkings.map((b) => `<div class="cp-thinking">${esc(b.text || "")}</div>`).join("");
  if (tools.length) body += tools.map((b) => `<div class="cp-tool"><b>${esc(b.name || "工具")}</b>${b.detail ? ` <span>${esc(b.detail)}</span>` : ""}</div>`).join("");
  if (results.length) body += results.map((b) => `<div class="cp-result"><b>${esc(b.name || "工具")}</b><pre>${esc(b.text || "")}</pre></div>`).join("");
  details.innerHTML = `<summary><svg class="icon" style="width:13px;height:13px"><use href="#i-${summaryIcon}"/></svg>${esc(summary)}</summary><div class="chat-process-body">${body}</div>`;
  bfMessages().appendChild(details);
  bfScroll();
}

/** 实时工具步骤：一条折叠条就地更新，不逐条刷屏 */
function bfRenderRunTools() {
  if (!bfState.toolRecords.length) return;
  const done = bfState.toolRecords.filter((r) => r.phase === "done").length;
  const running = bfState.toolRecords.length - done;
  const summary = running > 0
    ? `查看 ${bfState.toolRecords.length} 个步骤 · ${running} 进行中`
    : `查看 ${bfState.toolRecords.length} 个步骤`;
  const body = bfState.toolRecords.map((r) => {
    const mark = r.isError ? "✕" : (r.phase === "running" ? "…" : "✓");
    return `<div class="cp-tool ${r.isError ? "err" : ""}"><span class="cp-mark">${mark}</span><b>${esc(r.name)}</b>${r.detail ? ` <span>${esc(r.detail)}</span>` : ""}</div>`;
  }).join("");
  if (!bfState.runTools || !bfState.runTools.isConnected) {
    bfState.runTools = document.createElement("details");
    bfState.runTools.className = "chat-process live";
    bfState.runTools.innerHTML = `<summary><svg class="icon" style="width:13px;height:13px"><use href="#i-eye"/></svg><span class="cp-summary"></span></summary><div class="chat-process-body"></div>`;
    bfMessages().appendChild(bfState.runTools);
  }
  bfState.runTools.querySelector(".cp-summary").textContent = summary;
  bfState.runTools.querySelector(".chat-process-body").innerHTML = body;
  bfScroll();
}

function bfSetModelDisplay(model) {
  if (!model) return;
  const provider = model.provider || "";
  const modelId = model.id || model.name || "";
  if (!provider || !modelId) return;
  bfState.model = { provider, modelId };
  const sel = $("#butlerModelSelect");
  if (sel) {
    const val = `${provider}|${modelId}`;
    if ([...sel.options].some((o) => o.value === val)) sel.value = val;
    else sel.title = `${provider}/${modelId}`;
  }
}
function bfSetRunning(running) {
  bfState.streaming = running;
  const send = $("#butlerSendBtn"), stop = $("#butlerStopBtn");
  if (send) send.style.display = running ? "none" : "";
  if (stop) stop.style.display = running ? "" : "none";
  const input = $("#butlerInput");
  if (input) input.disabled = false; // 允许 steer 排队
  bfSetStatus(running ? "busy" : "", running ? "生成中…" : "就绪");
}
function bfDisconnect() {
  if (bfState.es) { try { bfState.es.close(); } catch {} bfState.es = null; }
  bfHideThinking();
  bfState.streamEl = null;
  bfState.streamText = "";
  bfState.toolRecords = [];
  bfState.runTools = null;
}
function bfWelcome(withSuggestions = false) {
  const box = bfMessages();
  if (!box) return;
  box.innerHTML = `<div class="bf-welcome"><svg class="icon"><use href="#i-sparkle"/></svg>
    <h3>有什么想做的？</h3>
    <p>管家了解 Pi Admin 的结构与当前状态，可以直接问配置、资源，或让它代劳导入。</p>
    ${withSuggestions ? `<div class="bf-suggestions">
      <button type="button" onclick="bfUseSuggestion(this.dataset.text)" data-text="介绍一下你能做什么">介绍一下你能做什么</button>
      <button type="button" onclick="bfUseSuggestion(this.dataset.text)" data-text="帮我梳理这个项目的当前状态">帮我梳理当前状态</button>
      <button type="button" onclick="bfUseSuggestion(this.dataset.text)" data-text="给我三个下一步建议">给我三个下一步建议</button>
    </div>` : ""}</div>`;
}
function bfUseSuggestion(text) {
  const input = $("#butlerInput");
  if (!input) return;
  input.value = text;
  input.focus();
  input.setSelectionRange(text.length, text.length);
}

/** 加载管家会话历史 + 建立独立 SSE 连接 */
async function bfConnect(file) {
  bfDisconnect();
  bfState.file = file;
  bfState.model = null;
  const box = bfMessages();
  box.innerHTML = `<div class="bf-welcome"><svg class="icon"><use href="#i-sparkle"/></svg><p>正在读取对话记录…</p></div>`;
  bfSetStatus("busy", "连接中");
  try {
    const d = await api(`/api/session?file=${encodeURIComponent(file)}`);
    box.innerHTML = "";
    const visible = (d.entries || []).filter((e) =>
      ["user", "assistant"].includes(e.role) && (e.text || e.blocks?.length));
    if (visible.length) {
      let pending = [];
      const flush = () => { if (pending.length) { bfProcessFold(pending); pending = []; } };
      for (const e of visible) {
        const meta = e.model ? `${e.provider}/${e.model}` : "";
        if (e.role === "user") { flush(); bfBubble("user", e.text); continue; }
        if (e.blocks?.length) pending.push(...e.blocks);
        if (e.text) { flush(); bfBubble("assistant", e.text, meta, true); }
      }
      flush();
    } else {
      bfWelcome(true);
    }
  } catch (e) {
    box.innerHTML = `<div class="bf-welcome"><svg class="icon"><use href="#i-circle-alert"/></svg><p>${esc(e.message)}</p></div>`;
  }

  try {
    const es = new EventSource(`/api/chat/stream?file=${encodeURIComponent(file)}`);
    bfState.es = es;
    es.addEventListener("hello", (ev) => {
      let d = {};
      try { d = JSON.parse(ev.data); } catch {}
      bfMarkOnline(d);
    });
    // 服务端主动关闭会话（快照更新/空闲回收/重启）会广播 closed：这不是故障，交给 EventSource 自动重连
    es.addEventListener("closed", (ev) => {
      let reason = "";
      try { reason = JSON.parse(ev.data).reason || ""; } catch {}
      bfMarkReconnecting();
    });
    es.addEventListener("process_exit", () => {
      bfHideThinking();
      bfSetRunning(false);
      bfMarkReconnecting();
    });
    es.addEventListener("state", (ev) => {
      const d = JSON.parse(ev.data);
      if (d.model) bfSetModelDisplay(d.model);
      if (typeof d.isStreaming === "boolean") bfSetRunning(d.isStreaming);
    });
    es.addEventListener("user_echo", (ev) => {
      const d = JSON.parse(ev.data);
      box.querySelectorAll(".bf-welcome").forEach((el) => el.remove());
      bfBubble("user", d.text);
    });
    es.addEventListener("run_start", () => {
      bfState.streamText = ""; bfState.streamEl = null;
      // 工具折叠条跨 assistant 消息累积，新一轮在 butlerFloatSend 里清空
      bfState.usage = null; bfState.costCny = 0; bfState.costLabels = new Set();
      bfSetRunning(true);
    });
    es.addEventListener("delta", (ev) => {
      const d = JSON.parse(ev.data);
      if (!d.text) return;
      bfHideThinking(); // 正文开始，移除「正在思考」占位
      bfState.streamText += d.text;
      if (!bfState.streamEl) {
        bfState.runTools = null; // 正文开始：定型此前的工具折叠条
        bfState.streamEl = bfBubble("assistant", "");
      }
      bfState.streamEl.querySelector(".chat-msg-text").textContent = bfState.streamText;
      bfScroll();
    });
    es.addEventListener("tool", (ev) => {
      const d = JSON.parse(ev.data);
      const name = d.name || "tool", phase = d.phase || "start";
      if (phase === "start") {
        bfThinkingStep(name); // 占位文案更新为「正在执行 xxx…」，避免长工具调用像卡死
        bfState.toolRecords.push({ name, detail: chatToolDetail(d.args), phase: "running", isError: false });
      } else {
        for (let i = bfState.toolRecords.length - 1; i >= 0; i--) {
          if (bfState.toolRecords[i].name === name && bfState.toolRecords[i].phase === "running") {
            bfState.toolRecords[i].phase = "done";
            bfState.toolRecords[i].isError = !!d.isError;
            break;
          }
        }
      }
      bfRenderRunTools();
    });
    es.addEventListener("message_end", (ev) => {
      const d = JSON.parse(ev.data);
      bfHideThinking(); // 收到结束事件即清理占位（正常/失败都走这里）
      if (d.text && bfState.streamEl) {
        const textEl = bfState.streamEl.querySelector(".chat-msg-text");
        textEl.classList.add("rt-rendered");
        textEl.innerHTML = richMessage(d.text);
      }
      else if (!d.text && bfState.streamEl) bfState.streamEl.remove();
      if (d.usage) {
        bfState.usage = mergeUsages(bfState.usage, d.usage);
        bfState.costCny += Number(d.cost?.cny) || 0;
        if (d.cost?.label) bfState.costLabels.add(d.cost.label);
        // 本轮用量由管家侧自己的徽标展示，底部不再写长文本避免撑高/闪动
      }
      bfState.streamEl = null; bfState.streamText = "";
    });
    es.addEventListener("run_end", () => {
      bfHideThinking();
      if (bfState.streamEl && !bfState.streamEl.querySelector(".chat-msg-text").textContent.trim()) bfState.streamEl.remove();
      bfState.streamEl = null; bfState.streamText = "";
      bfSetRunning(false);
    });
    es.addEventListener("stderr", (ev) => {
      const d = JSON.parse(ev.data);
      const text = String(d.text || "");
      if (/EPERM|operation not permitted/i.test(text) && /\.lock|rmdir|unlink/i.test(text)) {
        bfHideThinking();
        box.innerHTML = `<div class="bf-welcome"><svg class="icon"><use href="#i-circle-alert"/></svg>
          <h3>无法启动 Pi</h3><p>运行环境拦截了锁文件删除。请先重启管理端；若仍出现，再用普通终端启动后刷新本页。</p></div>`;
        bfSetStatus("err", "环境拦截");
        bfSetRunning(false);
      }
    });
    es.addEventListener("error", (ev) => {
      let msg = "出错了";
      try { msg = JSON.parse(ev.data).message || msg; } catch {}
      toast(msg, "err");
      bfHideThinking();
      bfSetRunning(false);
    });
    es.onerror = () => bfMarkReconnecting();
  } catch (e) {
    toast(`管家连接失败：${e.message}`, "err");
    bfSetStatus("err", "连接失败");
  }
  // 点击状态标签可手动重连
  const statusEl = $("#butlerFloatStatus");
  if (statusEl && !statusEl.dataset.clickBound) {
    statusEl.dataset.clickBound = "1";
    statusEl.style.cursor = "pointer";
    statusEl.title = "点击重新连接";
    statusEl.addEventListener("click", async () => {
      if (!bfState.file) return;
      toast("正在重连管家…", "ok");
      await bfConnect(bfState.file);
      if (bfState.es?.readyState === EventSource.OPEN) bfSetStatus("ok", "在线");
    });
  }

  await bfFillModels();
}

async function bfFillModels() {
  const sel = $("#butlerModelSelect");
  if (!sel) return;
  try {
    const data = await api("/api/models/configured");
    sel.innerHTML = (data.providers || []).map((p) =>
      `<optgroup label="${esc(p.label)}">${(p.models || []).map((m) =>
        `<option value="${esc(p.id)}|${esc(m.id)}" title="${esc(m.id)}">${esc(m.name || m.id)}</option>`).join("")}</optgroup>`).join("");
    if (bfState.model) {
      const val = `${bfState.model.provider}|${bfState.model.modelId}`;
      if ([...sel.options].some((o) => o.value === val)) sel.value = val;
    }
  } catch (e) {
    sel.innerHTML = `<option value="">模型加载失败</option>`;
  }
}

// ============================================================
// 浮动消息中心 + 任务监控
// 消息：本地持久化，已读即移除，未读最多保留 24 小时
// 监控：实时拉任务列表，执行中/待确认常驻，已完成只显示近 6 小时
// ============================================================
const MC_STORE_KEY = "pi-admin-msg-center";
const MC_MSG_TTL_MS = 24 * 60 * 60 * 1000;   // 未读消息 24 小时过期
const MC_UI_TTL_MS = 10 * 60 * 1000;         // Pi 交互请求最长挂 10 分钟，过期不再占着消息中心
const MC_DONE_TTL_MS = 6 * 60 * 60 * 1000;   // 已完成任务在监控里保留 6 小时
const MC_STATE = { tab: "messages", confirmTaskIds: new Set() };

function mcLoad() {
  try {
    const arr = JSON.parse(localStorage.getItem(MC_STORE_KEY) || "[]");
    if (!Array.isArray(arr)) return [];
    // 兼容早期入列时没写 id 的旧消息：补稳定 id，否则点击时 mcOpenMessage 定位不到
    let dirty = false;
    const out = arr.map((m, i) => {
      if (!m || m.id) return m;
      dirty = true;
      return { ...m, id: `mc_legacy_${i}_${m.at || 0}_${m.key || ""}` };
    });
    if (dirty) mcSave(out);
    return out;
  } catch { return []; }
}
function mcSave(list) {
  try { localStorage.setItem(MC_STORE_KEY, JSON.stringify(list)); } catch {}
}
/** 过期过滤：已读一律移除；未读超过 24 小时移除；Pi 交互请求超过 10 分钟移除 */
function mcPrune(list) {
  const now = Date.now();
  const kept = list.filter((m) => !m.read && (now - (m.at || 0)) < MC_MSG_TTL_MS &&
    !(String(m.key || "").startsWith("ui:") && now - (m.at || 0) > MC_UI_TTL_MS));
  if (kept.length !== list.length) mcSave(kept);
  return kept;
}
/** 收到一条新消息：同 key 去重（如同一任务状态反复推送），未读入列 */
function mcPush(msg) {
  if (!msg || !msg.key) return;
  let list = mcLoad();
  list = list.filter((m) => m.key !== msg.key); // 同任务同状态只保留最新一条
  const id = msg.id || `mc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const entry = { ...msg, id, at: Date.now(), read: false };
  list.unshift(entry);
  if (list.length > 200) list = list.slice(0, 200); // 兜底上限，防止极端堆积
  mcSave(list);
  mcRefreshBadge();
  if (!$("#msgCenterPanel")?.classList.contains("hidden")) mcRender();
  try { maybeNotify(entry); } catch {}
}
function mcUnreadCount() { return mcPrune(mcLoad()).length; }

/**
 * 角标 = 未读消息 + 监控里需要确认但消息列表尚未覆盖的任务。
 * 同一任务如果在未读消息里已有提醒，只算一次，避免重复计数。
 */
function mcBadgeCounts() {
  const msgs = mcPrune(mcLoad());
  const msgTaskIds = new Set(msgs.map((m) => String(m.taskId || "")).filter(Boolean));
  let extraConfirm = 0;
  for (const id of MC_STATE.confirmTaskIds) if (!msgTaskIds.has(id)) extraConfirm++;
  return { msg: msgs.length, monitor: MC_STATE.confirmTaskIds.size, extraConfirm, total: msgs.length + extraConfirm };
}
function mcRefreshBadge() {
  const { msg, monitor, extraConfirm, total } = mcBadgeCounts();
  const badge = $("#mcFabBadge");
  if (!badge) return;
  if (total > 0) { badge.textContent = total > 99 ? "99+" : String(total); badge.classList.remove("hidden"); }
  else badge.classList.add("hidden");
  badge.title = `未读消息 ${msg} · 待确认任务 ${monitor}`;
  const tabCount = $("#mcTabMsgCount");
  if (tabCount) { tabCount.textContent = String(msg); tabCount.classList.toggle("hidden", msg === 0); }
  const monitorCount = $("#mcTabMonitorCount");
  if (monitorCount) { monitorCount.textContent = String(monitor); monitorCount.classList.toggle("hidden", monitor === 0); }
  const hint = $("#mcFootHint");
  if (hint && MC_STATE.tab === "messages") hint.textContent = `未读 ${msg} · 待确认任务 ${extraConfirm} · 消息保留 24 小时，已读即移除`;
}
/** 独立于面板刷新待确认任务集合：面板没打开时角标也能正确点亮 */
async function mcRefreshMonitorBadge() {
  let tasks = [];
  try { tasks = await api("/api/org/tasks"); } catch { return; }
  if (!Array.isArray(tasks)) return;
  MC_STATE.confirmTaskIds = new Set(
    tasks.filter((t) => ["review", "blocked"].includes(t.status)).map((t) => String(t.id))
  );
  mcRefreshBadge();
}

/** 打开某条群聊即视作已读：清掉该群的 @我 提醒，避免看完还亮着红点 */
function mcClearGroupMentions(groupId, chatId) {
  const list = mcLoad();
  const keep = list.filter((m) => !(m.kind === "mention"
    && String(m.groupId || "") === String(groupId || "")
    && String(m.chatId || MAIN_CHAT_ID) === String(chatId || MAIN_CHAT_ID)));
  if (keep.length === list.length) return;
  mcSave(keep);
  mcRefreshBadge();
  if (!$("#msgCenterPanel")?.classList.contains("hidden")) mcRender();
}

const MC_KIND = {
  done:    { color: "var(--green)",  label: "完成" },
  failed:  { color: "var(--red)",    label: "失败" },
  confirm: { color: "var(--amber)",  label: "待确认" },
  approval:{ color: "var(--amber)",  label: "待审批" },
  mention: { color: "var(--purple)", label: "群聊@我" },
  memory:  { color: "var(--amber)",  label: "待确认记忆" },
  info:    { color: "var(--cyan)",   label: "通知" },
};
function mcAgo(at) {
  const s = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}
function mcEsc(s) { return esc(s); }

async function toggleMsgCenter() {
  const panel = $("#msgCenterPanel");
  if (!panel) return;
  if (panel.classList.contains("hidden")) openMsgCenter();
  else closeMsgCenter();
}
/** 消息中心面板定位：用户手动拖过就用存档，否则贴近 Dock（Dock 移动后随之更新） */
function mcPlacePanel(panel) {
  if (!panel) return;
  const p = bfLoadPos(MC_WIN_POS_KEY);
  if (p) {
    // 按存档精确复位：禁用飞入动画，否则 transform 会让视觉位置偏移十几像素
    panel.classList.add("bf-moved");
    panel.style.left = `${p.left}px`; panel.style.top = `${p.top}px`;
    panel.style.right = "auto"; panel.style.bottom = "auto";
    bfClampToViewport(panel);
    return;
  }
  const dock = $("#floatDock");
  if (!dock) return;
  const d = dock.getBoundingClientRect();
  const w = panel.offsetWidth || 396, h = panel.offsetHeight || 580;
  let left = d.right - w, top = d.top - h - 12;
  if (top < 8) top = Math.min(window.innerHeight - h - 8, d.bottom + 12);
  panel.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, left))}px`;
  panel.style.top = `${Math.max(8, top)}px`;
  panel.style.right = "auto"; panel.style.bottom = "auto";
}
function openMsgCenter() {
  const panel = $("#msgCenterPanel");
  if (!panel) return;
  panel.classList.remove("hidden");
  mcPlacePanel(panel);
  const fab = $("#msgCenterFab");
  if (fab) { fab.classList.add("active"); fab.setAttribute("aria-expanded", "true"); }
  // 打开即把管家收起，避免两个浮层叠在一起
  if ($("#butlerFloat") && !$("#butlerFloat").classList.contains("hidden")) closeButlerFloat();
  mcRefreshBadge();
  // 外部角亮着但消息列表为空时，直接落到有待确认任务的监控页签
  const c = mcBadgeCounts();
  if (c.msg === 0 && c.monitor > 0) mcSwitchTab("monitor");
  else mcRender();
}
function closeMsgCenter() {
  const panel = $("#msgCenterPanel");
  if (!panel) return;
  panel.classList.add("hidden");
  const fab = $("#msgCenterFab");
  if (fab) { fab.classList.remove("active"); fab.setAttribute("aria-expanded", "false"); }
}
// 监控面板条目事件委托：主区域进会话，详情按钮单独看任务卡；用委托避免 button 嵌套 + 支持动态重绘
document.addEventListener("click", (e) => {
  if (!$("#msgCenterPanel")) return;
  const detailBtn = e.target.closest("[data-mc-detail]");
  if (detailBtn) { e.stopPropagation(); mcOpenTaskDetail(detailBtn.dataset.mcDetail); return; }
  const msgDetail = e.target.closest("[data-mc-msg-detail]");
  if (msgDetail) { e.stopPropagation(); mcOpenMessageDetail(msgDetail.dataset.mcMsgDetail); return; }
  const row = e.target.closest("[data-mc-task]");
  if (row) { e.stopPropagation(); mcOpenTask(row.dataset.mcTask); return; }
  const msg = e.target.closest("[data-mc-msg]");
  if (msg) { e.stopPropagation(); mcOpenMessage(msg.dataset.mcMsg); return; }
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const row = e.target.closest?.("[data-mc-task]");
  if (row) { e.preventDefault(); mcOpenTask(row.dataset.mcTask); return; }
  const msg = e.target.closest?.("[data-mc-msg]");
  if (msg) { e.preventDefault(); mcOpenMessage(msg.dataset.mcMsg); }
});
function mcSwitchTab(tab) {
  MC_STATE.tab = tab;
  $$(".mc-tab").forEach((b) => b.classList.toggle("active", b.dataset.mctab === tab));
  mcRender();
}
function mcSetNotify() {
  const fab = $("#msgCenterFab");
  if (!fab) return;
  fab.classList.remove("mc-fab-notify");
  void fab.offsetWidth;
  fab.classList.add("mc-fab-notify");
}

function mcRender() {
  if (MC_STATE.tab === "messages") mcRenderMessages();
  else mcRenderMonitor();
}
function mcRenderMessages() {
  const body = $("#mcBody");
  if (!body) return;
  const list = mcPrune(mcLoad());
  if (!list.length) {
    body.innerHTML = `<div class="mc-empty"><svg class="icon"><use href="#i-inbox"/></svg><p>暂无未读消息<br>任务完成、失败、待你确认时会在这里提醒</p></div>`;
    mcRefreshBadge();
    return;
  }
  body.innerHTML = list.map((m) => {
    const k = MC_KIND[m.kind] || MC_KIND.info;
    const isSql = !!(m.sqlId || m.sqlPhase);
    const canDetail = !!m.taskId || isSql;
    // SQL 消息带 sqlPhase：按当前三态规则动态渲染标题，避免历史文案把执行失败叫成非法拦截
    const mcTitle = m.sqlPhase ? sqlMonLabel(m.sqlPhase) : (m.title || k.label);
    return `<div class="mc-item ${m.read ? "" : "unread"}" role="button" tabindex="0" data-mc-msg="${mcEsc(m.id)}" title="点击进入会话">
      <span class="mc-item-dot" style="background:${k.color}"></span>
      <span class="mc-item-main">
        <span class="mc-item-title">${mcEsc(mcTitle)}</span>
        <span class="mc-item-body">${mcEsc(m.body || "")}</span>
        <span class="mc-item-meta">${mcEsc(k.label)}${m.taskTitle ? " · " + mcEsc(m.taskTitle) : ""}</span>
      </span>
      <span class="mc-item-side">
        ${canDetail ? `<button class="mc-row-detail" data-mc-msg-detail="${mcEsc(m.id)}" title="${isSql ? "查看 SQL 详情" : "查看任务详情"}">详情</button>` : ""}
        <span class="mc-item-time">${mcAgo(m.at)}</span>
      </span>
    </div>`;
  }).join("");
  mcRefreshBadge();
}
async function mcRenderMonitor() {
  const body = $("#mcBody");
  if (!body) return;
  body.innerHTML = `<div class="mc-empty"><svg class="icon"><use href="#i-activity"/></svg><p>加载任务中…</p></div>`;
  let tasks = [];
  try { tasks = await api("/api/org/tasks"); } catch (e) { tasks = []; }
  if (!Array.isArray(tasks)) tasks = [];
  const now = Date.now();
  // 自主任务（定时巡检/群聊回应/SOP）每隔几分钟就完成一次，完成态不进「最近完成」，否则持续刷屏。
  // 异常态（超时/失败/待确认）仍照常显示——那些才是真正要盯的。判定与后端 autoDone 保持一致。
  const isAutonomous = (t) => t.source === "group_chat" || t.source === "sop"
    || (t.source === "trigger" && (t.tags || []).includes("autonomous"));
  const isRecentDone = (t) => t.status === "done" && !isAutonomous(t)
    && (now - new Date(t.doneAt || t.updatedAt || 0).getTime()) < MC_DONE_TTL_MS;
  const needConfirm = tasks.filter((t) => ["review", "blocked"].includes(t.status));
  const running = tasks.filter((t) => t.status === "doing");
  const recentDone = tasks.filter(isRecentDone);
  MC_STATE.confirmTaskIds = new Set(needConfirm.map((t) => String(t.id)));
  mcRefreshBadge();
  const hint = $("#mcFootHint");
  if (hint) hint.textContent = `待确认 ${needConfirm.length} · 执行中 ${running.length} · 近6小时完成(人工) ${recentDone.length}`;

  let html = "";
  const section = (label, color, arr, rowFn) => {
    html += `<div class="mc-group-label"><span class="mc-dot" style="background:${color}"></span>${label}<span style="margin-left:auto">${arr.length}</span></div>`;
    html += arr.length ? arr.map(rowFn).join("") : `<div style="padding:6px 14px 14px;font-size:11px;color:var(--text-3)">无</div>`;
  };
  const taskRow = (t) => `<div class="mc-monitor-row" role="button" tabindex="0" data-mc-task="${mcEsc(t.id)}" title="点击进入会话">
    <span class="mc-monitor-name">${mcEsc(t.title)}</span>
    <span class="mc-monitor-actions">
      <span class="mc-monitor-info">${t.assignee ? mcEsc(empName(t.assignee)) + " · " : ""}${mcAgo(new Date(t.updatedAt || t.doneAt || Date.now()).getTime())}</span>
      <button class="mc-row-detail" data-mc-detail="${mcEsc(t.id)}" title="查看任务详情">详情</button>
    </span>
  </div>`;
  section("需要你确认", "var(--amber)", needConfirm, taskRow);
  section("执行中", "var(--state-running)", running, taskRow);
  section("最近完成（近 6 小时·人工任务）", "var(--green)", recentDone, taskRow);
  body.innerHTML = html || `<div class="mc-empty"><svg class="icon"><use href="#i-activity"/></svg><p>暂无任务</p></div>`;
}

/** 点消息：标记已读并移除，再按类型跳转 */
async function mcOpenMessage(id) {
  let list = mcLoad();
  const m = list.find((x) => x.id === id);
  if (!m) return;
  list = list.filter((x) => x.id !== id); // 已读即移除
  mcSave(list);
  mcRefreshBadge();
  if (!$("#msgCenterPanel")?.classList.contains("hidden")) mcRender();
  await mcNavigate(m);
}
/**
 * 统一跳转：优先直达会话。
 * - 群聊@我 → 群聊会话
 * - 群聊来源任务（source=group_chat/sop）→ 群聊会话
 * - 普通任务 → 有 sessionFile 就跳会话中心对应会话（jump），没有才回退任务详情
 */
async function mcGotoTask(taskId, opts = {}) {
  const d = await api(`/api/org/tasks/${encodeURIComponent(taskId)}`);
  const t = d.task || {};
  const title = t.title || opts.taskTitle || "";
  // 群聊来源的任务，跳到它所属的那条群聊更贴合（会话内容就在群里）
  if (t.groupId && (t.source === "group_chat" || t.source === "sop")) {
    await openGroupChat(t.groupId, "modal", t.chatId || MAIN_CHAT_ID);
    return;
  }
  const file = (d.runs || []).find((r) => r.sessionFile)?.sessionFile || t.sessionFile || "";
  if (file) await openTaskSession(file, `任务 · ${title}`, "jump");
  else await viewTask(taskId);
}
async function mcNavigate(m) {
  closeMsgCenter();
  try {
    if (m.kind === "mention" && m.groupId) {
      await openGroupChat(m.groupId, "modal", m.chatId || MAIN_CHAT_ID);
      return;
    }
    if (m.kind === "memory") { switchTab("memoryCenter"); return; }
    // SQL 消息没有关联任务，点整条也打开详情（而不是默默标记已读）
    if (m.sqlId || m.sqlPhase) { openSqlDetailFromMessage(m); return; }
    if (m.taskId) { await mcGotoTask(m.taskId, { taskTitle: m.taskTitle }); return; }
    if (m.file) { await openTaskSession(m.file, m.title || "会话", "jump"); }
  } catch (e) { toast(e.message, "err"); }
}
// 监控面板点条目：直达会话（与消息中心一致）
async function mcOpenTask(id) {
  closeMsgCenter();
  try { await mcGotoTask(id); } catch (e) { toast(e.message, "err"); }
}
// 条目上的「详情」小按钮：仅看任务卡，不跳会话
async function mcOpenTaskDetail(id) {
  closeMsgCenter();
  try { await viewTask(id); } catch (e) { toast(e.message, "err"); }
}
// 消息条目的「详情」：同样标记已读移除，但只打开任务卡不跳会话
async function mcOpenMessageDetail(id) {
  let list = mcLoad();
  const m = list.find((x) => x.id === id);
  if (!m) return;
  list = list.filter((x) => x.id !== id);
  mcSave(list);
  mcRefreshBadge();
  if (!$("#msgCenterPanel")?.classList.contains("hidden")) mcRender();
  closeMsgCenter();
  try {
    if (m.sqlId || m.sqlPhase) openSqlDetailFromMessage(m);
    else await viewTask(m.taskId);
  } catch (e) { toast(e.message, "err"); }
}
function mcMarkAllRead() {
  mcSave([]);
  mcRefreshBadge();
  mcRender();
  toast("已全部标记为已读", "ok");
}
function mcCleanExpired() {
  const before = mcLoad().length;
  const kept = mcPrune(mcLoad());
  mcSave(kept);
  mcRefreshBadge();
  mcRender();
  toast(`已清理 ${before - kept.length} 条过期消息`, "ok");
}

/** 从组织事件收集消息：由 connectOrgEvents 调用 */
/** 非群聊任务的 Pi 交互请求：进消息中心；应答/超时后自动移除，不留过期提醒 */
function mcCollectTaskUI(type, d) {
  const id = String(d?.id || "");
  if (!id) return;
  const key = `ui:${id}`;
  if (type === "task_ui_resolved") {
    mcSave(mcLoad().filter((m) => m.key !== key));
    mcRefreshBadge();
    if (!$("#msgCenterPanel")?.classList.contains("hidden")) mcRender();
    return;
  }
  const ask = String(d.title || d.message || d.method || "需要你回应").replace(/\s+/g, " ").slice(0, 90);
  const taskTitle = String(d.taskTitle || "").slice(0, 60);
  mcPush({
    key, kind: "confirm", title: "Pi 需要你回应",
    body: taskTitle ? `${taskTitle} · ${ask}` : ask,
    taskId: String(d.taskId || ""), file: String(d.sessionFile || ""), taskTitle,
  });
  mcSetNotify();
}
function mcCollectEvent(type, d) {
  const taskId = d.taskId || "";
  const note = d.note || "";
  const at = d.at || new Date().toISOString();
  // 会话定位随消息落 localStorage：浏览器通知点击后能直达对应会话
  const sessionFile = String(d.sessionFile || "");
  const groupId = String(d.groupId || "");
  const chatId = String(d.chatId || MAIN_CHAT_ID);
  const jump = groupId ? { groupId, chatId } : sessionFile ? { file: sessionFile } : null;
  const jumpFields = { target: jump, file: sessionFile, groupId, chatId };
  switch (type) {
    case "task_done":
      // 定时巡检/群聊回应这类例行任务每隔几分钟就完成一次，默认不进消息中心；
      // 仅当用户在「自主任务独立策略」里显式打开「例行完成」时才放一条
      if (d.autoDone === true) {
        if (d.auto && autoCfg.enabled !== false && autoCfg.events.done !== false)
          mcPush({ key: `done:${taskId}:${at}`, kind: "done", title: "自主任务完成", body: note, taskId, auto: true, action: "detail", ...jumpFields });
        break;
      }
      mcPush({ key: `done:${taskId}:${at}`, kind: "done", title: "任务执行完成", body: note, taskId, action: "detail", ...jumpFields });
      break;
    case "task_failed":
      mcPush({ key: `failed:${taskId}:${at}`, kind: "failed", title: "任务执行失败", body: note, taskId, auto: !!d.auto, action: "detail", ...jumpFields });
      break;
    case "task_status":
      // 只有 review（待验收）才是真正需要人确认；blocked 已语义化为受阻/异常，走失败类
      if (d.status === "review")
        mcPush({ key: `confirm:${taskId}:${d.status}`, kind: "confirm", title: "任务需要你确认", body: note, taskId, auto: !!d.auto, action: "detail", ...jumpFields });
      else if (d.status === "blocked")
        mcPush({ key: `failed:${taskId}:${d.status}`, kind: "failed", title: "任务受阻", body: note, taskId, auto: !!d.auto, action: "detail", ...jumpFields });
      break;
    case "approval":
      if (d.approval?.status === "pending")
        mcPush({ key: `approval:${d.approval.id}`, kind: "approval", title: "待你审批", body: d.approval.title || note, taskId, auto: !!d.auto, action: "detail", ...jumpFields });
      break;
    case "task_created":
      // 建任务太频繁，不进消息中心，监控面板可见
      break;
  }
}
/** 当前是否正开着这条群聊：正在看着的回复不再进消息中心 */
function mcViewingGroup(groupId, chatId) {
  if (document.hidden) return false;
  if (!gcState.groupId || String(gcState.groupId) !== String(groupId)) return false;
  if (String(gcState.chatId || MAIN_CHAT_ID) !== String(chatId || MAIN_CHAT_ID)) return false;
  if (gcState.host === "session") {
    return !!$("#view-sessions")?.classList.contains("active") && !$("#sessionGroupHost")?.classList.contains("hidden");
  }
  return !$("#groupChatModal")?.classList.contains("hidden");
}

/** 群聊里 @我：员工回应里 to=human 或正文含 @我/@你 */
function mcCollectGroupMessage(msg) {
  if (!msg || msg.from === "human") return;
  const body = String(msg.body || "");
  // 中文后面没有 \b 边界，用「后面不是英文字母/数字」判定，@我 才能识别
  const toMe = msg.to === "human" || /@(我|你|human)(?![a-zA-Z0-9])/.test(body);
  if (!toMe) return;
  const channel = String(msg.channel || "");
  const m = channel.match(/^group:([^#]+)(?:#(.+))?$/);
  if (!m) return;
  // 已经打开这条群聊并正在看：消息就在眼前，不必再点亮消息中心
  if (mcViewingGroup(m[1], m[2] || MAIN_CHAT_ID)) return;
  mcPush({
    key: `mention:${msg.id}`, kind: "mention",
    title: `${empName(msg.from) || msg.from} 在群里提到你`,
    body: body.replace(/@(我|你|human)(?![a-zA-Z0-9])/g, "").trim().slice(0, 120),
    groupId: m[1], chatId: m[2] || MAIN_CHAT_ID,
  });
  mcSetNotify();
}

async function openButlerFloat() {
  const box = bfBox();
  if (!box) return;
  // 隐藏态测不到尺寸，先显示再定位：手动拖过用存档，否则贴近 Dock
  box.classList.remove("hidden");
  bfPlacePanel(box);
  // 打开管家即收起消息中心，避免两个浮层叠在一起
  if ($("#msgCenterPanel") && !$("#msgCenterPanel").classList.contains("hidden")) closeMsgCenter();
  const fab = $("#butlerFab");
  if (fab) { fab.classList.add("active"); fab.setAttribute("aria-expanded", "true"); }
  if (!bfState.file || !bfState.es) {
    try {
      const b = await api("/api/butler/session");
      await bfConnect(b.file);
    } catch (e) { toast(e.message, "err"); }
  }
  setTimeout(() => $("#butlerInput")?.focus(), 120);
}
function closeButlerFloat() {
  const box = bfBox();
  if (!box) return;
  box.classList.add("hidden");
  const fab = $("#butlerFab");
  if (fab) { fab.classList.remove("active"); fab.setAttribute("aria-expanded", "false"); }
  bfDisconnect();
}
function toggleButlerFloat() {
  if (!bfBox()) return;
  bfBox().classList.contains("hidden") ? openButlerFloat() : closeButlerFloat();
}
async function butlerFloatSend() {
  const input = $("#butlerInput");
  if (!bfState.file) { toast("管家尚未就绪", "err"); return; }
  const message = input.value.trim();
  if (!message) return;
  input.value = "";
  try {
    await api("/api/chat/send", {
      method: "POST",
      body: JSON.stringify({ unlocked: true, file: bfState.file, message, ...(bfState.streaming ? { streamingBehavior: "steer" } : {}) }),
    });
    bfState.toolRecords = []; bfState.runTools = null; // 新一轮：清空工具记录
    bfSetRunning(true);
    bfShowThinking(); // 立刻给「正在思考」反馈，消除思考阶段空白感
  } catch (e) {
    toast(e.message, "err");
    input.value = message;
  }
}
function butlerFloatKeydown(e) {
  if (mentionKeydown(e)) return;
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); butlerFloatSend(); }
}
async function butlerFloatStop() {
  if (!bfState.file) return;
  try {
    await api("/api/chat/abort", { method: "POST", body: JSON.stringify({ file: bfState.file }) });
    toast("已请求停止", "ok");
  } catch (e) { toast(e.message, "err"); }
}
async function butlerFloatChangeModel() {
  const sel = $("#butlerModelSelect");
  const v = sel.value;
  if (!v || !bfState.file) return;
  const [provider, modelId] = v.split("|");
  try {
    const r = await api("/api/chat/model", {
      method: "POST",
      body: JSON.stringify({ unlocked: true, file: bfState.file, provider, modelId }),
    });
    bfSetModelDisplay(r.model || { provider, id: modelId });
    toast(`管家已切换到 ${provider}/${modelId}`, "ok");
  } catch (e) { toast(e.message, "err"); await bfFillModels(); }
}
async function butlerFloatNewChat() {
  if (!(await appConfirm({
    title: "开启管家新对话", subtitle: "清空当前记录，重新开始",
    message: "开启一个新对话吗？",
    detail: "当前聊天记录会先备份，再从空白会话开始。",
    tone: "info", icon: "refresh", okText: "开启新对话", safe: "旧记录会先备份",
  }))) return;
  try {
    await api("/api/butler/reset", { method: "POST", body: JSON.stringify({ unlocked: true }) });
    bfState.file = null;
    bfDisconnect();
    await openButlerFloat();
    toast("已开启新对话", "ok");
  } catch (e) { toast(e.message, "err"); }
}

// ===== 浮动拖拽：Pointer Events（鼠标+触屏），位置持久化 =====
const BF_WIN_POS_KEY = "pi-admin-butler-pos";
const BF_FAB_POS_KEY = "pi-admin-butler-fab-pos";   // 旧管家按钮位置：兼容迁移到合并 Dock
const FLOAT_DOCK_POS_KEY = "pi-admin-float-dock-pos";
const MC_WIN_POS_KEY = "pi-admin-mc-pos";
let floatDockDragged = false;
function dockMsgClick() { if (floatDockDragged) return; toggleMsgCenter(); }
function dockButlerClick() { if (floatDockDragged) return; toggleButlerFloat(); }

function bfLoadPos(key) {
  try {
    const p = JSON.parse(localStorage.getItem(key) || "null");
    return p && Number.isFinite(p.left) && Number.isFinite(p.top) ? p : null;
  } catch { return null; }
}
function bfSavePos(key, el) {
  try {
    const r = el.getBoundingClientRect();
    localStorage.setItem(key, JSON.stringify({ left: r.left, top: r.top }));
  } catch {}
}
function bfClampToViewport(el) {
  if (!el || el.style.left === "" || el.style.top === "") return;
  const r = el.getBoundingClientRect();
  const m = 8;
  el.style.left = `${Math.max(m, Math.min(window.innerWidth - r.width - m, r.left))}px`;
  el.style.top = `${Math.max(m, Math.min(window.innerHeight - r.height - m, r.top))}px`;
}
/** 管家面板定位：用户手动拖过就用存档，否则贴近 Dock（Dock 移动后随之更新） */
function bfPlacePanel(panel) {
  if (!panel) return;
  const p = bfLoadPos(BF_WIN_POS_KEY);
  if (p) {
    // 按存档精确复位：禁用飞入动画，否则 transform 会让视觉位置偏移十几像素
    panel.classList.add("bf-moved");
    panel.style.left = `${p.left}px`;
    panel.style.top = `${p.top}px`;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
    panel.style.height = "";
    bfClampToViewport(panel);
    return;
  }
  const dock = $("#floatDock");
  if (!dock) return;
  const d = dock.getBoundingClientRect();
  const m = 8, gap = 12;
  const w = panel.offsetWidth || 420;
  // 记住自然高度：空间不足时只压缩当前显示高度，下次仍能恢复
  const naturalH = Number(panel.dataset.bfNaturalHeight || 0) || panel.offsetHeight || Math.min(610, window.innerHeight - 120);
  panel.dataset.bfNaturalHeight = String(naturalH);
  // 优先放 Dock 上方；上方不够就放下方，还不够就选空间更大的一侧并压缩高度，避免遮住 Dock
  const above = d.top - gap - m, below = window.innerHeight - d.bottom - gap - m;
  const useAbove = above >= below;
  const h = Math.min(naturalH, Math.max(160, useAbove ? above : below));
  const left = Math.max(m, Math.min(window.innerWidth - w - m, d.right - w));
  const top = Math.max(m, Math.min(window.innerHeight - h - m, useAbove ? d.top - gap - h : d.bottom + gap));
  panel.style.left = `${left}px`;
  panel.style.top = `${top}px`;
  panel.style.height = `${h}px`;
  panel.style.right = "auto";
  panel.style.bottom = "auto";
}

/** 通用拖拽绑定：handle 是拖拽把手，target 是被移动元素 */
function bfAttachDrag(handle, target, key, opts = {}) {
  if (!handle || !target) return () => false;
  let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false, moved = false;
  const threshold = 4;
  handle.addEventListener("pointerdown", (e) => {
    // 排除把手/目标内部的可交互子元素（如窗口标题栏里的按钮）；
    // allowInteractive 用于合并 Dock：内部两个按钮本身也是点击入口，整块都要能拖。
    const interactive = e.target.closest("button, a, input, select, textarea");
    if (interactive && interactive !== handle && interactive !== target && !opts.allowInteractive) return;
    if (e.button !== undefined && e.button !== 0) return;
    const rect = target.getBoundingClientRect();
    target.style.left = `${rect.left}px`;
    target.style.top = `${rect.top}px`;
    target.style.right = "auto";
    target.style.bottom = "auto";
    sx = e.clientX; sy = e.clientY; ox = rect.left; oy = rect.top;
    dragging = true; moved = false;
    // 不在这里 preventDefault / setPointerCapture：否则 click 会被派发到把手而非内部按钮
  });
  // 用 window 级监听而不是 handle 级：拖动中移出把手也能跟上，且 click 仍落回原按钮
  const move = (e) => {
    if (!dragging) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (!moved && Math.abs(dx) + Math.abs(dy) > threshold) moved = true;
    if (!moved) return;
    e.preventDefault();
    document.body.classList.add("bf-dragging");
    target.classList.add("bf-dragging-target");
    const r = target.getBoundingClientRect();
    const m = 8;
    target.style.left = `${Math.max(m, Math.min(window.innerWidth - r.width - m, ox + dx))}px`;
    target.style.top = `${Math.max(m, Math.min(window.innerHeight - r.height - m, oy + dy))}px`;
  };
  const end = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove("bf-dragging");
    target.classList.remove("bf-dragging-target");
    if (moved) {
      // 拖过后固化：否则移除 .bf-dragging-target 时 bf-in 动画会重播，
      // 其 transform(scale/translateY) 会让 getBoundingClientRect 偏移，存下错误位置
      target.classList.add("bf-moved");
      bfSavePos(key, target);
      opts.onDragEnd?.();
    }
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  return () => moved;
}

function bfInitDrag() {
  const box = bfBox(), dock = $("#floatDock"), head = $("#butlerFloatHead");
  if (!box || !dock || !head) return;

  // 管家窗口：拖标题栏；双击标题栏复位到右下角
  bfAttachDrag(head, box, BF_WIN_POS_KEY);
  head.addEventListener("dblclick", (e) => {
    if (e.target.closest("button")) return;
    try { localStorage.removeItem(BF_WIN_POS_KEY); } catch {}
    box.classList.remove("bf-moved");
    box.style.left = ""; box.style.top = ""; box.style.right = ""; box.style.bottom = "";
    toast("管家窗口已复位到右下角", "ok");
  });

  // 消息中心窗口：同样支持拖标题栏，双击复位
  const mcPanel = $("#msgCenterPanel"), mcHead = $("#msgCenterHead");
  if (mcPanel && mcHead) {
    bfAttachDrag(mcHead, mcPanel, MC_WIN_POS_KEY);
    mcHead.addEventListener("dblclick", (e) => {
      if (e.target.closest("button")) return;
      try { localStorage.removeItem(MC_WIN_POS_KEY); } catch {}
      mcPanel.classList.remove("bf-moved");
      mcPanel.style.left = ""; mcPanel.style.top = ""; mcPanel.style.right = ""; mcPanel.style.bottom = "";
      toast("消息中心已复位", "ok");
    });
  }

  // 合并 Dock（消息中心 + 管家两个图标）：整块可拖，拖后抑制 click 防止误开面板
  bfAttachDrag(dock, dock, FLOAT_DOCK_POS_KEY, {
    allowInteractive: true,
    onDragEnd: () => {
      floatDockDragged = true; setTimeout(() => { floatDockDragged = false; }, 100);
      // 面板开着且用户没手动拖过它时，跟着 Dock 一起挪
      if (mcPanel && !mcPanel.classList.contains("hidden") && !bfLoadPos(MC_WIN_POS_KEY)) mcPlacePanel(mcPanel);
      if (box && !box.classList.contains("hidden") && !bfLoadPos(BF_WIN_POS_KEY)) bfPlacePanel(box);
    },
  });

  // 恢复 Dock 位置：新 key 优先，兼容旧版管家按钮位置
  const dockPos = bfLoadPos(FLOAT_DOCK_POS_KEY) || bfLoadPos(BF_FAB_POS_KEY);
  if (dockPos) {
    dock.style.left = `${dockPos.left}px`;
    dock.style.top = `${dockPos.top}px`;
    dock.style.right = "auto";
    dock.style.bottom = "auto";
    bfClampToViewport(dock);
  }
  // 视口变化：未手动拖过的管家窗口跟随 Dock 重新贴近，其余只拉回可视区
  window.addEventListener("resize", () => {
    bfClampToViewport(dock);
    if (box && !box.classList.contains("hidden")) {
      if (bfLoadPos(BF_WIN_POS_KEY)) bfClampToViewport(box);
      else bfPlacePanel(box);
    }
    if (mcPanel && !mcPanel.classList.contains("hidden")) bfClampToViewport(mcPanel);
  });
}

/** 兼容旧入口：侧边栏导航与命令面板仍调用 openButler */
async function openButler() { return openButlerFloat(); }

bfInitDrag();

function openImportModal() {
  $("#importModal").classList.remove("hidden");
}
function closeImportModal() {
  $("#importModal").classList.add("hidden");
}

async function scanImport() {
  const dir = $("#importDir").value.trim();
  if (!dir) { toast("请输入导出目录的绝对路径", "err"); return; }
  try {
    importItems = await api(`/api/import/scan?dir=${encodeURIComponent(dir)}`);
    renderImportPreview();
    toast(`识别到 ${importItems.length} 项`, "ok");
  } catch (e) { toast(e.message, "err"); }
}

function renderImportPreview() {
  const box = $("#importPreview");
  if (!importItems.length) {
    box.innerHTML = `<div class="import-placeholder">没有识别到技能或工作流。可把导出目录里的具体格式发给管家看。</div>`;
    return;
  }
  const kindLabel = { skill: "技能", workflow: "工作流", prompt: "提示词" };
  box.innerHTML = importItems.map((it, i) => `
    <div class="import-item ${it.exists ? "conflict" : ""}">
      <div class="import-item-main">
        <label><input type="checkbox" class="import-check" data-i="${i}" ${it.exists ? "" : "checked"}>
        <span class="import-kind">${esc(kindLabel[it.kind] || it.kind)}</span>
        <b>${esc(it.title)}</b></label>
        ${it.exists ? `<span class="import-conflict">已存在</span>` : ""}
      </div>
      <div class="import-source">${esc(it.name)}</div>
      <div class="import-target">→ ${esc(it.target)}</div>
    </div>`).join("");
}

async function applyImportItems() {
  if (!unlocked) { toast("请先点左下角「解锁编辑」", "err"); return; }
  const picked = $$(".import-check:checked").map((el) => importItems[Number(el.dataset.i)]);
  if (!picked.length) { toast("请先勾选要导入的条目", "err"); return; }
  try {
    const r = await api("/api/import/apply", {
      method: "POST",
      body: JSON.stringify({ unlocked: true, items: picked, overwrite: $("#importOverwrite").checked }),
    });
    closeImportModal();
    toast(`已导入 ${r.imported} 项${r.skipped ? `，跳过 ${r.skipped} 项` : ""} · 到左侧「技能库 / 资源管理」查看，Pi 内 /reload 生效`, "ok");
    refreshAll();
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 服务级休眠：释放 Pi 子进程与调度器，保留 HTTP 壳 ----------
let hibernating = false;

/** 根据后端状态同步休眠 UI（顶栏按钮图标/标题、侧栏文案、横幅、状态灯） */
function applyHibernateUI(on) {
  hibernating = on;
  const btn = $("#hibernateBtn"), banner = $("#hibernateBanner"), nav = $("#hibernateNav");
  const label = nav?.querySelector(".hibernate-label");
  if (btn) {
    btn.querySelector("use").setAttribute("href", on ? "#i-play" : "#i-pause");
    btn.title = on ? "结束休眠：恢复定时任务与 Pi 子进程" : "休眠：释放 Pi 子进程与定时任务，节省系统资源";
    btn.classList.toggle("is-hibernating", on);
  }
  if (banner) banner.classList.toggle("hidden", !on);
  if (label) label.textContent = on ? "结束休眠" : "休眠服务";
  if (nav) nav.querySelector("use")?.setAttribute("href", on ? "#i-play" : "#i-pause");
  const dot = document.querySelector(".status-pill .dot");
  const statusText = $("#statusText");
  if (dot) { dot.classList.toggle("ok", !on); dot.classList.toggle("warn", on); }
  if (statusText) statusText.textContent = on ? "已休眠" : "已连接";
}

async function syncHibernateState() {
  try {
    const h = await api("/api/health");
    applyHibernateUI(!!h.hibernating);
  } catch {}
}

/** 后端发起休眠/唤醒（如合盖自动休眠）时由 SSE 驱动前端状态。
 *  与手动 toggleHibernate 的差别：这里要主动关掉 chat SSE，避免子进程被关后弹「连接断开/出错了」。 */
function applyRemoteHibernate(on, reason) {
  applyHibernateUI(on);
  if (on) {
    if (chatES) { try { chatES.close(); } catch {} chatES = null; }
    chatSetStatus("warn", "休眠中");
    const badge = $("#chatModelBadge");
    if (badge) { badge.textContent = "休眠中"; badge.classList.remove("hidden"); }
    toast(reason === "合盖自动" ? "检测到合盖，Pi 已休眠，资源已释放" : "Pi 已进入休眠", "info");
  } else {
    // 唤醒后补建当前打开的会话连接（休眠期间只看历史、未建 SSE）
    if (chatFile) {
      try {
        const cur = sessionsCache.find((s) => s.file === chatFile);
        viewSession(chatFile, cur ? (cur.name || cur.title) : chatSessionName);
      } catch {}
    }
  }
}

async function toggleHibernate() {
  if (hibernating) {
    // 唤醒：直接执行
    try {
      const r = await api("/api/wake", { method: "POST", body: JSON.stringify({}) });
      applyHibernateUI(false);
      toast(r.note || "已唤醒", "ok");
      // 唤醒后若正打开着某条会话，补建其实时连接（休眠期间只看历史、未建 SSE）
      if (chatFile) {
        try {
          const cur = sessionsCache.find((s) => s.file === chatFile);
          viewSession(chatFile, cur ? (cur.name || cur.title) : chatSessionName);
        } catch {}
      }
    } catch (e) { toast(e.message, "err"); }
    return;
  }
  // 休眠：确认后执行
  const ok = await appConfirm({
    tone: "info", icon: "pause",
    title: "进入休眠",
    subtitle: "释放系统资源",
    message: "将关闭所有 Pi 子进程并暂停定时任务，大幅降低 CPU / 内存占用。页面保持可用，随时可点「结束休眠」恢复。",
    detail: "注意：正在执行的任务会被中断。",
    safe: false,
    okText: "进入休眠",
  });
  if (!ok) return;
  try {
    const r = await api("/api/hibernate", { method: "POST", body: JSON.stringify({}) });
    // 先主动关掉当前 SSE，避免后端关闭子进程后收到 error/process_exit 弹「出错了」
    if (chatES) { try { chatES.close(); } catch {} chatES = null; }
    applyHibernateUI(true);
    chatSetStatus("warn", "休眠中");
    toast(r.note || "已休眠，资源已释放", "ok");
  } catch (e) { toast(e.message, "err"); }
}

// ---------- 一键重启 ----------
let restartPolling = null;

/** 重启前统计运行中任务：对话任务 / 自动任务。数据取 /api/org/full 的 running + tasks，
 *  分类口径与后端 executeTask 一致——触发器扫描那次(triggerId/source=trigger)算自动任务，
 *  它派出的工单/群聊回应/SOP 等一律算对话任务。 */
async function loadRunningSummary() {
  const badge = $("#rrBadge"), chatNum = $("#rrChatNum"), autoNum = $("#rrAutoNum"), detail = $("#rrDetail");
  if (!badge) return;
  const isAuto = (t) => !!(t?.triggerId || t?.source === "trigger");
  try {
    const full = await api("/api/org/full");
    const runningIds = new Set(full.running || []);
    const running = (full.tasks || []).filter((t) => runningIds.has(t.id));
    const auto = running.filter(isAuto), chat = running.filter((t) => !isAuto(t));
    chatNum.textContent = String(chat.length);
    autoNum.textContent = String(auto.length);
    const total = running.length;
    if (total === 0) {
      badge.textContent = "空闲 · 可安全重启";
      badge.className = "rr-badge ok";
      detail.classList.add("hidden");
      detail.innerHTML = "";
    } else {
      badge.textContent = `${total} 个任务执行中`;
      badge.className = "rr-badge warn";
      detail.innerHTML = running.map((t) => {
        const a = isAuto(t);
        const who = t.assignee ? (full.employees || []).find((e) => e.id === t.assignee)?.name || "" : "";
        return `<div class="rr-item"><span class="rr-kind ${a ? "auto" : "chat"}">${a ? "自动" : "对话"}</span><span class="rr-item-title" title="${esc(t.title || t.id)}">${esc(t.title || t.id)}</span>${who ? `<span class="rr-item-who">${esc(who)}</span>` : ""}</div>`;
      }).join("");
      detail.classList.remove("hidden");
    }
  } catch {
    badge.textContent = "检测失败";
    badge.className = "rr-badge err";
    chatNum.textContent = "—";
    autoNum.textContent = "—";
    detail.classList.add("hidden");
  }
}

async function openRestartModal() {
  // 重置上一次的状态，避免弹窗刚打开时显示旧数字
  const badge = $("#rrBadge");
  if (badge) { badge.textContent = "正在检测…"; badge.className = "rr-badge"; }
  try {
    const h = await api("/api/health");
    $("#restartPid").textContent = `PID ${h.pid}`;
    $("#restartStarted").textContent = new Date(h.startedAt).toLocaleString("zh-CN", { hour12: false });
  } catch {
    $("#restartPid").textContent = "—";
    $("#restartStarted").textContent = "—";
  }
  $("#restartModal").classList.remove("hidden");
  loadRunningSummary(); // 异步填充，不阻塞弹窗打开
}

function closeRestartModal() {
  $("#restartModal").classList.add("hidden");
}

function showRestartFailure(msg) {
  $("#restartStage").textContent = msg;
  $("#restartAttempt").textContent = "需要人工处理";
  const bar = $("#restartBar");
  bar.style.width = "100%";
  bar.style.background = "var(--red)";
  $("#restartRetry").classList.remove("hidden");
}

async function submitRestart() {
  closeRestartModal();
  if (restartPolling) return;

  const overlay = $("#restartOverlay");
  const stage = $("#restartStage");
  const bar = $("#restartBar");
  $("#restartRetry").classList.add("hidden");
  bar.style.background = "";
  bar.style.width = "8%";
  overlay.classList.remove("hidden");

  // 记录当前进程身份：必须等到 startedAt 变化，才算真正的新进程接管
  let oldStartedAt = null;
  try { oldStartedAt = (await api("/api/health")).startedAt; } catch {}

  stage.textContent = "正在通知服务重启…";
  try {
    await api("/api/restart", { method: "POST", body: JSON.stringify({}) });
    stage.textContent = "旧进程正在退出…";
    bar.style.width = "22%";
  } catch (e) {
    // 极端情况下服务可能先退出；还有旧身份就继续轮询
    if (!oldStartedAt) return showRestartFailure(e.message);
  }

  const started = Date.now();
  let attempts = 0;
  const tick = async () => {
    attempts++;
    const sec = Math.floor((Date.now() - started) / 1000);
    $("#restartElapsed").textContent = `${sec}s`;
    $("#restartAttempt").textContent = `第 ${attempts} 次探测`;
    bar.style.width = `${Math.min(22 + attempts * 2.4, 92)}%`;
    try {
      const h = await api("/api/health");
      if (!oldStartedAt || h.startedAt !== oldStartedAt) {
        bar.style.width = "100%";
        stage.textContent = `新服务已就绪（PID ${h.pid}）`;
        clearInterval(restartPolling);
        restartPolling = null;
        setTimeout(async () => {
          overlay.classList.add("hidden");
          toast("管理服务已重启", "ok");
          try {
            await refreshAll();
            // 重启会杀掉旧 Pi 子进程并重建 chatSessions。若正开着某条会话，
            // 必须重连（否则停留在「连接断开」+ 旧的 shim 锁错误面板）。
            if (chatFile) {
              const file = chatFile, name = chatSessionName;
              chatFile = null; chatES = null; // 强制 viewSession 走完整重连，而不是复用旧连接
              await viewSession(file, name);
            }
          } catch {}
        }, 600);
        return;
      }
      stage.textContent = "等待新进程接管端口…";
    } catch {
      stage.textContent = "等待服务重新上线…";
    }
    if (sec > 60) {
      clearInterval(restartPolling);
      restartPolling = null;
      showRestartFailure("等待超时，服务可能未能自动拉起。请手动运行「启动管理端.command」。");
    }
  };
  restartPolling = setInterval(tick, 800);
  setTimeout(tick, 400);
}

// ---------- 启动 ----------
// 支持 URL hash 直接进入某个 tab，例如 /#resources，方便分享与截图
async function bootFromHash() {
  let hash = location.hash.replace(/^#/, "");
  if (hash === "command") { openCommandPalette(); return; }
  if (hash.startsWith("addemployee")) {
    switchTab("employees");
    setTimeout(() => openEmployeeModal(), 150);
    return;
  }
  if (hash.startsWith("addmodel")) {
    const btn = $(`.nav-item[data-tab="models"]`);
    if (btn) btn.click();
    // #addmodel:deepseek 可直接打开某 Provider 的配置弹窗
    const providerId = hash.includes(":") ? hash.slice(hash.indexOf(":") + 1) : "";
    await openAddModel(providerId);
    return;
  }
  if (hash && TAB_TITLES[hash]) {
    const btn = $(`.nav-item[data-tab="${hash}"]`);
    if (btn) btn.click();
  }
}
initTheme();
// 会话「...」菜单：点外部或按 Esc 关闭
document.addEventListener("click", (e) => {
  if ($("#sessActionMenu") && !e.target.closest("#sessActionMenu, .sess-conv-more")) closeSessionMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  closeSessionMenu();
  if ($("#restartModal") && !$("#restartModal").classList.contains("hidden")) closeRestartModal();
});
// 搜索框绑定
$("#sessionSearch")?.addEventListener("input", renderSessions);

// 输入框拖入图片
$("#chatInputShell")?.addEventListener("dragover", (e) => { if ([...(e.dataTransfer?.types || [])].includes("Files")) e.preventDefault(); });
$("#chatInputShell")?.addEventListener("drop", (e) => {
  const files = [...(e.dataTransfer?.files || [])].filter((f) => /^image\//.test(f.type));
  if (!files.length) return;
  e.preventDefault();
  chatAddFiles(files);
});
// 用量弹层：点外部或 Esc 关闭
document.addEventListener("click", (e) => {
  if (!$("#sessionUsagePopover")) return;
  if (e.target.closest("#sessionUsagePopover") || e.target.closest("#sessionUsageToggle")) return;
  closeSessionUsage();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSessionUsage(); });
// 任务状态色点：捕获阶段拦截，避免点击色点同时触发卡片的打开会话
document.addEventListener("click", (e) => {
  const dot = e.target.closest(".sess-state-dot");
  if (!dot) return;
  e.stopPropagation();
  e.preventDefault();
  try {
    const [st, state, tid, chatOnly] = JSON.parse(`[${dot.dataset.stateArgs || ""}]`);
    showTaskStatePopover(e, dot, st, state, tid, !!chatOnly);
  } catch {}
}, true);
// 任务状态气泡：点外部或 Esc 关闭
document.addEventListener("click", (e) => {
  if (!$("#taskStatePopover")) return;
  if (e.target.closest("#taskStatePopover") || e.target.closest(".sess-state-dot")) return;
  closeTaskStatePopover();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeTaskStatePopover(); closePalettePop(); } });

// 「会话归属」栏宽度可拖拽，偏好写入 localStorage（双击手柄恢复默认）
const SESS_EMP_W_KEY = "pi-admin-sess-emp-width";
function applySessEmpWidth(px) {
  const shell = $("#view-sessions .sess-shell");
  if (!shell) return;
  const w = Math.max(150, Math.min(420, Math.round(px)));
  shell.style.setProperty("--sess-emps-w", `${w}px`);
  try { localStorage.setItem(SESS_EMP_W_KEY, String(w)); } catch {}
}
(function initSessEmpResizer() {
  const handle = $("#sessEmpResizer");
  const shell = $("#view-sessions .sess-shell");
  const pane = $("#view-sessions .sess-emps");
  if (!handle || !shell || !pane) return;
  try {
    const saved = Number(localStorage.getItem(SESS_EMP_W_KEY));
    if (saved >= 150 && saved <= 420) shell.style.setProperty("--sess-emps-w", `${saved}px`);
  } catch {}
  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = pane.getBoundingClientRect().width;
    handle.classList.add("dragging");
    document.body.classList.add("sess-resizing");
    try { handle.setPointerCapture(e.pointerId); } catch {}
    const move = (ev) => applySessEmpWidth(startW + ev.clientX - startX);
    const up = () => {
      handle.classList.remove("dragging");
      document.body.classList.remove("sess-resizing");
      window.removeEventListener("pointermove", move);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
  });
  handle.addEventListener("dblclick", () => {
    shell.style.setProperty("--sess-emps-w", "210px");
    try { localStorage.removeItem(SESS_EMP_W_KEY); } catch {}
  });
})();

// 左侧栏宽度可拖拽，偏好写入 localStorage（双击手柄恢复默认 246px）
const SIDEBAR_W_KEY = "pi-admin-sidebar-width";
const SIDEBAR_W_DEFAULT = 246;
function applySidebarWidth(px) {
  const w = Math.max(200, Math.min(420, Math.round(px)));
  document.documentElement.style.setProperty("--sidebar-w", `${w}px`);
  try { localStorage.setItem(SIDEBAR_W_KEY, String(w)); } catch {}
}
(function initSidebarResizer() {
  const handle = $("#sidebarResizer");
  const bar = $(".sidebar");
  if (!handle || !bar) return;
  try {
    const saved = Number(localStorage.getItem(SIDEBAR_W_KEY));
    if (saved >= 200 && saved <= 420) document.documentElement.style.setProperty("--sidebar-w", `${saved}px`);
  } catch {}
  handle.addEventListener("pointerdown", (e) => {
    if (window.innerWidth <= 900) return; // 窄屏图标模式固定 64px，不参与拖拽
    e.preventDefault();
    const startX = e.clientX;
    const startW = bar.getBoundingClientRect().width;
    handle.classList.add("dragging");
    document.body.classList.add("sidebar-resizing");
    try { handle.setPointerCapture(e.pointerId); } catch {}
    const move = (ev) => applySidebarWidth(startW + ev.clientX - startX);
    const up = () => {
      handle.classList.remove("dragging");
      document.body.classList.remove("sidebar-resizing");
      window.removeEventListener("pointermove", move);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
  });
  handle.addEventListener("dblclick", () => {
    document.documentElement.style.setProperty("--sidebar-w", `${SIDEBAR_W_DEFAULT}px`);
    try { localStorage.removeItem(SIDEBAR_W_KEY); } catch {}
  });
})();

$("#employeeSearch")?.addEventListener("input", renderEmployees);
// Provider → 模型联动（P1 漏绑，选了 Provider 后模型下拉不会更新）
$("#em-provider")?.addEventListener("change", onOrgProviderChange);
$("#em-modelSelect")?.addEventListener("change", onOrgModelSelect);
// 选岗位模板时带出默认权限与提示词（新建时生效）
$("#em-role")?.addEventListener("change", () => {
  if (editingEmployeeId) return;
  const role = orgData?.roles?.find((r) => r.id === $("#em-role").value);
  if (!role) return;
  $("#em-department").value = role.department || "";
  $("#em-filesystem").value = role.permissions?.filesystem || "read-only";
  $("#em-commands").value = role.permissions?.commands || "deny";
  $("#em-network").value = role.permissions?.network || "deny";
  if (!$("#em-prompt").value.trim() || $("#em-prompt").value.startsWith("你是")) {
    $("#em-prompt").value = role.systemPrompt || "";
  }
  if ((role.skills || []).length && !$("#em-skills").value.trim()) $("#em-skills").value = role.skills.join(", ");
});
// 点弹窗外部关闭（命令面板的背景已单独处理）
// 等概览加载完（同步 unlocked 状态）再处理 hash，避免弹窗被只读拦截
loadOverview()
  .then(() => {
    bootFromHash();
    let focusOn = false;
    try { focusOn = localStorage.getItem("pi-admin-focus-mode") === "1"; } catch {}
    if (focusOn) toggleFocusMode(true);
    renderCommands();
    connectOrgEvents();
    syncHibernateState(); // 恢复休眠状态 UI（刷新页面后仍正确显示）
    loadUIExtensions(); // 技能包 UI 扩展点，供会话消息按钮使用
    try { mcRefreshBadge(); } catch {}
    try { mcRefreshMonitorBadge(); } catch {}
    try { bootstrapMemoryPending(); } catch {}
  })
  .catch((e) => toast(`连接失败：${e.message}`, "err"));
