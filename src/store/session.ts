/**
 * 当前登录会话（02 §11 M10 落地后的样子）。
 *
 * 这里只是 **Rust 会话的一份投影**：谁是当前操作员、他的岗位是什么、能不能做某事，
 * 真相在 `src-tauri/src/auth.rs` 里的那个 `Option<Session>`。前端这份丢了刷新一下
 * 就能用 `restore()` 拿回来（WebView 刷新、HMR 都不必重打密码）。
 *
 * 两条不能弯的：
 *  1. 未登录拿不到署名。`actorId()` 在没有会话时**抛错**而不是回 0——
 *     审计写成 0 号是"看着成功、事后查不到人"，比当场炸出来更难收拾。
 *     路由守卫保证正常操作到不了那一步，真抛错说明有绕过守卫的入口。
 *  2. `can()` 只管界面显隐（05 §5），命令层的权限校验在 Rust 侧做，两边不互相替代。
 */
import { create } from "zustand";
import type { Role } from "@/lib/constants";
import * as auth from "@/lib/auth";
import type { AuthProfile, AuthSession, LoginOutcome, ActionOutcome } from "@/lib/auth";

/** 岗位 → 能力集。前端用来隐藏按钮；后端命令层同样要校验（02 §11 RBAC） */
export const PERMISSIONS: Record<string, Role[]> = {
  "order.create": ["station_master", "registrar", "weigher"],
  "order.void": ["station_master", "registrar", "weigher"],
  /** 物理删除磅单（不可逆，仅站长；已付款需额外确认并填更长原因，与 Rust order_delete.rs 同源） */
  "order.delete": ["station_master"],
  "order.reverse": ["station_master"],
  /** 补录/改派入仓去向：值仓的活（02 §11），站长兜底 */
  "order.destination": ["station_master", "keeper"],
  /** 调整业务定级：化验员定级、出纳结算时改判，站长兜底（与 Rust GRADE_ROLES 同源） */
  "order.grade": ["station_master", "inspector", "cashier"],
  /**
   * 调整收购品种：制单当场定，制单后在「身份与制单」摘要、化验区、结算框任一处改判
   * （与 Rust `orders.rs::VARIETY_ROLES` 同源）。品种是单价与化验基准的锚，写错的口子
   * 开在制单那一刻之后，所以制单岗（登记员/磅员）也要能就地纠正，不止站长。
   */
  "order.variety": ["station_master", "registrar", "weigher", "inspector", "cashier"],
  "tare.override": ["station_master"],
  /** 价目表维护（调价、新增价目）：这是"改站点挂的牌子"，只给站长。与 Rust `masters.rs` 同源 */
  "price.edit": ["station_master"],
  /**
   * 改单价：给**某一单**落价 / 改价（`order_set_price`），不是改价目表。
   *
   * 为什么磅员也有：农户到站是先问价、谈成才卸货的，价必须在过磅出票之前就落下来，否则票面
   * 没有价、事后无从对账。而议价就发生在磅房窗口上——车停在磅上、价谈定了才卸货，让磅员跑去
   * 叫出纳来落价，等于把成交那一刻拉长，而票是当场要打给客户的。这把钥匙不含收钱：
   * 收付款在 `settle.create` / `pay.record` 上，与它互不相干。
   *
   * 与 Rust `orders.rs::PRICE_OVERRIDE_ROLES` 同源；审计动作码也叫 `price.override`
   * （`SystemPage` 的「改单价」话术），能力点与动作码同名是既有用法（`tare.override` 亦然）。
   */
  "price.override": ["station_master", "weigher"],
  "qc.save": ["station_master", "inspector"],
  "weigh.capture": ["station_master", "weigher"],
  "weigh.manual": ["station_master", "weigher"],
  "settle.create": ["station_master", "cashier"],
  /**
   * 挂账结算：**能生成结算单把单挂上账，但不动现金**。
   *
   * 为什么要单开一条而不是把 `weigher` 加进 `settle.create`：磅房的现场节奏是"过完磅就走、
   * 钱回头再算"（02 §F1.4），皮重刚捕完那一刻如果不许磅员把单挂上账，整条两刷一条流就得
   * 卡在窗口等人取钱；可磅员若拿到 `settle.create`，同一把钥匙也开得了"当场付款"那扇门
   * ——收钱是出纳的活（05 §5：磅员只负责出票，不负认定价与收付）。所以这里把两件事拆成
   * 两把钥匙：磅员这把只挂账，`pay.record` 仍只给站长与出纳。
   *
   * 与 Rust `orders.rs::SETTLE_CREDIT_ROLES` 同源；命令层按 `pay_now` 选角色集，不是选并集。
   */
  "settle.credit": ["station_master", "cashier", "weigher"],
  "settle.revoke": ["station_master"],
  "pay.record": ["station_master", "cashier"],
  /** 粮食出库（02 §M11）：值仓是主经办，站长兜底，磅员/登记员现场代做。
   *  与 Rust `outbound.rs::OUTBOUND_ROLES` 同源；完成出库与制单同岗，共用这一条。 */
  "outbound.create": ["station_master", "keeper", "registrar", "weigher"],
  /** 作废与红冲要更重的岗：更正别人的账，不该由做这张单的人自己说了算
   *  （与 Rust `outbound.rs::CLOSE_ROLES` 同源） */
  "outbound.void": ["station_master", "keeper"],
  "outbound.reverse": ["station_master", "keeper"],
  "print": ["station_master", "registrar", "weigher", "inspector", "keeper", "cashier"],
  "reprint": ["station_master"],
  "setting.write": ["station_master"],
  "data.export": ["station_master", "cashier", "viewer", "keeper"],
  // 代发三把钥匙与后端命令层一一对应（disbursement.rs）：资格维护＝站长；签约/解约/批量确认＝站长+登记员；
  // 指定收款方＝站长+出纳。原来只用一个未登记的 `party.manage`，导致登记员看后端有权、界面却点不到（P1-21）。
  "disburse.org": ["station_master"],
  "disburse.contract": ["station_master", "registrar"],
  "disburse.designate": ["station_master", "cashier"],
  "backup.manage": ["station_master", "cashier"],
  "backup.restore": ["station_master"],
  "device.manage": ["station_master"],
};

