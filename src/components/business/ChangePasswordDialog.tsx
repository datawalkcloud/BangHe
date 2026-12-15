/**
 * 「修改密码」弹窗（02 §11 M10）：已登录本人主动改自己的登录密码。
 *
 * 复用现成的 `session.setPassword(old, fresh)` → 命令 `auth_change_password`——它只认当前会话
 * actor，旧密码校验、写新哈希、清 `must_change_pwd`、留 `password.change` 审计都在 Rust 侧，
 * 这里只补「再输一次确认」这一栏前端拦一下。与登录页强制改密是同一道闸门、同一套口径，
 * 区别只是这里是**用户自己主动**从侧栏用户菜单打开，而不是首登被逼着改。
 *
 * 只摆桌面端：浏览器演示模式没有可校验的真实密码（`auth.setPassword` 直接回「无通道」），
 * 按"没有通道的动作不摆假按钮"处理，入口在 `OperatorSwitch` 里用 `runningInTauri()` 兜住。
 */
import { type FormEvent, useEffect, useRef, useState } from "react";
import { AlertCircleIcon, KeyRoundIcon } from "lucide-react";
import { toast } from "sonner";
import { useSession } from "@/store/session";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** 密码最短位数与 Rust 侧同源约定（`auth::PWD_MIN_LEN`）；改这里必须同改 Rust，否则现场填得过、提交被后端弹回 */
const PWD_MIN_LEN = 6;

export function ChangePasswordDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const setPassword = useSession((s) => s.setPassword);
  const [old, setOld] = useState("");
  const [fresh, setFresh] = useState("");
  const [again, setAgain] = useState("");
  const [capsOn, setCapsOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const firstField = useRef<HTMLInputElement>(null);

  // 每次打开都从干净状态起，免得留着上一次没提交成功的输入
  useEffect(() => {
    if (!open) return;
    setOld("");
    setFresh("");
    setAgain("");
    setCapsOn(false);
    setBusy(false);
    setError(null);
  }, [open]);

  const tooShort = fresh.length > 0 && fresh.length < PWD_MIN_LEN;
  const mismatch = again !== "" && fresh !== again;
  const ready = !busy && old !== "" && fresh.length >= PWD_MIN_LEN && fresh === again;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    const outcome = await setPassword(old, fresh);
    setBusy(false);
    if (outcome.ok) {
      toast.success("密码已修改，下次登录用新密码");
      onOpenChange(false);
    } else {
      setError(outcome.error ?? "修改密码未完成");
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm" initialFocus={firstField}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <KeyRoundIcon className="size-4" />
            修改密码
          </DialogTitle>
          <DialogDescription className="text-xs">改的是你自己这个账号的登录密码，需要先用一次旧密码验证身份。</DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} className="flex flex-col gap-3">
          {error && (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertTitle>未能修改</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            当前密码
            <Input
              ref={firstField}
              type="password"
              className="text-base"
              value={old}
              autoComplete="current-password"
              onChange={(e) => setOld(e.target.value)}
              onKeyUp={(e) => setCapsOn(e.getModifierState?.("CapsLock") ?? false)}
            />
          </Label>
          {capsOn && <p className="-mt-1 text-xs text-warning">大写锁定已开启，密码很可能输错了。</p>}

          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            新密码（至少 {PWD_MIN_LEN} 位）
            <Input
              type="password"
              className="text-base"
              value={fresh}
              aria-invalid={tooShort ? true : undefined}
              autoComplete="new-password"
              onChange={(e) => setFresh(e.target.value)}
            />
            {tooShort && <span className="text-destructive">密码太短，至少 {PWD_MIN_LEN} 位</span>}
          </Label>

          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            再输入一次
            <Input
              type="password"
              className="text-base"
              value={again}
              aria-invalid={mismatch ? true : undefined}
              autoComplete="new-password"
              onChange={(e) => setAgain(e.target.value)}
            />
            {mismatch && <span className="text-destructive">两次输入的密码不一致</span>}
          </Label>

          <DialogFooter>
            <Button type="button" size="sm" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={!ready}>
              {busy ? "提交中…" : "确认修改"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
