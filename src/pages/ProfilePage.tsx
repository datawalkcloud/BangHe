/**
 * 个人中心（05 §3）。由侧栏左下角「当前操作员」头像点进来，是原来那枚下拉里所有账号动作的落点：
 * 看清自己是谁（姓名 / 岗位 / 登录名 / 本站），改自己的密码，锁屏、换人、退出。
 *
 * 只读展示 + 少量动作，不改数据、不碰单据，所以不需要任何 `can()` 岗位闸——人人都是自己的管理员。
 * 「修改密码」只在桌面端摆：浏览器演示模式没有可校验的真实密码（命令回「无通道」），
 * 按「没有通道的动作不摆假按钮」处理。
 */
import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { KeyRoundIcon, LockKeyholeIcon, LogInIcon, LogOutIcon, NavigationIcon, PaletteIcon, PowerIcon } from "lucide-react";
import { toast } from "sonner";
import { useSession, useActor } from "@/store/session";
import { ROLE } from "@/lib/constants";
import { runningInTauri } from "@/lib/native";
import { systemApi } from "@/lib/system-native";
import { useStation } from "@/hooks/useLookups";
import { PageHeader, PAGE_CARD, SectionTitle } from "@/components/business/layout";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { ChangePasswordDialog } from "@/components/business/ChangePasswordDialog";

/** 与 OperatorSwitch 里同一套头像首字规则：中文名取后两字，拉丁名取前两字母 */
function initials(name: string): string {
  return /[\u4e00-\u9fff]/.test(name) ? name.slice(-2) : name.slice(0, 2).toUpperCase();
}

export function ProfilePage() {
  const navigate = useNavigate();
  const actor = useActor();
  const demo = useSession((s) => s.demo);
  const signOut = useSession((s) => s.signOut);
  const lockScreen = useSession((s) => s.lockScreen);
  const { data: station } = useStation();
  const [pwOpen, setPwOpen] = useState(false);
  const desktop = runningInTauri();

  // 守卫已保证进得来的一定有会话；万一投影丢了，退回登录页而不是画半张空卡
  if (!actor) return null;

  async function doSignOut() {
    await signOut();
    void navigate({ to: "/login" });
  }

  function exitApp() {
    systemApi.exit().catch((e: unknown) => toast.error(`退出失败：${e instanceof Error ? e.message : String(e)}`));
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader title="个人中心" description={station?.name ?? "磅禾粮站"} />
      <div className={`${PAGE_CARD} flex flex-col gap-5`}>
        {/* 身份：看清此刻登的是谁、什么岗、哪个站 */}
        <Card>
          <CardContent className="flex items-center gap-4 py-1">
            <Avatar size="lg">
              <AvatarFallback className="bg-primary/15 text-base font-medium text-primary">{initials(actor.displayName)}</AvatarFallback>
            </Avatar>
            <div className="flex min-w-0 flex-col gap-0.5">
              <p className="truncate text-base font-semibold">{actor.displayName}</p>
              <p className="text-xs text-muted-foreground">
                {ROLE[actor.role]}
                <span className="mx-1.5 text-border">·</span>
                登录名 <span className="tnum">{actor.username}</span>
              </p>
            </div>
          </CardContent>
        </Card>

        {/* 账号安全：改自己的密码 */}
        <section className="flex flex-col gap-2">
          <SectionTitle>账号安全</SectionTitle>
          {desktop ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" variant="outline" onClick={() => setPwOpen(true)}>
                <KeyRoundIcon data-slot="icon" />
                修改密码
              </Button>
              <p className="text-xs text-muted-foreground">改的是你这个账号的登录密码，需先验一次当前密码。</p>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">浏览器演示模式没有真实密码，改密请在桌面端进行。</p>
          )}
        </section>

        {/* 会话：锁屏 / 换人 / 退出。与侧栏原下拉同一批动作 */}
        <section className="flex flex-col gap-2">
          <SectionTitle>会话</SectionTitle>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => void lockScreen()}>
              <LockKeyholeIcon data-slot="icon" />
              锁屏（输本人密码解锁）
            </Button>
            <Button size="sm" variant="outline" onClick={() => void doSignOut()}>
              <LogOutIcon data-slot="icon" />
              {demo ? "换人 / 退出登录" : "退出登录（换人需重输密码）"}
            </Button>
            <Button size="sm" variant="outline" onClick={() => void navigate({ to: "/system/$section", params: { section: "appearance" } })}>
              <PaletteIcon data-slot="icon" />
              外观与主题
            </Button>
            <Button size="sm" variant="outline" onClick={() => void navigate({ to: "/system/$section", params: { section: "nav" } })}>
              <NavigationIcon data-slot="icon" />
              侧栏导航
            </Button>
            {desktop && (
              <Button size="sm" variant="outline" onClick={exitApp}>
                <PowerIcon data-slot="icon" />
                退出程序
              </Button>
            )}
          </div>
          {demo && (
            <p className="flex items-center gap-1 text-xs text-muted-foreground">
              <LogInIcon className="size-3" />
              演示模式：换人不校验密码，可在下方或系统页直接切换在岗人员。
            </p>
          )}
        </section>
      </div>

      <ChangePasswordDialog open={pwOpen} onOpenChange={setPwOpen} />
    </div>
  );
}
