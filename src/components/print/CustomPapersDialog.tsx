/**
 * 自定义纸型登记表的管理弹窗：列表 + 新建 + 改名 + 删除。
 *
 * 纸的尺寸建好就不改——改尺寸等于换一张纸（id 自带几何，见 `constants.ts` 的 `CustomPaperId`），
 * 要改就删了重建；改名不动 id，打印机登记的纸与存过的模板都照旧。
 * 删除前列出还在用这张纸的打印机：删掉只是标签回落成「自定义 W × H mm」，机器照样能打，但站长该知道。
 */
import { useState } from "react";
import { CheckIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { customPaperId, parseCustomPaper, type CustomPaperId } from "@/lib/constants";
import {
  CUSTOM_PAPER_HEIGHT_MM,
  CUSTOM_PAPER_NAME_MAX,
  CUSTOM_PAPER_WIDTH_MM,
  useCustomPapers,
  validateCustomPaper,
  type CustomPaper,
} from "@/lib/custom-papers";
import type { DeviceConfig } from "@/mock/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function CustomPapersDialog({
  open,
  onOpenChange,
  devices = [],
  onCreated,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  /** 设备台账：删除前列出还在用这张纸的打印机 */
  devices?: DeviceConfig[];
  /** 新建成功后回调——设备中心表单据此直接选中新纸，不必再去下拉里找 */
  onCreated?: (id: CustomPaperId) => void;
}) {
  const { papers, loading, save } = useCustomPapers();
  const [name, setName] = useState("");
  const [width, setWidth] = useState("");
  const [height, setHeight] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // 改名中的那一行（id → 输入框里的字）
  const [renaming, setRenaming] = useState<{ id: CustomPaperId; name: string } | null>(null);
  // 删除是两步：第一下只把那一行标红，再点一下才真删——这张表里一条就是全站共用的一张纸
  const [confirmDelete, setConfirmDelete] = useState<CustomPaperId | null>(null);

  const usersOf = (id: CustomPaperId) => devices.filter((d) => d.kind === "printer" && d.config?.paper === id);

  async function commit(next: CustomPaper[], done: string) {
    setSaving(true);
    try {
      await save(next);
      toast.success(done);
      return true;
    } catch (e) {
      toast.error(`自定义纸型没存上：${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function add() {
    const w = Number(width);
    const h = Number(height);
    const err = validateCustomPaper({ name, widthMm: w, heightMm: h }, papers);
    if (err) {
      setError(err);
      return;
    }
    const id = customPaperId(w, h);
    if (!(await commit([...papers, { id, name: name.trim() }], `已登记自定义纸型「${name.trim()}」`))) return;
    setName("");
    setWidth("");
    setHeight("");
    setError(null);
    onCreated?.(id);
  }

  async function rename() {
    if (!renaming) return;
    const target = papers.find((p) => p.id === renaming.id);
    if (!target) {
      setRenaming(null);
      return;
    }
    const size = parseCustomPaper(target.id)!;
    const err = validateCustomPaper({ name: renaming.name, widthMm: size.widthMm, heightMm: size.heightMm }, papers, target.id);
    if (err) {
      toast.error(err);
      return;
    }
    if (renaming.name.trim() !== target.name) {
      if (!(await commit(papers.map((p) => (p.id === target.id ? { ...p, name: renaming.name.trim() } : p)), `已改名为「${renaming.name.trim()}」`))) return;
    }
    setRenaming(null);
  }

  async function remove(p: CustomPaper) {
    if (confirmDelete !== p.id) {
      setConfirmDelete(p.id);
      return;
    }
    setConfirmDelete(null);
    await commit(papers.filter((x) => x.id !== p.id), `已删除自定义纸型「${p.name}」`);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100vh-2rem)] max-w-[560px] flex-col">
        <DialogHeader>
          <DialogTitle className="text-sm">自定义纸型</DialogTitle>
          <DialogDescription className="text-xs">
            激光 / 喷墨 / 241 针式都能登记任意尺寸的纸：这里只记「名字 + 宽 × 高」，设备中心登记打印机时在纸型下拉里选用。
            尺寸建好不改——改尺寸等于换一张纸，删了重建；改名不影响已登记的打印机与模板。
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto sm:grid-cols-2">
          <Label className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2">
            新建
            <div className="grid grid-cols-[1fr_7rem_7rem_auto] items-center gap-2">
              <Input
                aria-label="名称"
                value={name}
                maxLength={CUSTOM_PAPER_NAME_MAX}
                placeholder={`名称，如：收购磅单二联（≤${CUSTOM_PAPER_NAME_MAX} 字）`}
                onChange={(e) => setName(e.target.value)}
              />
              <Input
                aria-label="宽（mm）"
                type="number"
                inputMode="decimal"
                step={0.1}
                min={CUSTOM_PAPER_WIDTH_MM.min}
                max={CUSTOM_PAPER_WIDTH_MM.max}
                value={width}
                placeholder={`宽 ${CUSTOM_PAPER_WIDTH_MM.min}–${CUSTOM_PAPER_WIDTH_MM.max}`}
                className="tnum"
                onChange={(e) => setWidth(e.target.value)}
              />
              <Input
                aria-label="高（mm）"
                type="number"
                inputMode="decimal"
                step={0.1}
                min={CUSTOM_PAPER_HEIGHT_MM.min}
                max={CUSTOM_PAPER_HEIGHT_MM.max}
                value={height}
                placeholder={`高 ${CUSTOM_PAPER_HEIGHT_MM.min}–${CUSTOM_PAPER_HEIGHT_MM.max}`}
                className="tnum"
                onChange={(e) => setHeight(e.target.value)}
              />
              <Button size="sm" onClick={() => void add()} disabled={saving || loading}>
                <PlusIcon />
                登记
              </Button>
            </div>
            <span className="text-[11px] font-normal">单位 mm，可填一位小数（如 210 × 140、241 × 55.9）</span>
            {error && <span className="text-destructive">{error}</span>}
          </Label>

          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <span className="text-xs text-muted-foreground">已登记 {papers.length} 项</span>
            {loading ? (
              <p className="text-xs text-muted-foreground">正在读取…</p>
            ) : papers.length === 0 ? (
              <p className="text-xs text-muted-foreground">还没有自定义纸型。按上面的格式登记一张，设备中心的纸型下拉里就会出现它。</p>
            ) : (
              <ul className="divide-y rounded-md border">
                {papers.map((p) => {
                  const size = parseCustomPaper(p.id);
                  const inUse = usersOf(p.id);
                  const renamingThis = renaming?.id === p.id;
                  return (
                    <li key={p.id} className="flex flex-wrap items-center gap-2 px-2 py-1.5 text-xs">
                      {renamingThis ? (
                        <Input
                          aria-label="新名称"
                          value={renaming.name}
                          maxLength={CUSTOM_PAPER_NAME_MAX}
                          autoFocus
                          className="h-7 flex-1"
                          onChange={(e) => setRenaming({ id: p.id, name: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void rename();
                            if (e.key === "Escape") setRenaming(null);
                          }}
                        />
                      ) : (
                        <span className="flex-1">
                          <span className="text-sm">{p.name}</span>
                          <span className="tnum ml-2 text-muted-foreground">
                            {size ? `${size.widthMm} × ${size.heightMm} mm` : p.id}
                          </span>
                          {inUse.length > 0 && (
                            <span className="ml-2 text-muted-foreground">用于：{inUse.map((d) => d.name).join("、")}</span>
                          )}
                        </span>
                      )}
                      <div className="flex items-center gap-1">
                        {renamingThis ? (
                          <>
                            <Button size="xs" variant="outline" onClick={() => void rename()} disabled={saving}>
                              <CheckIcon />
                              保存
                            </Button>
                            <Button size="xs" variant="ghost" onClick={() => setRenaming(null)}>
                              取消
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button size="xs" variant="outline" title="改名" onClick={() => setRenaming({ id: p.id, name: p.name })}>
                              <PencilIcon />
                              改名
                            </Button>
                            <Button
                              size="xs"
                              variant={confirmDelete === p.id ? "destructive" : "ghost"}
                              title={confirmDelete === p.id ? `再点一次确认删除${inUse.length ? `（${inUse.length} 台打印机在用）` : ""}` : "删除"}
                              disabled={saving}
                              onClick={() => void remove(p)}
                            >
                              <Trash2Icon />
                              {confirmDelete === p.id ? "确认删除" : "删除"}
                            </Button>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
