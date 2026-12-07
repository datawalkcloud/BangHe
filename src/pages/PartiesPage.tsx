/**
 * 售粮人档案（05 §3 `/parties`）。
 *
 * 建档是收粮第一道闸门：证号重复即同一人，皮重档案决定下一车能不能快速过磅，
 * 所以这张列表把「上次皮重」和「挂账额度」直接摆在列表里，不用点进详情。
 *
 * 读卡建档走 CardScanDialog：弹窗开着就一直寻卡，读到卡才收工，不要求农户跟着按钮节奏重试。
 * 读到的仍是 useDeviceStore 里同一份"卡片身份"，与工作台共用；命中已有档案时只带出不覆盖，
 * 避免误改档案。
 *
 * 核验状态跟着证号来源走（01 §E11、03 `party.id_card_verified`）：读卡带进来且原样保存的证号
 * 记为「已核验」，手工录入的、以及读卡后又改动过证号的都是「未核验」，列表与详情据此亮牌。
 */
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightIcon, ContactIcon, PlusIcon, RotateCcwIcon, ScanLineIcon, Trash2Icon, UploadIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { Party } from "@/mock/types";
import type { PartyType } from "@/lib/constants";
import { PARTY_TYPE } from "@/lib/constants";
import { money, orDash, validateIdCard, weight } from "@/lib/format";
import { backfillPartyPhotoFromCard } from "@/lib/party-photo";
import { runningInTauri } from "@/lib/native";
import { useWarehouses } from "@/hooks/useLookups";
import { useDeviceStore } from "@/store/device";
import { actorId } from "@/store/session";
import { ALL, Choose } from "@/components/business/Choose";
import { CardScanDialog } from "@/components/business/CardScanDialog";
import { IdCardText } from "@/components/business/IdCardText";
import { PartyPortrait } from "@/components/business/PartyPortrait";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ToneBadge } from "@/components/business/badges";
import { WeightField } from "@/components/business/NumField";
import { PlateField } from "@/components/business/PlateField";
import { alnumKeys, digitKeys, KeypadInput } from "@/components/ui/keypad";
import { PAGE_CARD, CallOut, EmptyState, PageHeader } from "@/components/business/layout";
import { useQuickDetail } from "@/components/business/quickDetail";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

/** 表单态用「元 / 十进制」的人话单位，提交时才换算回分值与 0.1 kg */
interface PartyForm {
  id: number | null;
  name: string;
  party_type: PartyType;
  id_card_no: string;
  phone: string;
  address: string;
  bank_name: string;
  bank_account: string;
  /** 元，文本态，避免浮点中间值 */
  creditYuan: string;
  defaultWarehouseId: string;
  defaultVehicleNo: string;
  tare01kg: number | null;
  remark: string;
  active: boolean;
  /**
   * 核验来源凭证：本轮读卡带进来的那个证号（"" 表示没读过卡）。
   * 只活在表单里、不落库，保存时拿它和表单证号比一次，决定 `id_card_verified`。
   */
  read_card_no: string;
  /** 档案里**已经存着**的人像附件 id（渲染与"要不要清除"的判断都看它） */
  photo_attachment_id: number | null;
  /**
   * 等着挂到档案上的那张图：本机绝对路径 + 来源说明（进审计）。
   * 来自文件框，或来自读卡器本次落出的暂存文件。保存时才导成附件，所以表单里不预览。
   */
  pending_photo: { path: string; label: string } | null;
  /** 操作员点了「移除」：保存时把已有照片清掉（`pending_photo` 优先，两者不同时生效） */
  photo_cleared: boolean;
}

/**
 * 核验判定只有一条口径：表单里的证号与读卡带进来的证号逐字相等。
 * 读卡后又被手改过、或者压根是手录的，都回落到未核验——宁可让磅员重刷一次卡，
 * 也不能让一个没人核验证件号的档案顶着「已核验」去迎检（01 §E11）。
 */