type Phase =
  /** 还没问过 Rust，界面什么都不该画（避免闪一下登录页） */
  | "checking"
  /** 未登录 / 主动登出（空闲不再登出，只锁屏，见 `locked`） */
  | "out"
  /** 有会话，但可能仍被要求先设密码 */
  | "in";

interface SessionState {
  phase: Phase;
  /** 浏览器预览：密码不校验，界面必须显式挂横幅 */
  demo: boolean;
  session: AuthSession | null;
  /** 锁屏中：登录态永久有效，空闲 1 小时只是要一次密码确认人还没走 */
  locked: boolean;
  /** 上一次动作的回执文案（登录失败原因、锁定倒计时等），由登录页消费后清空 */
  notice: string | null;
  /** 首启标记：admin 仍是占位哈希 → 登录页直接进「设置密码」屏，免装机初始密码 */
  firstRunNeedsSetup: boolean;
  /** 组件内用法：`const canPrint = useSession((s) => s.can("print"))` */
  can: (permission: string) => boolean;
  boot: () => Promise<void>;
  signIn: (username: string, password: string) => Promise<LoginOutcome>;
  signOut: () => Promise<void>;
  /** 心跳：无操作超过后端给的 idleTtlSecs 即锁屏（不登出），返回 false 时调用方交给浮层 */
  beat: () => Promise<boolean>;
  /** 本地判定空闲超限（机器休眠、时钟跳变）：就地锁屏，Rust 的 last_seen 才是真相 */
  lock: (reason?: string) => void;
  /** 主动锁屏（左下角入口）：先让 Rust 置锁（业务命令随即被拒），再弹浮层 */
  lockScreen: () => Promise<void>;
  /** 锁屏解锁：只验本人密码，会话与审计链不变；失败回执带剩余次数 / 锁定时间 */
  unlock: (password: string) => Promise<LoginOutcome>;
  setPassword: (old: string, fresh: string) => Promise<ActionOutcome>;
  /** 首启为 admin 设密码：无旧密码，成功后后端直接发会话 → 就地登入并清首启标记 */
  firstRunSetup: (fresh: string) => Promise<LoginOutcome>;
  setNotice: (text: string | null) => void;
}

/** 岗位够不够做某件事。站长全量放行，其余查表（05 §5） */
function roleAllows(actor: AuthProfile | null | undefined, permission: string): boolean {
  if (!actor) return false;
  if (actor.role === "station_master") return true;
  return PERMISSIONS[permission]?.includes(actor.role) ?? false;
}

/** boot() 只真正跑一次，其余调用等同 await 第一次的结果 */
let booted: Promise<void> | null = null;

