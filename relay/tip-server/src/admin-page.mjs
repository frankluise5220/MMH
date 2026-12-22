const PAGE = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>MMH 赞赏对账</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; padding: 24px; font: 14px/1.6 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; color: #0f172a; background: #f8fafc; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 24px 0 8px; }
  .muted { color: #64748b; font-size: 12px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #eef2f7; vertical-align: top; }
  th { color: #475569; font-weight: 600; background: #f8fafc; }
  .amount { font-weight: 700; font-variant-numeric: tabular-nums; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; }
  .s-pending { background: #fef3c7; color: #92400e; }
  .s-claimed { background: #dbeafe; color: #1e40af; }
  .s-confirmed { background: #dcfce7; color: #166534; }
  .s-expired, .s-rejected { background: #f1f5f9; color: #475569; }
  button { font: inherit; padding: 3px 10px; border-radius: 6px; border: 1px solid #cbd5e1; background: #fff; cursor: pointer; }
  button.primary { background: #16a34a; border-color: #16a34a; color: #fff; }
  button.danger { color: #b91c1c; border-color: #fecaca; }
  #msg { min-height: 20px; font-size: 13px; color: #334155; }
  input[type="file"] { font: inherit; }
  textarea { width: 100%; margin: 8px 0; padding: 8px; font: 12px/1.5 ui-monospace, Menlo, Consolas, monospace; border: 1px solid #e2e8f0; border-radius: 8px; resize: vertical; box-sizing: border-box; }
</style>
</head>
<body>
<h1>MMH 赞赏对账</h1>
<p class="muted">金额唯一，导入支付宝交易明细后自动匹配；爱发电订单由 webhook 自动确认，漏推时点「同步爱发电订单」回查。金额相同且有多个候选时进入「待人工」。</p>

<div class="card">
  <div class="row">
    <strong>导入支付宝明细</strong>
    <input type="file" id="file" accept=".csv,.txt,.json,text/csv,application/json" />
    <button id="reconcile">重新对账</button>
    <button id="afdianSync">同步爱发电订单</button>
  </div>
  <p class="muted">App：我的 → 账单 → 右上角「…」→ 开具交易流水证明 → 用途选「用于个人对账」→ 邮箱收到加密压缩包，用「申请记录」里的解压密码解开后上传里面的 CSV（GBK 也能识别）。网页版「交易记录」也可直接导出 CSV。</p>
  <textarea id="paste" rows="4" placeholder="或者把 CSV 内容直接粘贴到这里（适合手机上不方便传文件）"></textarea>
  <div class="row"><button id="importPaste">导入粘贴内容</button></div>
  <div id="msg"></div>
</div>

<h2>待确认 / 已确认</h2>
<div class="card"><table id="intents"><thead><tr>
  <th>应付金额</th><th>渠道</th><th>档位</th><th>状态</th><th>邮箱</th><th>MMH用户</th><th>创建时间</th><th>来源</th><th>操作</th>
</tr></thead><tbody></tbody></table></div>

<h2>待人工核对的流水</h2>
<div class="card"><table id="entries"><thead><tr>
  <th>金额</th><th>付款时间</th><th>对方</th><th>备注</th><th>候选意图</th><th>操作</th>
</tr></thead><tbody></tbody></table></div>

<script>
const TOKEN = new URLSearchParams(location.search).get("token") || "";
const msg = document.getElementById("msg");
function setMsg(text) { msg.textContent = text; }
function fmt(cents) { return "¥" + (cents / 100).toFixed(2); }
function time(ms) { return ms ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : ""; }
async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { "x-admin-token": TOKEN, ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || ("HTTP " + res.status));
  return data.data;
}
function el(tag, text, attrs = {}) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}
async function load() {
  const [intents, entries] = await Promise.all([
    api("/api/admin/intents?limit=200"),
    api("/api/admin/entries?status=ambiguous"),
  ]);
  const intentBody = document.querySelector("#intents tbody");
  intentBody.replaceChildren();
  for (const row of intents) {
    const tr = el("tr");
    tr.append(
      el("td", fmt(row.payableCents), { class: "amount" }),
      el("td", row.channel || "alipay"),
      el("td", row.tier),
      el("td", ""),
      el("td", row.email || "—"),
      el("td", row.mmhUserId || "—"),
      el("td", time(row.createdAt)),
      el("td", row.afdianOrderId ? "afdian " + String(row.afdianOrderId).slice(-6) : row.source || "—"),
      el("td", ""),
    );
    const statusCell = tr.children[3];
    statusCell.append(el("span", row.status, { class: "pill s-" + row.status }));
    const actions = tr.children[8];
    if (row.status === "pending" || row.status === "claimed" || row.status === "expired") {
      const confirm = el("button", "确认到账", { class: "primary" });
      confirm.onclick = async () => {
        const entryId = prompt("可选：填要绑定的流水 ID（留空表示只标记已确认）", "") || undefined;
        try { await api("/api/admin/intents/" + row.id + "/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entryId }) }); setMsg("已确认 " + fmt(row.payableCents)); load(); }
        catch (error) { setMsg("失败：" + error.message); }
      };
      const reject = el("button", "驳回", { class: "danger" });
      reject.onclick = async () => {
        try { await api("/api/admin/intents/" + row.id + "/reject", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); setMsg("已驳回"); load(); }
        catch (error) { setMsg("失败：" + error.message); }
      };
      actions.append(confirm, document.createTextNode(" "), reject);
    }
    intentBody.append(tr);
  }

  const entryBody = document.querySelector("#entries tbody");
  entryBody.replaceChildren();
  for (const entry of entries) {
    const tr = el("tr");
    tr.append(
      el("td", fmt(entry.amount_cents), { class: "amount" }),
      el("td", time(entry.paid_at)),
      el("td", entry.counterparty || "—"),
      el("td", entry.memo || "—"),
      el("td", entry.candidates || "—"),
      el("td", ""),
    );
    const actions = tr.children[5];
    const bind = el("button", "关联到意图…");
    bind.onclick = async () => {
      const intentId = prompt("输入意图 ID（前 8 位可在上方列表的金额旁核对）", "");
      if (!intentId) return;
      try { await api("/api/admin/intents/" + intentId + "/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entryId: entry.id }) }); setMsg("已关联"); load(); }
      catch (error) { setMsg("失败：" + error.message); }
    };
    actions.append(bind);
    entryBody.append(tr);
  }
}
async function importCsv(body) {
  setMsg("导入中…");
  try {
    const res = await fetch("/api/admin/ledger/import", {
      method: "POST",
      headers: { "x-admin-token": TOKEN, "content-type": "application/octet-stream" },
      body,
    });
    const data = await res.json();
    if (!res.ok || data.ok === false) throw new Error(data.error || ("HTTP " + res.status));
    const r = data.data;
    setMsg("导入 " + r.inserted + " 条，重复 " + r.duplicated + " 条；自动确认 " + r.reconcile.matched + " 笔，待人工 " + r.reconcile.ambiguous + " 笔。");
    load();
  } catch (error) {
    setMsg("导入失败：" + error.message);
  }
}
document.getElementById("file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  // Send raw bytes: Alipay's personal export is GBK, and File.text() would
  // decode it as UTF-8 before the server can detect the encoding.
  await importCsv(await file.arrayBuffer());
});
document.getElementById("importPaste").onclick = async () => {
  const text = document.getElementById("paste").value.trim();
  if (!text) { setMsg("请先粘贴 CSV 内容"); return; }
  await importCsv(new TextEncoder().encode(text));
};
document.getElementById("reconcile").onclick = async () => {
  try { const r = await api("/api/admin/reconcile", { method: "POST" }); setMsg("对账完成：确认 " + r.matched + " 笔，待人工 " + r.ambiguous + " 笔。"); load(); }
  catch (error) { setMsg("失败：" + error.message); }
};
document.getElementById("afdianSync").onclick = async () => {
  setMsg("同步爱发电订单中…");
  try {
    const r = await api("/api/admin/afdian/sync", { method: "POST" });
    setMsg("同步 " + r.scanned + " 单：新确认 " + r.matched + "，重复 " + r.duplicate + "，待人工 " + r.ambiguous + "，未匹配 " + r.unmatched + "，未支付跳过 " + r.skipped + "。");
    load();
  } catch (error) { setMsg("同步失败：" + error.message); }
};
load().catch((error) => setMsg("加载失败：" + error.message));
</script>
</body>
</html>`;

export function renderAdminPage() {
  return PAGE;
}