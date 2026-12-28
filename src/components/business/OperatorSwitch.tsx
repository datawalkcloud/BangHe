/**
 * 当前操作员入口（05 §2 侧栏底部、02 §11 M10"在岗切换而不退出程序"）。
 *
 * 单一来源：署名文案、换人动作、锁屏动作、演示模式的降级行为都只写在这一个文件里。
 * 侧栏折叠态与「系统 → 登录与权限」面板只是两种排布，判定与动作共用同一份。
 *
 * 两种世界，界面必须说清楚自己在哪个：
 *  - 桌面端（有原生通道）：换人 = 登出后重新输密码。点一下就能换人的做法只留在演示模式。
 *    锁屏 = 不登出，输入本人密码即解除（后端 idle_lock_minutes 会按同样的规则自动锁）。
 *  - 浏览器预览：没有可校验的密码，沿用 mock 在职名单切换，并显式标注"演示"。
 */
import { useCallback, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ChevronRightIcon, KeyRoundIcon, LockKeyholeIcon, UserCogIcon } from "lucide-react";
import { api } from "@/lib/api";
import { ROLE } from "@/lib/constants";
import type { AuthProfile } from "@/lib/auth";
import { runningInTauri } from "@/lib/native";
import { useSession } from "@/store/session";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { SidebarFooter, useSidebar } from "@/components/ui/sidebar";
import { Choose } from "@/components/business/Choose";
import { ChangePasswordDialog } from "@/components/business/ChangePasswordDialog";
import { SectionTitle } from "@/components/business/layout";

/** 署名的唯一写法。之前侧栏写「姓名·岗位」、系统页写「姓名 · 岗位」，两处各抄一遍就分叉了 */
export function operatorLabel(actor: AuthProfile): string {
  return `${actor.displayName} · ${ROLE[actor.role]}`;
}

/** 中文名取名字部分（王建国 → 建国），拉丁名取前两个字母 */
function avatarInitials(name: string): string {
  return /[\u4e00-\u9fff]/.test(name) ? name.slice(-2) : name.slice(0, 2).toUpperCase();
}

function OperatorAvatar({ actor }: { actor: AuthProfile }) {
  return (
    <Avatar size="sm">
      <AvatarFallback className="bg-primary/15 text-xs font-medium text-primary">
        {avatarInitials(actor.displayName)}
      </AvatarFallback>
    </Avatar>
  );
}

/** 真机上的"换人"：登出后回到登录页，由下一个人重新输密码 */
function useSignOut() {
  const navigate = useNavigate();
  const signOut = useSession((s) => s.signOut);
  return async () => {
    await signOut();
    // 未登录进不去任何业务页（router.tsx 的守卫），这里显式跳一次，省得停在原地
    void navigate({ to: "/login" });
  };
}

/** 主动锁屏：会话留着，只盖上浮层。点完不做跳转——解锁或换人在浮层里选 */
function useLockScreen() {
  const lockScreen = useSession((s) => s.lockScreen);
  return () => void lockScreen();
}

/** 演示模式的换人：认 mock 在职名单，不校验密码。下拉与下拉框两种排布共用这一份 */
function useDemoStaff(enabled = true) {
  const { data: staff = [] } = useQuery({ queryKey: ["staff"], queryFn: () => api.staff(), staleTime: Infinity, enabled });
  const setSession = useSession.setState;
  const active = staff.filter((u) => u.is_active === 1);

  const pick = useCallback(
    async (id: string) => {
      const hit = active.find((u) => String(u.id) === id);
      if (!hit) {
        setSession({ phase: "out", session: null });
        return;
      }
      // 演示模式同样按 mock 权限矩阵下发权限点，矩阵改完切账号立刻能看出差别
      const matrix = await api.rbacMatrix();
      setSession({
        phase: "in",
        session: {
          actor: { id: hit.id, username: hit.username, displayName: hit.display_name, role: hit.role, mustChangePwd: false },
          sessionId: "demo",
          issuedAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          idleTtlSecs: 0,
          locked: false,
          permissions: matrix.grants[hit.role] ?? [],
        },
      });
    },
    [active, setSession],
  );

  return { active, pick };
}

function DemoPicker({ value, size = "sm" }: { value: string; size?: "sm" | "default" }) {
  const { active, pick } = useDemoStaff();
  return (
    <Choose
      aria-label="当前操作员"
      size={size}
      value={value}
      className="text-xs"
      onChange={pick}
      options={active.map((u) => ({ value: String(u.id), label: `${u.display_name} · ${ROLE[u.role]}` }))}
    />
  );
}

export function useCurrentActor(): AuthProfile | null {
  return useSession((s) => s.session?.actor ?? null);
}

/** 侧栏底部（展开态出厂 208px / 折叠态 56px，见 hooks/useSidebarWidth）。点头像/名字进「个人中心」页 */
export function OperatorFooter() {
  const actor = useCurrentActor();
  const demo = useSession((s) => s.demo);
  const navigate = useNavigate();
  const { state } = useSidebar();
  const collapsed = state === "collapsed";

  if (!actor) return null;

  const goProfile = () => void navigate({ to: "/profile" });

  if (collapsed) {
    return (
      <SidebarFooter className="items-center p-2">
        <button
          type="button"
          onClick={goProfile}
          aria-label={`个人中心：${operatorLabel(actor)}`}
          title="个人中心"
          className="flex items-center justify-center rounded-full transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <OperatorAvatar actor={actor} />
        </button>
      </SidebarFooter>
    );
  }

  return (
    <SidebarFooter className="gap-1.5 border-t">
      {/* 原来这里是头像 + 锁屏/改密/退出三颗图标；账号动作已收进「个人中心」页，整行做成一个入口 */}
      <button
        type="button"
        onClick={goProfile}
        aria-label={`个人中心：${operatorLabel(actor)}`}
        title="个人中心"
        className="-mx-1 flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-accent"
      >
        <OperatorAvatar actor={actor} />
        <p className="min-w-0 flex-1 truncate text-sm font-medium">{operatorLabel(actor)}</p>
        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
      {demo && <DemoPicker value={String(actor.id)} />}
    </SidebarFooter>
  );
}

/** 「系统 → 登录与权限」里的面板版 */
export function OperatorPanel() {
  const actor = useCurrentActor();
  const demo = useSession((s) => s.demo);
  const signOut = useSignOut();
  const lockScreen = useLockScreen();
  const desktop = runningInTauri();
  const [pwOpen, setPwOpen] = useState(false);
  if (!actor) return null;
  return (
    <div className="flex flex-col gap-2">
      <SectionTitle>当前操作员</SectionTitle>
      <p className="text-sm">{operatorLabel(actor)}</p>
      {demo ? (
        <>
          <DemoPicker value={String(actor.id)} size="default" />
          <p className="text-xs text-muted-foreground">浏览器演示模式：换人不校验密码。</p>
        </>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" variant="outline" onClick={lockScreen}>
            <LockKeyholeIcon data-slot="icon" />
            锁屏（输本人密码解锁）
          </Button>
          {desktop && (
            <Button size="sm" variant="outline" onClick={() => setPwOpen(true)}>
              <KeyRoundIcon data-slot="icon" />
              修改密码
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => void signOut()}>
            <UserCogIcon data-slot="icon" />
            换人（需重新登录）
          </Button>
        </div>
      )}
      {desktop && <ChangePasswordDialog open={pwOpen} onOpenChange={setPwOpen} />}
    </div>
  );
}