export const useSession = create<SessionState>((set, get) => ({
  phase: "checking",
  demo: false,
  session: null,
  locked: false,
  notice: null,
  firstRunNeedsSetup: false,
  can: (permission) => roleAllows(get().session?.actor, permission),

  boot: () => {
    if (!booted) {
      booted = (async () => {
        const r = await auth.restore();
        if (r.channel === "native" && r.error) {
          // 问不到会话就当没登录：宁可多要一次密码，也不猜一个身份出来
          set({ phase: "out", session: null, locked: false, demo: false, notice: r.error });
          return;
        }
        // 没有会话时问一次首启检测：admin 仍是占位哈希 → 登录页直接进设密屏。
        // 有会话（已登录）就不必问，省一次 IPC。演示模式 firstRunState 恒回 false。
        const needsSetup = r.data ? false : (await auth.firstRunState()).needsSetup;
        set({
          phase: r.data ? "in" : "out",
          session: r.data ?? null,
          locked: r.data?.locked ?? false,
          demo: r.channel === "demo",
          firstRunNeedsSetup: needsSetup,
        });
      })();
    }
    return booted;
  },

  signIn: async (username, password) => {
    const r = await auth.signIn(username, password);
    const outcome: LoginOutcome =
      r.data ??
      ({
        ok: false,
        error: r.error ?? "登录未完成",
        session: null,
        needsPasswordSetup: null,
        attemptsLeft: null,
        lockedUntil: null,
      } satisfies LoginOutcome);
    if (outcome.ok && outcome.session) {
      set({ phase: "in", session: outcome.session, locked: outcome.session.locked, demo: r.channel === "demo", notice: outcome.error });
    } else {
      set({ notice: outcome.error });
    }
    return outcome;
  },

  signOut: async () => {
    await auth.signOut();
    set({ phase: "out", session: null, locked: false, notice: null });
  },

  beat: async () => {
    const s = get();
    if (s.phase !== "in" || s.demo) return true;
    const r = await auth.beat();
    // 通道错误不等于锁屏：问不到就当还在，避免网络/进程抖动把磅员踢进锁屏
    if (r.channel === "native" && r.error) return true;
    if (r.data === false) {
      get().lock("无操作超时，已自动锁屏");
      return false;
    }
    return true;
  },

  lock: (reason) =>
    set((s) => ({
      locked: true,
      session: s.session ? { ...s.session, locked: true } : null,
      notice: reason ?? "已锁屏，需验证身份后继续",
    })),

  lockScreen: async () => {
    const s = get();
    if (s.phase !== "in" || s.locked) return;
    // 演示模式没有服务端会话，auth.lockNow 直接回 ok；桌面端先置锁再弹层，顺序反了会漏开放行窗口
    await auth.lockNow();
    get().lock("已在左下角手动锁屏");
  },

  unlock: async (password) => {
    if (get().demo) {
      // 演示模式密码本就不校验（顶部有横幅），锁屏也只当摆设：给个密码形状就放行
      set((s) => ({ locked: false, session: s.session ? { ...s.session, locked: false } : null, notice: null }));
      return { ok: true, error: null, session: null, needsPasswordSetup: null, attemptsLeft: null, lockedUntil: null };
    }
    const r = await auth.unlock(password);
    const outcome: LoginOutcome =
      r.data ??
      ({
        ok: false,
        error: r.error ?? "解锁未完成",
        session: null,
        needsPasswordSetup: null,
        attemptsLeft: null,
        lockedUntil: null,
      } satisfies LoginOutcome);
    if (outcome.ok) {
      set((s) => ({ locked: false, session: s.session ? { ...s.session, locked: false } : null, notice: null }));
    } else {
      set({ notice: outcome.error });
    }
    return outcome;
  },

  setPassword: async (old, fresh) => {
    const r = await auth.setPassword(old, fresh);
    const outcome: ActionOutcome = r.data ?? { ok: false, error: r.error ?? "设置密码未完成" };
    if (outcome.ok) {
      const s = get().session;
      if (s) set({ session: { ...s, actor: { ...s.actor, mustChangePwd: false } } });
    }
    return outcome;
  },

  firstRunSetup: async (fresh) => {
    const r = await auth.firstRunSetup(fresh);
    const outcome: LoginOutcome =
      r.data ??
      ({
        ok: false,
        error: r.error ?? "设置密码未完成",
        session: null,
        needsPasswordSetup: null,
        attemptsLeft: null,
        lockedUntil: null,
      } satisfies LoginOutcome);
    if (outcome.ok && outcome.session) {
      // 后端已建会话（auth_first_run_setup 里写进 store），这里同步投影并清首启标记
      set({ phase: "in", session: outcome.session, locked: false, firstRunNeedsSetup: false, notice: null });
    } else {
      set({ notice: outcome.error });
    }
    return outcome;
  },

  setNotice: (text) => set({ notice: text }),
}));

export const useActor = (): AuthProfile | null => useSession((s) => s.session?.actor ?? null);

export const useMustChangePwd = (): boolean => useSession((s) => s.session?.actor.mustChangePwd ?? false);

/** 写操作署名。未登录时抛错，见文件头第 1 条 */
export function actorId(): number {
  const actor = useSession.getState().session?.actor;
  if (!actor) throw new Error("未登录：写操作没有署名，已阻止提交");
  return actor.id;
}

/** 需要"当前是谁"的界面用这个，别在组件里再写一遍 `?.` 兜底 */
export function requireActor(): AuthProfile {
  const actor = useSession.getState().session?.actor;
  if (!actor) throw new Error("未登录：没有可显示的署名");
  return actor;
}

/** 命令式权限判断（非组件环境，如菜单项禁用态计算） */
export function can(permission: string): boolean {
  return roleAllows(useSession.getState().session?.actor, permission);
}
