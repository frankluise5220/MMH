/**
 * 逆回购行的**分类文案**（用户可见层）。
 *
 * 逆回购在账务上复用了债券（`bond_transactions`），落账时 TxRecord 的
 * `fundProductType` 也是 `"bond"`、分类名还是「城投债买入 / 城投债赎回 / …」。
 * 但从用户视角逆回购完全长在股票（证券）账户里：操作、收益都在股票视图，
 * 跟债券没关系（逆回购本质是拿国债做抵押的短期拆出，既不是债券也不是城投债）。
 *
 * 所以分类列必须按逆回购自己的口径显示。判断「是不是逆回购」：
 *   1. 行上有 `bondInstrumentKind`（单条详情会带）时直接用它；
 *   2. 列表 / 导出的行不带该字段，则回退到备注前缀 —— 逆回购的备注由
 *      `buildBondCashFlowNote` 统一以「逆回购借出 / 逆回购到期回款 / 逆回购利息 /
 *      逆回购核销」开头，债券则是「债券买入 / 债券赎回 / …」，前缀足以区分。
 *
 * 纯函数、不碰 prisma，RSC / 客户端 / 导出都能复用。
 */

type RepoCategoryEntry = {
  bondInstrumentKind?: string | null;
  fundProductType?: string | null;
  fundSubtype?: string | null;
  note?: string | null;
};

type Translate = (key: string, params?: Record<string, string | number>) => string;

const REPO_NOTE_PREFIX = "逆回购";

/** 该行是否是「逆回购」（而不是普通债券）。 */
export function isRepoBondEntry(entry: RepoCategoryEntry): boolean {
  const kind = entry.bondInstrumentKind;
  if (kind === "repo") return true;
  // 明确是债券时不再看备注，避免误判（正常债券备注以「债券…」开头，不会命中前缀）。
  if (kind === "bond") return false;
  if (String(entry.fundProductType ?? "") !== "bond") return false;
  return String(entry.note ?? "").trim().startsWith(REPO_NOTE_PREFIX);
}

/**
 * 逆回购行的分类文案；不是逆回购返回 null（调用方继续走原有分类逻辑）。
 * 按 subtype：借出 / 回款 / 利息 / 核销。
 */
export function repoCategoryLabel(entry: RepoCategoryEntry, t: Translate): string | null {
  if (!isRepoBondEntry(entry)) return null;
  const subtype = String(entry.fundSubtype ?? "");
  if (subtype === "buy") return t("entry.kind.bondRepoLend");
  if (subtype === "redeem" || subtype === "switch_out") return t("entry.kind.bondRepoRedeem");
  if (subtype === "dividend_cash") return t("entry.kind.bondRepoInterest");
  if (subtype === "write_off") return t("entry.kind.bondRepoWriteOff");
  return t("entry.kind.bondRepo");
}