function cardVerified(form: PartyForm): 0 | 1 {
  const read = form.read_card_no.trim().toUpperCase();
  return read !== "" && read === form.id_card_no.trim().toUpperCase() ? 1 : 0;
}

/**
 * 卡面照片 → 表单里"等着挂上去的那张图"。
 *
 * 读卡器把照片落在本机缓存里**本次读卡专属**的目录（04 §3.5），这里只带路径不带内容：
 * 真正留下来要等保存时由 `party_photo_set` 导成附件，否则一次读卡就在盘上留一张没人认领的人像。
 */
function photoFromCard(card: { photo_path: string | null }): PartyForm["pending_photo"] {
  return card.photo_path ? { path: card.photo_path, label: "读卡带入" } : null;
}

/** 只为把一长串路径缩成看得懂的文件名；判定格式/大小/能不能读都在后端，这里不参与任何决策。 */
function baseName(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).pop() ?? path;
}

function emptyForm(): PartyForm {
  return {
    id: null,
    name: "",
    party_type: "farmer",
    id_card_no: "",
    phone: "",
    address: "",
    bank_name: "",
    bank_account: "",
    creditYuan: "",
    defaultWarehouseId: ALL,
    defaultVehicleNo: "",
    tare01kg: null,
    remark: "",
    active: true,
    read_card_no: "",
    photo_attachment_id: null,
    pending_photo: null,
    photo_cleared: false,
  };
}

function formOf(p: Party): PartyForm {
  return {
    id: p.id,
    name: p.name,
    party_type: p.party_type,
    id_card_no: p.id_card_no,
    phone: p.phone,
    address: p.address,
    bank_name: p.bank_name ?? "",
    bank_account: p.bank_account ?? "",
    creditYuan: p.credit_limit_fen ? String(p.credit_limit_fen / 100) : "",
    defaultWarehouseId: p.default_warehouse_id == null ? ALL : String(p.default_warehouse_id),
    defaultVehicleNo: p.default_vehicle_no ?? "",
    tare01kg: p.last_tare_01kg,
    remark: p.remark ?? "",
    active: p.status === "active",
    // 已核验的档案把证号本身当作凭证带进来：改电话、改额度这类无关编辑不该把核验状态弄丢，
    // 但一改证号就对不上了，自动回落成未核验。未核验的留空，避免凭空升级。
    read_card_no: p.id_card_verified === 1 ? p.id_card_no : "",
    photo_attachment_id: p.photo_attachment_id ?? null,
    pending_photo: null,
    photo_cleared: false,
  };
}

/**
 * 「我要变更」的合并规则：把刚填的这张新档，就地改成撞上号的那张老档。
 *
 * 只覆盖**磅员真的填过**的字段（空着的一律沿用老档原值）。`party_type`、启用状态、默认仓房
 * 这三个一律不动——它们有表单默认值，分不清"没改"和"改成默认值"，宁可保留老档的。
 * 人像沿用本页既有口径（02 §F3.1「只补缺、不覆盖」）：老档已经有脸就不因这次误撞悄悄换脸。
 * 核验标记不另写一套：本轮读卡带进来的证号与合并后的证号逐字相等才认，
 * 换了证号自然回落成「未核验」（还是 `cardVerified` 那条口径）。
 */
function mergeIntoArchive(base: Party, typed: PartyForm): PartyForm {
  const f = formOf(base);
  /** 空串 / 全空白都算"没填"，交回老档的值 */
  const filled = (v: string) => (v.trim() === "" ? null : v.trim());
  const idCardNo = filled(typed.id_card_no) ?? f.id_card_no;
  const proof = filled(typed.read_card_no);
  return {
    ...f,
    name: filled(typed.name) ?? f.name,
    id_card_no: idCardNo,
    phone: filled(typed.phone) ?? f.phone,
    address: filled(typed.address) ?? f.address,
    bank_name: filled(typed.bank_name) ?? f.bank_name,
    bank_account: filled(typed.bank_account) ?? f.bank_account,
    creditYuan: filled(typed.creditYuan) ?? f.creditYuan,
    defaultVehicleNo: filled(typed.defaultVehicleNo) ?? f.defaultVehicleNo,
    tare01kg: typed.tare01kg ?? f.tare01kg,
    remark: filled(typed.remark) ?? f.remark,
    read_card_no: proof && proof.toUpperCase() === idCardNo.trim().toUpperCase() ? proof : f.read_card_no,
    pending_photo: f.photo_attachment_id == null ? typed.pending_photo : null,
    photo_cleared: false,
  };
}

