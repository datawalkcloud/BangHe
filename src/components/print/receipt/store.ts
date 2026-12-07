/**
 * 打印模板的本地存储（用户自定义层）。
 *
 * 只存「用户改过的覆盖模板」，键是**场景 × 纸型**两维：没改过的那一格回退到 defaults.ts 的出厂模板。
 * 纸型是存储键而不是模板里一个可以随手改的字段——同一张磅单在 80 热敏与 A4 上是两份各自可改的版式，
 * 改哪张纸都不动其它纸上的票。打印时按「设备中心那台打印机选的纸」取对应那一格（见 silent.ts）。
 *
 * 这样 defaults 一旦微调，没改过的用户会自动拿到新默认；改过的用户以自己存的为准。
 * 落盘走 zustand persist（localStorage），桌面端即本机、刷新不丢。
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { PaperKind } from "@/lib/constants";
import type { ReceiptScenario, ReceiptTemplate } from "./types";
import { defaultTemplate, normalizeTemplate } from "./defaults";
import { sanitizeContents } from "./content";
import { migrateCustom, type TemplateBuckets } from "./migrate";
import { refreshUntouchedOverrides, upgradeStoredContents } from "./preset-refresh";

/**
 * 存储结构版本：v1 只按场景存，v2 按场景 × 纸型存（迁移见 migrate.ts），
 * v3 起单位写在版式上而不是拼在数据层里，v4 把那层单位改成「一格一串」的内容模板
 * （迁移见 preset-refresh.ts::upgradeStoredContents，两代旧写法一起折进来）。
 *
 * v3 从没发到过任何真实站点，但跑过开发版的机器上确实躺着带 `prefix`/`suffix` 的那份——
 * 不 bump 这一号，那些站点的单位会在下一次存盘时被静默清掉。
 */
const STORE_VERSION = 4;

interface ReceiptStore {
  /** 用户保存过的覆盖模板（场景 → 纸型 → 模板） */
  custom: TemplateBuckets;
  /**
   * 小票机实测列数（汉字占 2 列）；null = 按纸型标称（80 → 48 / 58 → 32）。
   *
   * 刻意放在站点级、不进单张模板：列数是**机器属性**，一台机打所有场景，
   * 不该让站长给六种票据各填一遍。票面折行的头号原因就是这个数比实机大，
   * 实测入口在「打印模板 → 小票机列数」，值由自检票上的标尺读出来。
   */
  thermalCols: number | null;
  setThermalCols: (n: number | null) => void;
  saveTemplate: (t: ReceiptTemplate) => void;
  resetTemplate: (scenario: ReceiptScenario, paper: PaperKind) => void;
}

export const useReceiptStore = create<ReceiptStore>()(
  persist(
    (set) => ({
      custom: {},
      thermalCols: null,
      setThermalCols: (n) => set({ thermalCols: n }),
      saveTemplate: (t) =>
        set((s) => ({
          custom: {
            ...s.custom,
            // 内容是编辑器里边打边存的，空白那种类"没写"的一律在落盘这一刻清掉（理由见 content.ts::sanitizeContents）
            [t.scenario]: { ...s.custom[t.scenario], [t.paper]: sanitizeContents({ ...t, updatedAt: new Date().toISOString() }) },
          },
        })),
      // 只摘这一张纸上的覆盖，别的纸照旧用自己存的那份
      resetTemplate: (scenario, paper) =>
        set((s) => {
          const bucket = { ...s.custom[scenario] };
          delete bucket[paper];
          return { custom: { ...s.custom, [scenario]: bucket } };
        }),
    }),
    {
      name: "banghe-receipt-templates",
      version: STORE_VERSION,
      migrate: (persisted) => {
        const state = (persisted ?? {}) as Partial<ReceiptStore>;
        // 顺序不能倒：先按历史版式原文认领「一格没动过」的那几格（那时存的那份还是数据层那一代的原样），
        // 再把剩下的覆盖按字段名补上版式单位——补完就跟出厂一个形状，认领那条路以后再也走不到
        const { custom } = refreshUntouchedOverrides(migrateCustom(state.custom));
        return { ...state, custom: upgradeStoredContents(custom) };
      },
      /**
       * 出厂版式改版后，把「存过但一格没改」的那几格换成新版式（判据与理由见 `preset-refresh.ts`）。
       * 挂在 `merge` 而不是 `migrate`：`migrate` 只在存储版本变化那一次跑，将来往登记表加一条改版记录
       * 还得记得再 bump `STORE_VERSION`——忘了就静默不生效，这种靠人记住的口子正是这次要堵的。
       * `merge` 每次载入存储都跑，判定本身幂等且便宜（换过一次就不再命中），存储里留着旧原文也不影响结果。
       */
      merge: (persisted, current) => {
        const state = (persisted ?? {}) as Partial<ReceiptStore>;
        return {
          ...current,
          custom: refreshUntouchedOverrides(state.custom ?? current.custom).custom,
          thermalCols: state.thermalCols ?? current.thermalCols,
        };
      },
    },
  ),
);

/**
 * 取某场景在**某张纸**上当前生效的模板（用户覆盖优先，否则该纸的出厂默认）。
 *
 * 缺项兜底（出库码单的必备码、码下方的可读内容）刻意放在**取用**这一侧而不是保存这一侧：
 * 覆盖模板是历史某一刻存的，而凭票码、码下方那行字都是后来才加进默认的——
 * 只在保存时校验等于放行所有已经存好的旧模板。见 `defaults.ts::normalizeTemplate`。
 */
export function effectiveTemplate(scenario: ReceiptScenario, paper: PaperKind): ReceiptTemplate {
  const saved = useReceiptStore.getState().custom[scenario]?.[paper];
  return normalizeTemplate(saved ?? defaultTemplate(scenario, paper));
}

/** 组件内响应式读取某场景在某张纸上生效的模板 */
export function useReceiptTemplate(scenario: ReceiptScenario, paper: PaperKind): ReceiptTemplate {
  const saved = useReceiptStore((s) => s.custom[scenario]?.[paper]);
  return normalizeTemplate(saved ?? defaultTemplate(scenario, paper));
}
