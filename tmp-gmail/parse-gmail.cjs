/**
 * 解析 harvest-years.jsonl（tag\temail\tcells）→ tmp-gmail-bills.json
 */
const fs = require("fs");

const raw = fs.readFileSync("e:/fs/wiseme/tmp-gmail/harvest-years.jsonl", "utf8").split(/\r?\n/).filter(Boolean);

const DOMAINS = [
  [/hxb\.com\.cn|hxbmail|hxbc/i, "华夏银行"],
  [/cmbchina|cmbimg/i, "招商银行"],
  [/bankcomm|bocom/i, "交通银行"],
  [/spdb|spdbccc/i, "浦发银行"],
  [/ccb\.com|ccbchina/i, "建设银行"],
  [/abchina|abc\.com/i, "农业银行"],
  [/citic|ecitic/i, "中信银行"],
  [/pingan/i, "平安银行"],
  [/cebbank|ceb\./i, "光大银行"],
  [/psbc/i, "邮储银行"],
  [/icbc/i, "工商银行"],
  [/bankofchina|boc\.cn|bocnet/i, "中国银行"],
  [/cmbc/i, "民生银行"],
  [/cgbchina|cgb\./i, "广发银行"],
  [/cib\.com|cibmall/i, "兴业银行"],
  [/czbank/i, "浙商银行"],
  [/nbcb/i, "宁波银行"],
  [/jsbchina/i, "江苏银行"],
  [/hsbc/i, "汇丰银行"],
  [/jsrcb/i, "江苏农商银行"],
  [/jsfund|jsamec|嘉实/i, "嘉实基金"],
  [/sinopec|shinhwa/i, "中石化加油卡"],
  [/airchina|phoenixmiles|金鹏/i, "国航金鹏"],
];

const BILL = /账单|对账单|對帳單|结单|结账单|statement/i;
const NOT_BILL = /广告|促销|优惠|活动|问卷|邀请|中奖|提额|注销|开卡|积分商城|订单|物流|行程|退款|取消|公告|变更|升级|提醒/i;

function bankOf(sender, text) {
  for (const [re, name] of DOMAINS) if (re.test(sender)) return name;
  for (const [re, name] of DOMAINS) if (re.test(text)) return name;
  return "";
}

const months = new Map();
const out = [];
for (const line of raw) {
  const parts = line.split("\t");
  if (parts.length < 3) continue;
  const tag = parts[0];
  const email = parts[1];
  const cells = parts.slice(2).join("\t");
  // 主题在 " - " 之前；右侧是正文摘要
  const seg = cells.split(/\s{2,}-\s{2,}/);
  const left = seg[0] || "";
  const right = seg.slice(1).join(" ");
  const subject = (left.split(" | ").filter(Boolean).slice(-1)[0] || "").trim();
  const bank = bankOf(email + " " + left, subject + " " + right);
  if (!bank) continue;
  if (!BILL.test(subject + right) || NOT_BILL.test(subject)) continue;
  const dateM = /(20\d{2})\/(\d{1,2})\/(\d{1,2})/.exec(cells.replace(/\d{2}, ?\d{4}/g, ""));
  const date = dateM ? `${dateM[1]}-${dateM[2].padStart(2, "0")}-${dateM[3].padStart(2, "0")}` : "";
  const ymFromText = (() => {
    const a = /(20\d{2})\s*年\s*(\d{1,2})\s*月/.exec(subject + " " + right);
    if (a) return `${a[1]}-${a[2].padStart(2, "0")}`;
    const b = /(20\d{2})[\/-](\d{1,2})\s*月?/.exec(subject);
    if (b) return `${b[1]}-${b[2].padStart(2, "0")}`;
    return "";
  })();
  const ym = ymFromText || (date ? date.slice(0, 7) : "");
  const cards = [...new Set((subject + " " + right).match(/(?:尾号|末四位|后四位)\s*[:：]?\s*(\d{4})/g) || [])].map((s) => s.replace(/\D/g, "").slice(-4));
  out.push({ tag, sender: email, bank, subject, date, ym, ymSrc: ymFromText ? "正文" : "邮件日期", cards, snippet: right.slice(0, 120) });
}

// 去重：同银行+同主题（去掉尾部日期差异）+同月
const uniq = new Map();
for (const r of out) {
  const k = `${r.bank}|${r.subject.replace(/\s+/g, "")}|${r.ym}`;
  if (!uniq.has(k)) uniq.set(k, r);
  else uniq.get(k).dup = (uniq.get(k).dup || 1) + 1;
}
fs.writeFileSync("e:/fs/wiseme/tmp-gmail-bills.json", JSON.stringify([...uniq.values()], null, 0));
const byBank = new Map();
for (const r of uniq.values()) byBank.set(r.bank, (byBank.get(r.bank) || 0) + 1);
console.log("原始", out.length, "去重", uniq.size);
console.log([...byBank.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => k + "=" + v).join(" | "));