/**
 * 撞号提示。老文案「请检索后修改原档案」等于把磅员赶出弹窗去列表里翻人，翻到还得重填一遍；
 * 新建时直接给「我要变更」，点一下就在当前弹窗里改成编辑那张档案。
 * 编辑中（`canAdopt` 为假）不给这个入口：从 A 档半路切到 B 档，等于悄悄丢掉手上这张 A 的改动。
 */
function DupAdoptHint({ text, canAdopt, onAdopt }: { text: string; canAdopt: boolean; onAdopt: () => void }) {
  if (!canAdopt) {
    return (
      <span className="text-xs text-destructive">
        {text}，请回到那张档案里修改，不要再建第二张。
      </span>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-destructive">
      {text}
      <Button type="button" variant="link" size="xs" className="h-auto p-0 text-xs" onClick={onAdopt}>
        我要变更
        <ArrowRightIcon />
      </Button>
      <span className="text-muted-foreground">改成编辑这张档案，已填内容会带过来。</span>
    </span>
  );
}

export function PartiesPage() {
  const queryClient = useQueryClient();
  const detailOpen = useQuickDetail((s) => s.open);
  const cardError = useDeviceStore((s) => s.reader.idcard.error);
  const lastCard = useDeviceStore((s) => s.reader.idcard.last);
  const { data: warehouses = [] } = useWarehouses();

  const [kw, setKw] = useState("");
  const [type, setType] = useState<PartyType | "all">("all");
  const [open, setOpen] = useState(false);
  /** 「读卡建档」的放卡监听弹窗：开着就一直寻卡，读到卡或被关掉才停 */
  const [scanOpen, setScanOpen] = useState(false);
  const [form, setForm] = useState<PartyForm>(emptyForm);
  /** 待确认的删除对象：确认弹窗与品种删除同一形状 */
  const [pendingDelete, setPendingDelete] = useState<Party | null>(null);

  const { data: rows = [], isPending } = useQuery({
    queryKey: ["parties", kw, type],
    queryFn: () => api.listParties(kw, type === "all" ? undefined : type),
  });
  const { data: all = [], isPending: allPending } = useQuery({ queryKey: ["parties", ""], queryFn: () => api.listParties("") });

  const patch = (p: Partial<PartyForm>) => setForm((f) => ({ ...f, ...p }));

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
    const pending = photoFromCard(lastCard);
    const hit = all.find((p) => p.id_card_no === lastCard.id_card_no);
    if (hit) {
      // 卡面证号与档案证号对上了，这一轮读卡就是替他做的实名核验：原先手录的档案顺手升级
      const upgrade = hit.id_card_verified !== 1;
      toast.info(`读卡命中已有档案「${hit.name}」`, {
        description: upgrade
          ? "卡面证号与档案一致，保存后档案将标记为「已核验」。"
          : "已在编辑框里带出该档案，可直接修改。",
      });
      setForm({ ...formOf(hit), read_card_no: lastCard.id_card_no });
      setOpen(true);
      /**
       * 缺照片就这一刷直接补掉，不挂成"待保存"等磅员点保存——他刷完卡通常以为已经好了，
       * 而读卡命中的档案多半只是顺手核一下，很可能根本不点保存，照片就一直空着。
       * 补写成功后再把表单那一格刷成已存照片，并清掉待存态，免得点保存又写第二遍。
       */
      if (hit.photo_attachment_id == null && lastCard.photo_path) {
        void backfillPartyPhotoFromCard(lastCard, hit, queryClient).then((saved) => {
          if (!saved) return;
          setForm((f) =>
            f.id === saved.id
              ? { ...f, photo_attachment_id: saved.photo_attachment_id, pending_photo: null, photo_cleared: false }
              : f,
          );
        });
      }
    } else {
      toast.success("读到新证号，已按卡片信息填好，确认后即可建档", {
        description: pending ? "身份证上的人像照片一并带出，保存后即为档案照片。" : undefined,
      });
      setForm({
        ...emptyForm(),
        name: lastCard.name,
        id_card_no: lastCard.id_card_no,
        address: lastCard.address,
        read_card_no: lastCard.id_card_no,
        pending_photo: pending,
      });
      setOpen(true);
    }
    /**
     * 带出/预填都已完成，这一刷就地清掉：`last` 是跨页面共享的读卡缓存，不清的话
     * 关掉编辑框（没保存）再进本页，挂载时同一张旧卡会被当成刚读到的卡，凭空再弹一次。
     */
    useDeviceStore.getState().reader.idcard.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastCard, allPending]);

  /** 选一张本地图当人像：插件只给路径，格式与大小由后端导入时判（与备份导入同一口径）。 */
  async function pickPhoto() {
    if (!runningInTauri()) {
      // 浏览器预览没有文件系统，给个假路径让表单流照样跑得通（mock 的写图只看路径空不空）
      patch({ pending_photo: { path: "演示：农户人像.jpg", label: "手工上传" }, photo_cleared: false });
      return;
    }
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({
        title: "选择人像照片",
        multiple: false,
        filters: [{ name: "图片", extensions: ["jpg", "jpeg", "png", "bmp"] }],
      });
      if (typeof picked !== "string") return; // 站长按了取消
      setForm((f) => ({ ...f, pending_photo: { path: picked, label: "手工上传" }, photo_cleared: false }));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "打开文件选择框失败");
    }
  }

  const save = useMutation({
    mutationFn: async () => {
      const yuan = Number(form.creditYuan) || 0;
      const p = await api.saveParty({
        id: form.id ?? undefined,
        operator_id: actorId(),
        name: form.name.trim(),
        party_type: form.party_type,
        id_card_no: form.id_card_no.trim().toUpperCase(),
        phone: form.phone.trim(),
        address: form.address.trim(),
        bank_name: form.bank_name.trim() || null,
        bank_account: form.bank_account.trim() || null,
        credit_limit_fen: Math.round(yuan * 100),
        default_warehouse_id: form.defaultWarehouseId === ALL ? null : Number(form.defaultWarehouseId),
        default_vehicle_no: form.defaultVehicleNo.trim() || null,
        last_tare_01kg: form.tare01kg,
        remark: form.remark.trim() || null,
        status: form.active ? "active" : "disabled",
        // 读卡带入且没改过证号才算核验过；真库与 mock 都认这个值（03 §9.6 id_card_verified）
        id_card_verified: cardVerified(form),
      });
      /**
       * 照片是档案落成之后的**独立一步**（`party_photo_set`，空串＝清除）：一张读不到、
       * 超标或格式不对的图，绝不能回头把已经成立的建档/修改抹掉——与过磅抓拍同一条判断。
       */
      const photo = form.pending_photo
        ? { path: form.pending_photo.path, label: form.pending_photo.label }
        : form.photo_cleared
          ? { path: "", label: null as string | null }
          : null;
      if (!photo) return { p, photoError: null as string | null };
      try {
        await api.setPartyPhoto({
          party_id: p.id,
          source_path: photo.path,
          operator_id: actorId(),
          source_label: photo.label,
        });
        void queryClient.invalidateQueries({ queryKey: ["party-photo", p.id] });
        return { p, photoError: null as string | null };
      } catch (e) {
        return { p, photoError: e instanceof Error ? e.message : String(e) };
      }
    },
    onSuccess: ({ p, photoError }) => {
      toast.success(
        form.id == null
          ? `已建档：${p.name}（${p.code}）${p.id_card_no ? ` · ${p.id_card_verified === 1 ? "已核验" : "未核验"}` : ""}`
          : `档案已更新：${p.name}`,
      );
      if (photoError) {
        toast.error(`照片没存上：${photoError}`, {
          description: "档案本身已保存。重新打开这张档案，再点一次「上传照片」即可。",
        });
      } else if (form.pending_photo) {
        toast.success(form.pending_photo.label === "读卡带入" ? "已把身份证上的人像照片存入档案" : "人像照片已存入档案");
      } else if (form.photo_cleared) {
        toast.info("已移除档案人像照片");
      }
      setOpen(false);
      useDeviceStore.getState().reader.idcard.clear();
      void queryClient.invalidateQueries({ queryKey: ["parties"] });
      void queryClient.invalidateQueries({ queryKey: ["party", p.id] });
      void queryClient.invalidateQueries({ queryKey: ["audits"] });
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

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
   * 自然人走 GB 11643 校验位；企业与合作社拿的是统一社会信用代码，
   * 校验规则不同（那是另一套模 31 校验），首版只校长度与字符集。
   */
  const isOrg = form.party_type === "cooperative" || form.party_type === "company";
  const code = form.id_card_no.trim().toUpperCase();
  const idOk = code === "" ? false : isOrg ? /^[0-9A-Z]{18}$/.test(code) : validateIdCard(code);
  /** 提示用：按当前表单状态，保存后这张档案会不会是「已核验」 */
  const verifiedByCard = cardVerified(form) === 1;
  // 校验错误按字段归位：红框 + 紧贴控件的红字直接标在出错的表单项上，不在弹窗底部聚合清单
  // 手机号一人一号（`uk_party_phone`）：比对形状与真库一致，去空白与 `-`
  const phoneKey = form.phone.replace(/[\s-]/g, "");
  const nameErr = !form.name.trim() ? "姓名必填" : "";
  // 证号与电话至少填一个：只留电话也建得了档（02 §F3.1），两样都空的档案事后认不出是谁
  const pairErr = !code && !phoneKey ? (isOrg ? "统一社会信用代码与手机号至少填一个" : "身份证号与手机号至少填一个") : "";
  const idFormatErr = code && !idOk ? (isOrg ? "应为 18 位数字/大写字母" : "校验位不通过，请核对") : "";
  /**
   * 撞号不再只回一句红字，而是**端出撞上的那张档案**：拿着它才能给「我要变更」。
   * 判定口径不变（`uk_party_phone` / 证号唯一索引，排除正在编辑的这张自己）。
   */
  const idDup = code && idOk ? all.find((p) => p.id_card_no.toUpperCase() === code && p.id !== form.id) : undefined;
  const phoneDup = phoneKey
    ? all.find((p) => p.id !== form.id && p.phone.replace(/[\s-]/g, "") === phoneKey)
    : undefined;
  const creditErr = form.creditYuan !== "" && !(Number(form.creditYuan) >= 0) ? "挂账额度不能为负" : "";
  const hasErr = !!(nameErr || pairErr || idFormatErr || idDup || phoneDup || creditErr);

  /** 点「我要变更」：表单就地变成那张档案的编辑态，合并规则见 `mergeIntoArchive` */
  function adoptParty(target: Party) {
    setForm(mergeIntoArchive(target, form));
    toast.info(`已改成变更档案「${target.name}（${target.code}）」`, {
      description: "已填内容带过来了，没填的沿用原档案。确认无误点「保存修改」。",
    });
  }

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
                setForm(formOf(p));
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
    [detailOpen],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="售粮人档案"
        description={`共 ${all.length} 份档案 · 停用后不可再制单，但历史磅单不受影响`}
        actions={
          <>
            <Button size="sm" variant="outline" onClick={() => setScanOpen(true)}>
              <ScanLineIcon />
              读卡建档
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setForm(emptyForm());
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
                      setForm(emptyForm());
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

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-[680px]">
          <DialogHeader>
            <DialogTitle className="text-sm">{form.id == null ? "新增售粮人档案" : `修改档案 ${form.name}`}</DialogTitle>
            <DialogDescription className="text-xs">
              同一个证号只建一份档案，重复建档会让一个人出现两个余额。
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            {/* 人像照片（选填）。放在最上面是因为它是这张表单里唯一"看一眼就知道对不对"的字段：
                磅员建完档顺手确认一下"这就是刚才那张脸"，比核对 18 位证号快得多。 */}
            <div className="sm:col-span-2 flex items-start gap-3 border bg-muted/20 p-2.5">
              {form.pending_photo ? (
                <div className="grid h-[118px] w-[96px] shrink-0 place-items-center border border-dashed border-primary/60 bg-primary/5 px-1 text-center">
                  <span className="text-[10px] leading-tight text-primary">待保存<br />（保存后可预览）</span>
                </div>
              ) : (
                <PartyPortrait
                  partyId={form.id}
                  hasPhoto={!form.photo_cleared && form.photo_attachment_id != null}
                  size="md"
                />
              )}
              <div className="flex min-w-0 flex-col gap-1.5">
                <span className="text-xs font-medium">人像照片（选填）</span>
                <p className="text-xs text-muted-foreground">
                  {form.pending_photo
                    ? `${form.pending_photo.label}：${baseName(form.pending_photo.path)}`
                    : form.photo_cleared
                      ? "已标记移除，保存后这张档案不再保留照片。"
                      : "读卡建档会自动带出身份证照片，也可本地上传 JPG / PNG / BMP。不传不影响建档。"}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" onClick={() => void pickPhoto()}>
                    <UploadIcon />
                    {form.photo_attachment_id != null || form.pending_photo ? "换一张" : "上传照片"}
                  </Button>
                  {form.pending_photo ? (
                    <Button size="sm" variant="ghost" onClick={() => patch({ pending_photo: null })}>
                      <Trash2Icon />
                      取消这张
                    </Button>
                  ) : (
                    form.photo_attachment_id != null &&
                    !form.photo_cleared && (
                      <Button size="sm" variant="ghost" onClick={() => patch({ photo_cleared: true })}>
                        <Trash2Icon />
                        移除照片
                      </Button>
                    )
                  )}
                </div>
              </div>
            </div>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              姓名 / 单位名称 *
              <Input value={form.name} onChange={(e) => patch({ name: e.target.value })} aria-invalid={nameErr ? true : undefined} className="text-sm" />
              {nameErr && <span className="text-destructive">{nameErr}</span>}
            </Label>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              身份类型
              <Choose
                aria-label="身份类型"
                value={form.party_type}
                onChange={(v) => patch({ party_type: v as PartyType })}
                options={(Object.keys(PARTY_TYPE) as PartyType[]).map((k) => ({ value: k, label: PARTY_TYPE[k] }))}
              />
            </Label>
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>{isOrg ? "统一社会信用代码" : "身份证号"}</span>
              <KeypadInput
                aria-label={isOrg ? "统一社会信用代码" : "身份证号"}
                aria-invalid={idFormatErr || idDup || (code === "" && pairErr) ? true : undefined}
                value={form.id_card_no}
                onChangeValue={(v) => patch({ id_card_no: v.toUpperCase() })}
                keys={isOrg ? alnumKeys() : digitKeys({ extra: ["X"] })}
                columns={isOrg ? 9 : 6}
                maxLength={18}
                toggleLabel={isOrg ? "键盘" : "数字"}
                inputMode={isOrg ? "text" : "numeric"}
                autoComplete="off"
                placeholder={isOrg ? "18 位代码" : "18 位，末位可为 X"}
                inputClassName="tnum text-sm"
              />
              {code !== "" && (
                <span className={idOk ? "text-xs text-success" : "text-xs text-destructive"}>
                  {idOk ? "格式正确" : idFormatErr}
                </span>
              )}
              {idDup && (
                <DupAdoptHint
                  text={`这个证号已经登记在「${idDup.name}（${idDup.code}）」名下`}
                  canAdopt={form.id == null}
                  onAdopt={() => adoptParty(idDup)}
                />
              )}
              {code === "" && pairErr && <span className="text-xs text-destructive">{pairErr}</span>}
              {code !== "" && idOk && !idDup && (
                <span className="text-xs text-muted-foreground">
                  {verifiedByCard
                    ? "证号读卡带入 · 保存后标记「已核验」"
                    : "证号手工录入 · 保存后为「未核验」，放卡刷一次即可核验"}
                </span>
              )}
            </div>
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>联系电话（与证件号至少填一个）</span>
              <KeypadInput
                aria-label="联系电话"
                aria-invalid={phoneDup || (code === "" && pairErr) ? true : undefined}
                value={form.phone}
                onChangeValue={(v) => patch({ phone: v.replace(/[^\d\s-]/g, "") })}
                keys={digitKeys()}
                columns={6}
                maxLength={20}
                toggleLabel="数字"
                inputMode="tel"
                autoComplete="off"
                inputClassName="tnum text-sm"
              />
              {phoneDup && (
                <DupAdoptHint
                  text={`这个手机号已经登记在「${phoneDup.name}（${phoneDup.code}）」名下`}
                  canAdopt={form.id == null}
                  onAdopt={() => adoptParty(phoneDup)}
                />
              )}
              {code === "" && pairErr && <span className="text-xs text-destructive">{pairErr}</span>}
            </div>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2">
              住址（写入磅单与台账，迎检必填）
              <Input value={form.address} onChange={(e) => patch({ address: e.target.value })} className="text-sm" />
            </Label>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              开户行
              <Input value={form.bank_name} onChange={(e) => patch({ bank_name: e.target.value })} className="text-sm" />
            </Label>
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>银行账号</span>
              <KeypadInput
                aria-label="银行账号"
                value={form.bank_account}
                onChangeValue={(v) => patch({ bank_account: v.replace(/[^\d]/g, "") })}
                keys={digitKeys()}
                columns={6}
                maxLength={32}
                toggleLabel="数字"
                inputMode="numeric"
                autoComplete="off"
                inputClassName="tnum text-sm"
              />
            </div>
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>挂账额度（元）</span>
              <KeypadInput
                aria-label="挂账额度"
                aria-invalid={creditErr ? true : undefined}
                value={form.creditYuan}
                onChangeValue={(v) => patch({ creditYuan: v })}
                keys={digitKeys({ decimalPoint: true })}
                columns={6}
                maxLength={12}
                toggleLabel="数字"
                inputMode="decimal"
                autoComplete="off"
                placeholder="0 表示不允许挂账"
                inputClassName="tnum text-sm"
              />
              {creditErr && <span className="text-xs text-destructive">{creditErr}</span>}
            </div>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              默认进仓房
              <Choose
                aria-label="默认仓房"
                value={form.defaultWarehouseId}
                onChange={(v) => patch({ defaultWarehouseId: v })}
                options={[
                  { value: ALL, label: "不预设" },
                  ...warehouses.map((w) => ({ value: String(w.id), label: `${w.name}（${w.code}）` })),
                ]}
              />
            </Label>
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>默认车牌</span>
              <PlateField
                aria-label="默认车牌"
                value={form.defaultVehicleNo}
                onChange={(v) => patch({ defaultVehicleNo: v })}
                inputClassName="tnum text-sm"
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">参考皮重</span>
              <WeightField label="" keypad value01kg={form.tare01kg} onChange={(v) => patch({ tare01kg: v })} hint="仅供皮重比对" />
            </div>
            <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
              <Switch checked={form.active} onCheckedChange={(v) => patch({ active: v === true })} aria-label="档案启用" />
              档案启用（停用后不能再用此人制单）
            </Label>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2">
              备注
              <Textarea rows={2} value={form.remark} onChange={(e) => patch({ remark: e.target.value })} className="text-sm" />
            </Label>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button
              onClick={() => save.mutate()}
              disabled={hasErr || save.isPending}
            >
              <ContactIcon />
              {save.isPending ? "保存中…" : form.id == null ? "建档" : "保存修改"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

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
          setForm(emptyForm());
          setOpen(true);
        }}
      />
    </div>
  );
}
