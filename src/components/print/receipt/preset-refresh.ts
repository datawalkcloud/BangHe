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
 * 单位不算版式改动（`stripContents` 抹回 1.2.9 那个形状再比），否则 1.3.0 那次「单位从数据层挪到
 * 版式的内容模板上」
 * 会把所有照出厂存过票的站点都判成「自己调过」，白白挨一条提示。
 * 为什么不是「摘掉覆盖回退出厂默认」：`原料称重结算单` 是 241 收购磅单的**附加预设**，
 * 那张纸的出厂默认是收购磅单本身（`defaults.ts::presetsFor`），摘掉覆盖会把站点悄悄换成另一张票。
 */
import oldRawWeigh128 from "../../../../docs/templates/历史版式/原料称重结算单-241针式-1.2.8.json";
import { normalizeTemplate, presetsFor, withFactoryUnits } from "./defaults";
import { liftLegacyContents, stripContents } from "./content";
import { fingerprint } from "./preset-match";
import type { TemplateBuckets } from "./migrate";
import type { PaperKind } from "@/lib/constants";
import type { ReceiptScenario, ReceiptTemplate } from "./types";

/** 被更新版式取代的出厂版式原文（按各自自带的场景 × 纸型 × 预设名认领后续版本） */
const SUPERSEDED: ReceiptTemplate[] = [oldRawWeigh128.template as ReceiptTemplate];

/**
 * 存下来的一份覆盖是不是「某版出厂原样」；两边都先过 normalizeTemplate，免得归一化补出来的字段把判定错开。
 *
 * 比的是**抹掉单位之后**的指纹：单位从前写死在数据层、这版才挪到版式上，一份 1.2.9 存下来的
 * 出厂覆盖与这版的出厂模板差的正好就是那一层单位，算上它就把「一格没动过的人」判成了「自己调过的人」。
 */
function matchesFactoryCopy(t: ReceiptTemplate, factory: ReceiptTemplate): boolean {
  return (
    t.scenario === factory.scenario &&
    t.paper === factory.paper &&
    fingerprint(stripContents(normalizeTemplate(t))) === fingerprint(stripContents(normalizeTemplate(factory)))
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
    // 只认同名预设：241 那张纸上挂着三份版式（收购磅单两份 + 原料称重结算单），不按名字筛的话，
    // 拿着「原料」那份的站点会被推一份「收购磅单（固定表格）」过来——那是换了一张票，不是升级版式
    if (hit.name !== t.name) continue;
    const fresh = currentLayoutOf(hit);
    if (fresh && !matchesFactoryCopy(t, fresh)) return fresh;
  }
  return null;
}

/** 提示「不再提醒」的记账键：带上当前出厂版式的指纹，下次再改版自动失效、重新提醒一次 */
export function refreshHintKey(fresh: ReceiptTemplate): string {
  return `${fresh.scenario}/${fresh.paper}@${fingerprint(normalizeTemplate(fresh))}`;
}

/**
 * 存储迁移（v2 → v3）：单位从数据层挪到版式的内容模板上，怎么落到各站点已经存着的那些覆盖上。
 *
 * 只在 `store.ts` 的 `migrate` 里跑一次——**不能挂到 `merge` 上**：挪完之后「一格单位都没有」
 * 本身就是一种合法版式（241 那张原料结算单就该是裸值），每次载入都补一遍等于永远不许人删单位。
 * 存储版本变了才会进 `migrate`，进来的那份必然出自"单位还写死在数据层"的年代，判得准。
 *
 * 进来那份的写法可能是两代旧的，先 `liftLegacyContents` 折成内容模板：1.2.9 的格子只有 `key`
 * （单位拼在数据层）、这版开发期间存的格子带 `prefix`/`suffix`。折完两种都成了一格一串。
 *
 * 两种存量各按各的走：
 *  - **照出厂存的、版式一格没改**（抹回 1.2.9 形状后与某份当前出厂同指纹）→ 整份换成那一份出厂。
 *    单位该不该有、有哪一个，由那份出厂版式自己说：磅单上表头只写「毛重」「公斤价」的那些格子，
 *    单位照旧带在内容里（`defaults.ts::FIELD_CONTENTS` 连着取值格一起补）；241 那张原料结算单的表头
 *    已经写着「毛重（kg）」「单价（元/kg）」，值就是裸的，谁也不给它补第二遍。
 *  - **自己动过版式的** → 按 `defaults.ts::FIELD_CONTENTS` 把当年数据层自动带的那些串补成内容模板，
 *    票面与升级前逐字相同，不会一夜之间满纸变成裸数字；已经自己写过内容的（含特意留裸值的）一概不动。
 *
 * 名字与存盘时刻是这个人自己的（改过名、存过时间），换出厂版式时不跟着出厂走。
 */
export function upgradeStoredContents(custom: TemplateBuckets): TemplateBuckets {
  const next: TemplateBuckets = {};
  for (const [scenario, bucket] of Object.entries(custom) as [ReceiptScenario, TemplateBuckets[ReceiptScenario]][]) {
    const kept: Partial<Record<PaperKind, ReceiptTemplate>> = {};
    for (const [paper, t] of Object.entries(bucket ?? {}) as [PaperKind, ReceiptTemplate][]) {
      const lifted = liftLegacyContents(t);
      const hit = presetsFor(scenario, paper).find(
        (f) => fingerprint(stripContents(normalizeTemplate(f))) === fingerprint(stripContents(normalizeTemplate(lifted))),
      );
      kept[paper] = hit
        ? { ...structuredClone(hit), name: t.name, updatedAt: t.updatedAt }
        : withFactoryUnits(lifted);
    }
    if (Object.keys(kept).length > 0) next[scenario] = kept;
  }
  return next;
}
