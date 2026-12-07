/**
 * 出厂版式改版之后，怎么对待存量站点已经存下来的那份覆盖模板。
 *
 * 覆盖模板存在本地（`store.ts`），升级只换程序不动它——于是改版式对老站点等于没改。
 * 这里把「老站点」分成两种，判据用 `preset-match.ts` 那个版式指纹（只算版式内容，
 * 随机区块 id、存盘时刻、模板名都不参与），所以「存过一次但一格没动」和「自己调过」是两件事：
 *
 *  - **没动过的**：存的那份指纹 == 某版出厂指纹 → 换成同名预设的当前出厂版式，站点直接吃到新版式。
 *  - **动过的**：谁都不撞 → 不背着人改数据，交给编辑器那条「出厂版式已更新」的提示，一键换或保留我这版。
 *
 * 登记表 `SUPERSEDED` 存的是**旧出厂版式的原文**（`docs/templates/历史版式/`），不是哈希：
 * 指纹当场算，读的人也能把那条 JSON 翻出来对——将来改版时把上一版挪进去加一条即可。
 * 为什么不是「摘掉覆盖回退出厂默认」：`原料称重结算单` 是 241 收购磅单的**附加预设**，
 * 那张纸的出厂默认是收购磅单本身（`defaults.ts::presetsFor`），摘掉覆盖会把站点悄悄换成另一张票。
 */
import oldRawWeigh128 from "../../../../docs/templates/历史版式/原料称重结算单-241针式-1.2.8.json";
import { normalizeTemplate, presetsFor } from "./defaults";
import { fingerprint } from "./preset-match";
import type { TemplateBuckets } from "./migrate";
import type { PaperKind } from "@/lib/constants";
import type { ReceiptScenario, ReceiptTemplate } from "./types";

/** 被更新版式取代的出厂版式原文（按各自自带的场景 × 纸型 × 预设名认领后续版本） */
const SUPERSEDED: ReceiptTemplate[] = [oldRawWeigh128.template as ReceiptTemplate];

/** 存下来的一份覆盖是不是「某版出厂原样」；两边都先过 normalizeTemplate，免得归一化补出来的字段把判定错开 */
function matchesFactoryCopy(t: ReceiptTemplate, factory: ReceiptTemplate): boolean {
  return (
    t.scenario === factory.scenario &&
    t.paper === factory.paper &&
    fingerprint(normalizeTemplate(t)) === fingerprint(normalizeTemplate(factory))
  );
}

/** 这条旧出厂版式对应的「当前该用的那份」：按预设名在同场景同纸上找，找不到（下架了）就不动数据 */
function currentLayoutOf(factory: ReceiptTemplate): ReceiptTemplate | null {
  return presetsFor(factory.scenario, factory.paper).find((p) => p.name === factory.name) ?? null;
}

/**
 * 把「存过但一格没改」的覆盖换成当前出厂版式。
 * 返回换掉的是哪几格（`场景/纸型`），调用方只关心桶；幂等——换完的桶再过一遍一条不换。
 */
export function refreshUntouchedOverrides(custom: TemplateBuckets): { custom: TemplateBuckets; refreshed: string[] } {
  const next: TemplateBuckets = {};
  const refreshed: string[] = [];
  for (const [scenario, bucket] of Object.entries(custom) as [ReceiptScenario, TemplateBuckets[ReceiptScenario]][]) {
    const kept: Partial<Record<PaperKind, ReceiptTemplate>> = {};
    for (const [paper, t] of Object.entries(bucket ?? {}) as [PaperKind, ReceiptTemplate][]) {
      const hit = SUPERSEDED.find((s) => matchesFactoryCopy(t, s));
      const fresh = hit ? currentLayoutOf(hit) : null;
      if (hit && fresh && fingerprint(normalizeTemplate(fresh)) !== fingerprint(normalizeTemplate(t))) {
        kept[paper] = structuredClone(fresh);
        refreshed.push(`${scenario}/${paper}`);
        continue;
      }
      kept[paper] = t;
    }
    if (Object.keys(kept).length > 0) next[scenario] = kept;
  }
  return { custom: next, refreshed };
}

/**
 * 这一格出厂版式改版过、而站点自己动过手脚 → 返回该换成的新版式，编辑器据此给一键提示。
 * 已经是新版式的返回 null（换过、或本来就没改版），提示不会反复纠缠。
 */
export function newerFactoryLayoutFor(t: ReceiptTemplate): ReceiptTemplate | null {
  for (const hit of SUPERSEDED) {
    if (hit.scenario !== t.scenario || hit.paper !== t.paper) continue;
    const fresh = currentLayoutOf(hit);
    if (fresh && !matchesFactoryCopy(t, fresh)) return fresh;
  }
  return null;
}

/** 提示「不再提醒」的记账键：带上当前出厂版式的指纹，下次再改版自动失效、重新提醒一次 */
export function refreshHintKey(fresh: ReceiptTemplate): string {
  return `${fresh.scenario}/${fresh.paper}@${fingerprint(normalizeTemplate(fresh))}`;
}
