/**
 * 自动更新检查（zustand）。
 *
 * 应用启动后静默检查一次远端更新源，发现新版时在侧栏「技术支持」菜单上显示提示圆点，
 * 用户点进技术支持页即可直接看到「下载更新」按钮——无需手动触发「检查更新」。
 *
 * 设计约束：
 * - 只在桌面端 + github 通道运行；商店版由 Microsoft Store 自身负责推送。
 * - 一次会话只检查一次，不反复轮询（磅房机可能离线，一次超时已经够烦）。
 * - 检查失败/无更新 静默，不打扰用户、不弹 toast。
 * - store 里只存轻量元数据（version / notes），不持有 Update 对象（它带 Rust 侧资源）。
 *   用户进入技术支持页时，UpdatePanel 自己重新 check() 拿到真实资源。
 */
import { create } from "zustand";
import { runningInTauri, updateChannel } from "@/lib/native";

type CheckStatus = "idle" | "checking" | "available" | "none" | "error";

interface UpdateCheckState {
  status: CheckStatus;
  /** 发现新版本时的版本号 */
  version: string | null;
  /** 发现新版本时的更新说明（release notes body） */
  notes: string | null;
  /** 用户是否已经进过技术支持页（看过提示）——控制圆点显隐 */
  seen: boolean;
  /** 启动自动检查，只执行一次 */
  startAutoCheck: () => void;
  /** 用户点进技术支持页时调用，清除未读标记 */
  markSeen: () => void;
}

let checking = false;

export const useUpdateCheck = create<UpdateCheckState>((set, get) => ({
  status: "idle",
  version: null,
  notes: null,
  seen: false,

  startAutoCheck() {
    // 只跑一次
    if (checking) return;
    const s = get();
    if (s.status !== "idle") return;
    checking = true;

    set({ status: "checking" });

    void (async () => {
      if (!runningInTauri()) {
        // 浏览器 mock 模式跳过（没有 updater 插件）
        checking = false;
        set({ status: "idle" });
        return;
      }
      const channel = await updateChannel();
      if (channel !== "github") {
        checking = false;
        set({ status: "idle" });
        return;
      }
      try {
        const { check } = await import("@tauri-apps/plugin-updater");
        const found = await check({ timeout: 10_000 });
        if (found) {
          set({ status: "available", version: found.version, notes: found.body ?? null });
          // 不持有 found 对象——让 UpdatePanel 自己再拿一份
          void found.close();
        } else {
          set({ status: "none" });
        }
      } catch {
        // 离线 / 超时 / 源不可用：静默，不提示
        set({ status: "error" });
      } finally {
        checking = false;
      }
    })();
  },

  markSeen() {
    set({ seen: true });
  },
}));
