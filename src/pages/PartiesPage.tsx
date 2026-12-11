/**
 * 售粮人档案（05 §3 `/parties`）。
 *
 * 建档是收粮第一道闸门：证号重复即同一人，皮重档案决定下一车能不能快速过磅，
 * 所以这张列表把「上次皮重」和「挂账额度」直接摆在列表里，不用点进详情。
 *
 * 表单本体收在 `business/PartyFormDialog`（与磅房作业的就地建档同一张框），本页只管
 * 列表、删除与页面级「读卡建档」那条流：弹窗开着就一直寻卡，读到卡才收工，
 * 不要求农户跟着按钮节奏重试。读到的仍是 useDeviceStore 里同一份"卡片身份"，
 * 与工作台共用；命中已有档案时只带出不覆盖，避免误改档案。
 *
 * 核验状态跟着证号来源走（01 §E11、03 `party.id_card_verified`）：读卡带进来且原样保存的证号
 * 记为「已核验」，手工录入的、以及读卡后又改动过证号的都是「未核验」，列表与详情据此亮牌。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCardIcon, PlusIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { Party } from "@/mock/types";
import type { PartyType } from "@/lib/constants";
import { PARTY_TYPE } from "@/lib/constants";
import { money, orDash, weight } from "@/lib/format";
import { backfillPartyPhotoFromCard } from "@/lib/party-photo";
import { useDeviceStore } from "@/store/device";
import { actorId } from "@/store/session";
import { Choose } from "@/components/business/Choose";
import { CardScanDialog } from "@/components/business/CardScanDialog";
import {
  PartyFormDialog, emptyForm, formFromCard, formOf,
  type PartyFormDialogApi, type PartyForm,
} from "@/components/business/PartyFormDialog";
import { IdCardText } from "@/components/business/IdCardText";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ToneBadge } from "@/components/business/badges";
import { PAGE_CARD, CallOut, EmptyState, PageHeader } from "@/components/business/layout";
import { useQuickDetail } from "@/components/business/quickDetail";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { usePartyColumnsPref } from "@/hooks/usePartyColumnsPref";
import { useCustomFields, useCustomFieldValueRows } from "@/hooks/useLookups";
import { formatCustomFieldValue } from "@/lib/custom-fields";

export function PartiesPage() {
  const queryClient = useQueryClient();
  const detailOpen = useQuickDetail((s) => s.open);
  const cardError = useDeviceStore((s) => s.reader.idcard.error);
  const lastCard = useDeviceStore((s) => s.reader.idcard.last);
  /** 站长自建的档案字段与已填值（03 §9.31）：列表默认不铺这些列，勾选后才加进来 */
  const { data: customFields = [] } = useCustomFields("party");
  const { data: fieldValueRows = [] } = useCustomFieldValueRows("party");
  const { shown: shownFieldIds, toggle: toggleShownField } = usePartyColumnsPref();
  const [kw, setKw] = useState("");
  const [type, setType] = useState<PartyType | "all">("all");
  const [open, setOpen] = useState(false);
  /** 「读卡建档」的放卡监听弹窗：开着就一直寻卡，读到卡或被关掉才停 */
  const [scanOpen, setScanOpen] = useState(false);
  /** 表单弹窗的种子：编辑按钮 / 读卡副作用在开框前把要铺的内容放进这里 */
  const [seed, setSeed] = useState<PartyForm>(emptyForm);
  /** 框内表单的句柄：读卡命中档案当场补写人像落库后，刷新表单那一格要用 */
  const formApi = useRef<PartyFormDialogApi | null>(null);
  /** 待确认的删除对象：确认弹窗与品种删除同一形状 */
  const [pendingDelete, setPendingDelete] = useState<Party | null>(null);

  const { data: rows = [], isPending } = useQuery({
    queryKey: ["parties", kw, type],
    queryFn: () => api.listParties(kw, type === "all" ? undefined : type),
  });
  const { data: all = [], isPending: allPending } = useQuery({ queryKey: ["parties", ""], queryFn: () => api.listParties("") });

  /**
   * 读卡命中已有档案就给"去改"的入口，命中新证号就直接铺进新建表单。
   *
   * 人像照片**只补缺、不覆盖**（与本页"卡面信息只带出不覆盖"同一条口径）：档案里已经存着
   * 一张照片时，再刷一次卡不该悄悄把农户换脸——要换得由人自己点「换一张」并保存。
   * 档案没有照片时就**当场补上**（判据与写入都收在 `lib/party-photo`，三处读卡入口同一份）。
   */
  useEffect(() => {
    // 档案列表还没到手就先别认人：此刻 find 必然落空，会把老档案当成新证号铺一张建档表单
    if (!lastCard || allPending) return;
    const hit = all.find((p) => p.id_card_no === lastCard.id_card_no);
    if (hit) {
      // 卡面证号与档案证号对上了，这一轮读卡就是替他做的实名核验：原先手录的档案顺手升级
      const upgrade = hit.id_card_verified !== 1;
      toast.info(`读卡命中已有档案「${hit.name}」`, {
        description: upgrade
          ? "卡面证号与档案一致，保存后档案将标记为「已核验」。"
          : "已在编辑框里带出该档案，可直接修改。",
      });
      setSeed({ ...formOf(hit), read_card_no: lastCard.id_card_no });
      setOpen(true);
      /**
       * 缺照片就这一刷直接补掉，不挂成"待保存"等磅员点保存——他刷完卡通常以为已经好了，
       * 而读卡命中的档案多半只是顺手核一下，很可能根本不点保存，照片就一直空着。
       * 补写成功后再把表单那一格刷成已存照片，并清掉待存态，免得点保存又写第二遍。
       */
      if (hit.photo_attachment_id == null && lastCard.photo_path) {
        void backfillPartyPhotoFromCard(lastCard, hit, queryClient).then((saved) => {
          if (!saved) return;
          formApi.current?.patch((f) =>
            f.id === saved.id
              ? { ...f, photo_attachment_id: saved.photo_attachment_id, pending_photo: null, photo_cleared: false }
              : f,
          );
        });
      }
    } else {
      toast.success("读到新证号，已按卡片信息填好，确认后即可建档", {
        description: lastCard.photo_path ? "身份证上的人像照片一并带出，保存后即为档案照片。" : undefined,
      });
      setSeed(formFromCard(lastCard));
      setOpen(true);
    }
    /**
     * 带出/预填都已完成，这一刷就地清掉：`last` 是跨页面共享的读卡缓存，不清的话
     * 关掉编辑框（没保存）再进本页，挂载时同一张旧卡会被当成刚读到的卡，凭空再弹一次。
     */
    useDeviceStore.getState().reader.idcard.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastCard, allPending]);

  /** 删除走真库 `party_delete` 软删：有历史单据的档案由服务端拒删并点明引用数，前端只转述 */
  const del = useMutation({
    mutationFn: (id: number) => api.deleteParty({ party_id: id, operator_id: actorId() }),
    onSuccess: (p) => {
      toast.success(`已删除档案：${p.name}（${p.code}）`);
      setPendingDelete(null);
      void queryClient.invalidateQueries({ queryKey: ["parties"] });
      void queryClient.invalidateQueries({ queryKey: ["party", p.id] });
      void queryClient.invalidateQueries({ queryKey: ["audits"] });
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  /**
   * `party_id → field_id → 值`。值本身已经随 `listParties` 带在每行上（`p.custom_fields`），
   * 这里只是把勾选的那几列转成可索引的形状——档案量级下重算一次比每格 find 一趟划算。
   */
  const valueIndex = useMemo(() => {
    void fieldValueRows; // 值表变动（停用字段被别的档案清过）靠这份缓存的失效信号触发重算
    const m = new Map<number, Map<number, string>>();
    for (const p of rows) {
      const one = new Map<number, string>();
      for (const v of p.custom_fields ?? []) one.set(v.field_id, v.value_text);
      m.set(p.id, one);
    }
    return m;
  }, [rows, fieldValueRows]);

  /** 勾中的字段按维护页的 sort_order 排，列顺序与表单里那一屏一致 */
  const shownFields = useMemo(
    () => customFields.filter((f) => shownFieldIds.includes(f.id)).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id),
    [customFields, shownFieldIds],
  );

  const columns = useMemo<Column<Party>[]>(
    () => [
      { key: "code", header: "档案编码", cell: (p) => <span className="tnum text-muted-foreground">{p.code}</span>, sortValue: (p) => p.code },
      {
        key: "name",
        header: "姓名/单位",
        cell: (p) => (
          <span className="flex items-center gap-1.5">
            <span className="font-medium">{p.name}</span>
            {p.status === "disabled" && <ToneBadge tone="neutral">停用</ToneBadge>}
          </span>
        ),
        sortValue: (p) => p.name,
      },
      { key: "party_type", header: "身份", cell: (p) => PARTY_TYPE[p.party_type] },
      {
        key: "id_card_no",
        header: "证件号",
        cell: (p) => (
          <span className="flex items-center gap-1.5">
            <IdCardText value={p.id_card_no} partyId={p.id} className="tnum" />
            {/* 没采集证号的档案不亮角标：只留电话建档是正常状态，不是「核验没通过」 */}
            {p.id_card_no &&
              (p.id_card_verified === 1 ? (
                <span className="text-[11px] text-muted-foreground">已核验</span>
              ) : (
                <span className="text-[11px] text-warning">未核验</span>
              ))}
          </span>
        ),
      },
      { key: "phone", header: "电话", cell: (p) => <span className="tnum">{orDash(p.phone)}</span> },
      { key: "address", header: "住址", cell: (p) => <span className="block max-w-[16rem] truncate">{orDash(p.address)}</span> },
      {
        key: "tare",
        header: "上次皮重",
        align: "right",
        cell: (p) => <span className="tnum">{p.last_tare_01kg == null ? "—" : weight(p.last_tare_01kg)}</span>,
        sortValue: (p) => p.last_tare_01kg,
      },
      { key: "vehicle", header: "默认车牌", cell: (p) => <span className="tnum">{orDash(p.default_vehicle_no)}</span> },
      {
        key: "credit",
        header: "挂账额度",
        align: "right",
        cell: (p) => <span className="tnum">{p.credit_limit_fen ? money(p.credit_limit_fen) : "—"}</span>,
        sortValue: (p) => p.credit_limit_fen,
      },
      { key: "account", header: "结算账户", cell: (p) => <span className="tnum text-xs">{orDash(p.bank_account)}</span> },
      // 勾选出来的自定义字段列（03 §9.31）。没填的格子显式给「—」而不是空着：
      // 空着看起来像"这列没数据"，而「—」说的是"这张档案确实没填这一格"
      ...shownFields.map<Column<Party>>((f) => ({
        key: `cf-${f.id}`,
        header: f.label,
        cell: (p) => {
          const text = formatCustomFieldValue(f, valueIndex.get(p.id)?.get(f.id));
          return <span className="block max-w-[12rem] truncate">{text === "" ? "—" : text}</span>;
        },
        sortValue: (p) => formatCustomFieldValue(f, valueIndex.get(p.id)?.get(f.id)),
      })),
      {
        key: "__actions",
        header: "操作",
        align: "right",
        cell: (p) => (
          <span className="flex items-center justify-end gap-1">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-xs"
              onClick={(e) => {
                e.stopPropagation();
                setSeed(formOf(p));
                setOpen(true);
              }}
            >
              编辑
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-xs"
              onClick={(e) => {
                e.stopPropagation();
                detailOpen("party", p.id);
              }}
            >
              详情
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-destructive hover:text-destructive"
              onClick={(e) => {
                e.stopPropagation();
                setPendingDelete(p);
              }}
            >
              <Trash2Icon /> 删除
            </Button>
          </span>
        ),
      },
    ],
    [detailOpen, shownFields, valueIndex],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="售粮人档案"
        description={`共 ${all.length} 份档案 · 停用后不可再制单，但历史磅单不受影响`}
        actions={
          <>
            <Button size="sm" variant="outline" onClick={() => setScanOpen(true)}>
              <CreditCardIcon />
              刷身份证建档
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setSeed(emptyForm());
                setOpen(true);
              }}
            >
              <PlusIcon />
              新增档案
            </Button>
          </>
        }
      />

      <div className={PAGE_CARD}>
        <div className="flex flex-col gap-3">
          {cardError && (
            <CallOut tone="warning" title="身份证阅读器不可用">
              {cardError}。仍可手工录入档案。
            </CallOut>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              身份类型
              <Choose
                aria-label="身份类型"
                className="w-32"
                value={type}
                onChange={(v) => setType(v as PartyType | "all")}
                options={[
                  { value: "all", label: "全部" },
                  ...(Object.keys(PARTY_TYPE) as PartyType[]).map((k) => ({ value: k, label: PARTY_TYPE[k] })),
                ]}
              />
            </Label>
            <Label className="flex min-w-[16rem] flex-1 flex-col gap-1 text-xs text-muted-foreground">
              关键字
              <Input
                value={kw}
                onChange={(e) => setKw(e.target.value)}
                placeholder="姓名 / 证号 / 电话 / 编码"
                className="h-8 text-sm"
              />
            </Label>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setKw("");
                setType("all");
              }}
            >
              <RotateCcwIcon />
              清空条件
            </Button>
          </div>

          {/*
            把哪些自定义字段铺成列（03 §9.31）。默认一列都不加：这张表本来已经十列，
            没人勾之前就把它撑宽是添乱。选择记在人自己的界面偏好里（与工作台布局同一条路子），
            磅员勾村组、出纳勾面积，互不干扰。
          */}
          {customFields.some((f) => f.is_active === 1) && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
              <span className="shrink-0">列表显示字段</span>
              {customFields
                .filter((f) => f.is_active === 1)
                .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
                .map((f) => (
                  <Label key={f.id} className="flex items-center gap-1.5 font-normal">
                    <Checkbox
                      checked={shownFieldIds.includes(f.id)}
                      onCheckedChange={() => toggleShownField(f.id)}
                      aria-label={`列表显示「${f.label}」`}
                    />
                    {f.label}
                  </Label>
                ))}
              <span className="text-[11px]">
                关键字那一格也能按这些字段的值找人
              </span>
            </div>
          )}

          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(p) => p.id}
            loading={isPending}
            rowHref={(p) => `/parties/${p.id}`}
            rowClassName={(p) => (p.status === "disabled" ? "text-muted-foreground" : undefined)}
            empty={
              <EmptyState
                title="没有匹配的售粮人档案"
                description="新农户第一次来售粮需要先建档。"
                action={
                  <Button
                    size="sm"
                    onClick={() => {
                      setSeed(emptyForm());
                      setOpen(true);
                    }}
                  >
                    新增档案
                  </Button>
                }
              />
            }
            toolbar={<span className="text-xs text-muted-foreground">末列「详情」在本页右侧弹出完整档案，Ctrl+点击可在新窗口并排对档。</span>}
          />
        </div>
      </div>

      {/* 建档 / 改档表单：与磅房作业的就地新建共用同一张框（business/PartyFormDialog） */}
      <PartyFormDialog
        open={open}
        onOpenChange={setOpen}
        initial={seed}
        parties={all}
        apiRef={formApi}
      />

      <Dialog
        open={pendingDelete !== null}
        onOpenChange={(v) => {
          if (!v) setPendingDelete(null);
        }}
      >
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">删除档案</DialogTitle>
            <DialogDescription className="text-xs">
              将从售粮人档案中移除
              {pendingDelete ? <span className="font-medium"> {pendingDelete.name} · {pendingDelete.code}</span> : null}
              。已被磅单、出库单或结算单引用过的档案不可删除，只能「停用」；历史磅单永不因删档而改动。此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={del.isPending}
              onClick={() => pendingDelete && del.mutate(pendingDelete.id)}
            >
              {del.isPending ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CardScanDialog
        open={scanOpen}
        onOpenChange={setScanOpen}
        onManualEntry={() => {
          setSeed(emptyForm());
          setOpen(true);
        }}
      />
    </div>
  );
}
