/**
 * 售粮人档案表单弹窗——全站唯一的建档/改档表单（02 §F3.1 / 05 §3 /parties）。
 *
 * 「农户与单位」页面的完整建档表单与「磅房作业」的就地新建档案原本是两张各写各的框，
 * 字段口径却不一致（快捷框缺银行、挂账、默认仓房等），磅员在工作台建出来的档案
 * 天生比别人少一截，事后都要去档案页补。这里收成一张：字段全集、校验口径、核验判定、
 * 撞号「我要变更」、框内「刷身份证」全部只有这一份，两处只差文案与可选类型范围：
 *  - 档案页（`PartiesPage`）：五类身份全放开，建档/编辑共用，保存后留在列表；
 *  - 工作台（`IdentityPanel`）：只给自然人三类（读卡读不出单位），保存即选为本单售粮人。
 *
 * 表单状态在框内自持，开框时按 `initial` 重铺；调用方需要就地微调（如读卡命中的
 * 人像当场补写落库后刷新表单那一格）时拿 `apiRef.current.patch`。
 *
 * 两条核验/占用口径与全站一致，不做第二套规则：
 *  - **核验标记**：本轮读卡带进来的证号与保存时的证号逐字相等才写 1（01 §E11）；
 *    手改证号自动回落「未核验」。
 *  - **证号 / 手机号占用**：一人一档一号，撞上时端出那张档案给「我要变更」，
 *    重复建档会让一个人出现两个余额。
 */
import { useEffect, useState } from "react";
import { ArrowRightIcon, ContactIcon, CreditCardIcon, FileSignatureIcon, Trash2Icon, UploadIcon } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { Party } from "@/mock/types";
import type { PartyType } from "@/lib/constants";
import { PARTY_TYPE } from "@/lib/constants";
import { validateIdCard } from "@/lib/format";
import { runningInTauri } from "@/lib/native";
import { actorId, useSession } from "@/store/session";
import type { IdCardResult } from "@/store/device";
import { CardScanDialog } from "@/components/business/CardScanDialog";
import { ContractDialog } from "@/components/business/DisbursementContractDialog";
import { ALL, Choose } from "@/components/business/Choose";
import { FilterChoose } from "@/components/business/FilterChoose";
import {
  CustomFieldBlock,
  fieldValuesOf,
  missingRequiredFields,
  submitFieldValues,
  type CustomFieldValues,
} from "@/components/business/CustomFieldControl";
import { PartyPortrait } from "@/components/business/PartyPortrait";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { KeypadInput, alnumKeys, digitKeys } from "@/components/ui/keypad";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { WeightField } from "@/components/business/NumField";
import { PlateField } from "@/components/business/PlateField";
import { useAgencyMethodOptions, useBankTree, useWarehouses, useVisibleCustomFields } from "@/hooks/useLookups";

/** 表单态用「元 / 十进制」的人话单位，提交时才换算回分值与 0.1 kg */
export interface PartyForm {
  id: number | null;
  name: string;
  party_type: PartyType;
  id_card_no: string;
  phone: string;
  address: string;
  bank_name: string;
  bank_account: string;
  bank_account_name: string;
  /** 默认代收方式稳定码（注册表 kind='agency'）；空串＝直付本人 */
  default_agency_method_code: string;
  /** 元，文本态，避免浮点中间值 */
  creditYuan: string;
  defaultWarehouseId: string;
  defaultVehicleNo: string;
  tare01kg: number | null;
  remark: string;
  active: boolean;
  /**
   * 自定义字段（03 §9.31）的值：`field_id → 那格文本`。
   *
   * 只装**当前身份可见**的那些字段（`useVisibleCustomFields` 筛出来的），切换身份时
   * 已填的值留在对象里不删——否则磅员手滑点错一下类型，整屏填过的东西就没了。
   * 提交时按当时的可见集交出去（含空串＝清空那一格），不可见的字段后端一律不动。
   */
  custom: CustomFieldValues;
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
export function photoFromCard(card: { photo_path: string | null }): PartyForm["pending_photo"] {
  return card.photo_path ? { path: card.photo_path, label: "读卡带入" } : null;
}

/** 只为把一长串路径缩成看得懂的文件名；判定格式/大小/能不能读都在后端，这里不参与任何决策。 */
function baseName(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).pop() ?? path;
}

export function emptyForm(): PartyForm {
  return {
    id: null,
    name: "",
    party_type: "farmer",
    id_card_no: "",
    phone: "",
    address: "",
    bank_name: "",
    bank_account: "",
    bank_account_name: "",
    default_agency_method_code: "",
    creditYuan: "",
    defaultWarehouseId: ALL,
    defaultVehicleNo: "",
    tare01kg: null,
    remark: "",
    active: true,
    custom: {},
    read_card_no: "",
    photo_attachment_id: null,
    pending_photo: null,
    photo_cleared: false,
  };
}

export function formOf(p: Party): PartyForm {
  return {
    id: p.id,
    name: p.name,
    party_type: p.party_type,
    id_card_no: p.id_card_no,
    phone: p.phone,
    address: p.address,
    bank_name: p.bank_name ?? "",
    bank_account: p.bank_account ?? "",
    bank_account_name: p.bank_account_name ?? "",
    default_agency_method_code: p.default_agency_method_code ?? "",
    creditYuan: p.credit_limit_fen ? String(p.credit_limit_fen / 100) : "",
    defaultWarehouseId: p.default_warehouse_id == null ? ALL : String(p.default_warehouse_id),
    defaultVehicleNo: p.default_vehicle_no ?? "",
    tare01kg: p.last_tare_01kg,
    remark: p.remark ?? "",
    active: p.status === "active",
    // 已存的自定义值整份铺进来，含已停用字段与别的身份时期填的：切回那个身份时那一格还在，
    // 提交时又不在当前可见集里，后端不动它（见 §9.32 的写入范围）
    custom: fieldValuesOf(p.custom_fields ?? []),
    // 已核验的档案把证号本身当作凭证带进来：改电话、改额度这类无关编辑不该把核验状态弄丢，
    // 但一改证号就对不上了，自动回落成未核验。未核验的留空，避免凭空升级。
    read_card_no: p.id_card_verified === 1 ? p.id_card_no : "",
    photo_attachment_id: p.photo_attachment_id ?? null,
    pending_photo: null,
    photo_cleared: false,
  };
}

/** 按一张刚读到的证件铺一张新建表单（磅房作业「新档案」带着卡开框那一路） */
export function formFromCard(card: IdCardResult): PartyForm {
  return {
    ...emptyForm(),
    name: card.name,
    id_card_no: card.id_card_no,
    address: card.address,
    read_card_no: card.id_card_no,
    pending_photo: photoFromCard(card),
  };
}

/**
 * 「我要变更」的合并规则：把刚填的这张新档，就地改成撞上号的那张老档。
 *
 * 只覆盖**磅员真的填过**的字段（空着的一律沿用老档原值）。`party_type`、启用状态、默认仓房
 * 这三个一律不动——它们有表单默认值，分不清"没改"和"改成默认值"，宁可保留老档的。
 * 人像沿用既有口径（02 §F3.1「只补缺、不覆盖」）：老档已经有脸就不因这次误撞悄悄换脸。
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
    // 自定义字段逐格合：磅员填过的那格赢，空着的沿用老档——与上面每一格同一条规则。
    // 老档里磅员没碰过的字段（含别的身份时期的值）整份留着，不能因为这次撞号变更就丢掉。
    custom: { ...f.custom, ...Object.fromEntries(Object.entries(typed.custom).filter(([, v]) => v.trim() !== "")) },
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

/** 调用方就地微调表单的句柄（如读卡人像补写落库后刷新那一格），拿 `apiRef` 用 */
export interface PartyFormDialogApi {
  patch: (p: Partial<PartyForm> | ((f: PartyForm) => PartyForm)) => void;
}

/** 读卡能带出证号的都是自然人；出库的领出方常是合作社/企业，那边才放开五类 */
export const PERSON_TYPES: PartyType[] = ["farmer", "large_grower", "broker"];

export function PartyFormDialog({
  open,
  onOpenChange,
  initial,
  parties,
  subject = "售粮人",
  types = (Object.keys(PARTY_TYPE) as PartyType[]),
  onSaved,
  apiRef,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  /** 开框那一刻铺进表单的种子（`formOf(party)` / `emptyForm()` / `formFromCard(card)`） */
  initial: PartyForm;
  /** 现全量档案：撞证号 / 撞手机号的判定与「我要变更」都用它 */
  parties: Party[];
  /** 界面上这个人叫什么，只换文案不换判据 */
  subject?: string;
  /** 身份类型可选范围；档案页五类全给，工作台只给自然人三类 */
  types?: PartyType[];
  /** 保存成功（含照片落库）后交回档案；工作台用它就地选为本单售粮人 */
  onSaved?: (p: Party) => void;
  /** 调用方需要就地改表单时接这个句柄 */
  apiRef?: { current: PartyFormDialogApi | null };
}) {
  const qc = useQueryClient();
  const { data: warehouses = [] } = useWarehouses();
  /** 开户行两级级联字典（§9.33）：总行→网点；档案里的老手录值认不中时回落手录框 */
  const { tree: bankTree, findBank } = useBankTree();
  const [form, setForm] = useState<PartyForm>(initial);
  /**
   * 站长自建的档案字段（03 §9.31），已按当前身份筛成「这一张表单该渲的那几根」。
   * 切身份不删已填的值（都留在 `form.custom` 里），只是这一屏不再出现那几格。
   */
  const farmer = form.party_type === "farmer" || form.party_type === "large_grower";
  // 默认代收方式候选：注册表里启用中的 agency 方式
  const { options: agencyOptions } = useAgencyMethodOptions();
  /**
   * 旧「默认代收方式」这一格还剩多少人要核对（规划文档 §存量升级：核对完成后
   * 隐藏新业务里的旧代收配置入口，防止两套配置同时决定去向）。
   * 已经挂了旧码的这张档案**永远给改**——不能因为核对完了就把人家唯一的退路也收走。
   */
  const { data: legacyReview } = useQuery({
    queryKey: ["contract-reconcile"],
    queryFn: () => api.contractReconcilePending(),
    enabled: runningInTauri() && farmer,
  });
  const { fields: customFields } = useVisibleCustomFields(form.party_type);
  /** 框内「刷身份证」的放卡监听：开着就一直寻卡，读到卡或被关掉才停 */
  const [scanOpen, setScanOpen] = useState(false);
  /**
   * 粮款代发签约（03 §9.38）：农户端入口复用组织端同一个 `ContractDialog`、读写同一条记录。
   * 建档时人还没落库（`form.id` 为空）签不了，界面上只给提示、不逼出「先存半张档再补签」的野路子。
   * 谁能签与档案页一致：读 `disburse.contract`（站长+登记员），无权限的人这里整块不出现。
   */
  const canContract = useSession((s) => s.can("disburse.contract"));
  const [contractOpen, setContractOpen] = useState(false);
  const { data: liveContract } = useQuery({
    queryKey: ["party-effective-contract", form.id],
    queryFn: () => (form.id != null ? api.partyEffectiveContract(form.id) : Promise.resolve(null)),
    enabled: farmer && form.id != null && canContract,
  });

  const patch: PartyFormDialogApi["patch"] = (p) =>
    setForm((f) => (typeof p === "function" ? p(f) : { ...f, ...p }));

  // 每次开框（或调用方换种子）都按种子重铺：上一张没保存的半成品不该留给下一个人
  useEffect(() => {
    if (open) {
      setForm(initial);
      setScanOpen(false);
      setContractOpen(false);
    }
    // initial 由调用方持有（state / memo），只在开框/换种子的时刻变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initial]);

  // 把 patch 递给调用方：读卡命中的档案当场补写人像这类跨层刷新要用
  useEffect(() => {
    if (apiRef) apiRef.current = { patch };
    // patch 恒定（setState 派生），不追进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  // 关框清句柄，免得调用方在框外拿到旧表单的 patch
  useEffect(() => {
    if (!open && apiRef) apiRef.current = null;
  }, [open, apiRef]);

  /**
   * 框内「刷身份证」：读到就地把卡面铺进**当前这张表单**，与调用方页面的读卡流分头行事，
   * 绝不清掉磅员已填的内容，也**不会就此提交**——填完还要补的电话、银行、挂账等字段
   * 都留在框里，由人确认后自己点保存：
   *  - 新建（`id == null`）：刷到已建档的证号＝撞号，就地「我要变更」成那张档案的编辑态；
   *    否则姓名 / 证号 / 住址 / 人像整卡带出，电话等已填字段不动；
   *  - 编辑中：只补空格、不覆盖（02 §F3.1 口径）；表单里已有**不同**证号时只提示不改动——
   *    把乙的证号悄悄写进甲的档案，等于把两个人的余额并成一份；
   *  - 卡面证号与档案证号一致＝这一刷就是实名核验：带上凭证，保存即升「已核验」。
   */
  const onCardRead = (c: IdCardResult) => {
    if (form.id == null) {
      const hit = parties.find((p) => p.id_card_no === c.id_card_no);
      if (hit) {
        patch((f) => mergeIntoArchive(hit, f));
        toast.info(`卡面证号已建档「${hit.name}（${hit.code}）」，已就地带出该档案`, {
          description: "确认无误点「保存修改」即可；别再建第二张。",
        });
        return;
      }
      patch({
        name: c.name,
        id_card_no: c.id_card_no,
        address: c.address,
        read_card_no: c.id_card_no,
        pending_photo: photoFromCard(c) ?? form.pending_photo,
        photo_cleared: false,
      });
      toast.success(`已按证件填入「${c.name}」的信息，其余字段补完再保存`);
      return;
    }
    const sameId = form.id_card_no.trim().toUpperCase() === c.id_card_no.trim().toUpperCase();
    if (form.id_card_no.trim() !== "" && !sameId) {
      toast.warning("卡面证号与这张档案不一致，没有改动表单", {
        description: `卡面是 ${c.id_card_no}，档案是 ${form.id_card_no}。若要给另一人建档，请先关闭本框再走「读卡建档」。`,
      });
      return;
    }
    patch((f) => ({
      ...f,
      name: f.name.trim() === "" ? c.name : f.name,
      id_card_no: f.id_card_no.trim() === "" ? c.id_card_no : f.id_card_no,
      address: f.address.trim() === "" ? c.address : f.address,
      read_card_no: sameId ? c.id_card_no : f.read_card_no,
      // 老档已有照片不因这一刷悄悄换脸（「只补缺、不覆盖」同一条口径）
      pending_photo: f.photo_attachment_id == null ? (photoFromCard(c) ?? f.pending_photo) : f.pending_photo,
    }));
    toast.success(`已读入「${c.name}」的证件，空缺字段已补上`);
  };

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
      if (typeof picked !== "string") return; // 操作员按了取消
      patch({ pending_photo: { path: picked, label: "手工上传" }, photo_cleared: false });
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
        bank_name: form.bank_name.trim(),
        bank_account: form.bank_account.trim(),
        bank_account_name: form.bank_account_name.trim(),
        default_agency_method_code: farmer ? form.default_agency_method_code.trim() : "",
        credit_limit_fen: Math.round(yuan * 100),
        default_warehouse_id: form.defaultWarehouseId === ALL ? null : Number(form.defaultWarehouseId),
        default_vehicle_no: form.defaultVehicleNo.trim() || null,
        last_tare_01kg: form.tare01kg,
        remark: form.remark.trim() || null,
        status: form.active ? "active" : "disabled",
        // 读卡带入且没改过证号才算核验过；真库与 mock 都认这个值（03 §9.6 id_card_verified）
        id_card_verified: cardVerified(form),
        // 当前身份可见字段各交一格，空串照交（＝清空那一格）。不可见的字段（已停用的、
        // 别的身份时期填的）后端一律不动，所以切身份不会顺手抹掉历史值。
        custom_values: submitFieldValues(customFields, form.custom),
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
        void qc.invalidateQueries({ queryKey: ["party-photo", p.id] });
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
      onOpenChange(false);
      void qc.invalidateQueries({ queryKey: ["parties"] });
      void qc.invalidateQueries({ queryKey: ["party", p.id] });
      if (initial.id && initial.name !== p.name) void qc.invalidateQueries({ queryKey: ["payment-methods"] });
      void qc.invalidateQueries({ queryKey: ["order"] });
      void qc.invalidateQueries({ queryKey: ["open-orders"] });
      // 列表勾选的自定义字段列与收购台账的导出列都吃这份批量值缓存
      void qc.invalidateQueries({ queryKey: ["party-field-values"] });
      void qc.invalidateQueries({ queryKey: ["audits"] });
      onSaved?.(p);
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  /** 点「我要变更」：表单就地变成那张档案的编辑态，合并规则见 `mergeIntoArchive` */
  function adoptParty(target: Party) {
    patch(mergeIntoArchive(target, form));
    toast.info(`已改成变更档案「${target.name}（${target.code}）」`, {
      description: "已填内容带过来了，没填的沿用原档案。确认无误点「保存修改」。",
    });
  }

  /**
   * 自然人走 GB 11643 校验位；企业与合作社拿的是统一社会信用代码，
   * 校验规则不同（那是另一套模 31 校验），首版只校长度与字符集。
   */
  const isOrg = form.party_type === "cooperative" || form.party_type === "company" || form.party_type === "village_collective";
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
  const idDup = code && idOk ? parties.find((p) => p.id_card_no.toUpperCase() === code && p.id !== form.id) : undefined;
  const phoneDup = phoneKey
    ? parties.find((p) => p.id !== form.id && p.phone.replace(/[\s-]/g, "") === phoneKey)
    : undefined;
  const creditErr = form.creditYuan !== "" && !(Number(form.creditYuan) >= 0) ? "挂账额度不能为负" : "";
  /**
   * 必填自定义字段就地标红。后端同样会拦（`apply_custom_field_values`），但磅房现场要的是
   * "点保存之前就知道哪格没填"，而不是弹一句报错再自己找——与姓名/证号同一套归位显示。
   */
  const missingCustom = missingRequiredFields(customFields, form.custom);
  const hasErr = !!(nameErr || pairErr || idFormatErr || idDup || phoneDup || creditErr || missingCustom.length > 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* 自定义字段是站长无代码加的，可多可少；不给滚动上限，字段一多建档按钮就被顶出屏幕（同 PaymentMethodDialog 口径） */}
      <DialogContent className="max-h-[90vh] max-w-[680px] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-sm">{form.id == null ? `新建${subject}档案` : `修改档案 ${form.name}`}</DialogTitle>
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
                    : "刷身份证会自动带出证件照片，也可本地上传 JPG / PNG / BMP。不传不影响建档。"}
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
              options={types.filter(k => k !== "village_collective" || runningInTauri()).map((k) => ({ value: k, label: PARTY_TYPE[k] }))}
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
                {isOrg
                  ? "单位档案不计「已核验」，那枚标记只给自然人证件"
                  : verifiedByCard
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
          {farmer && runningInTauri() && (form.default_agency_method_code || (legacyReview?.length ?? 0) > 0) && <>
            <Label className="flex flex-col items-stretch gap-1 text-xs text-muted-foreground sm:col-span-2">
              默认代收方式（旧配置，仅存量核对待用时可见；留空＝直接付给本人）
              <Choose value={form.default_agency_method_code} onChange={v => patch({ default_agency_method_code: v })}
                options={[{ value: "", label: agencyOptions.length ? "直接付款" : "尚无代收方式，请到「支付方式」新增" },
                  ...agencyOptions.map(o => ({ value: o.value, label: o.label === o.payee ? o.label : `${o.label}（${o.payee}）` }))]} />
            </Label>
            <p className="text-xs text-muted-foreground sm:col-span-2">
              这一格只服务还没核对的存量档案。新的「哪家的粮款由谁代发」请写到 <b>往来结算 › 代发组织</b> 的签约里，
              那里才有生效日、协议编号与历史。
            </p>
          </>}
          {/*
            粮款代发签约的农户端入口（03 §9.38）。与「往来结算 › 代发组织」读写同一条记录，
            这里只是把现成的 `ContractDialog` 接进档案表单：编辑已有档案即可直接发起/换签；
            新建时人还没落库，只给一句提示，逼不出「先存半张档再补签」的野路子，也不加录单步骤。
          */}
          {farmer && canContract && (
            <div className="sm:col-span-2 flex flex-col gap-1.5 border bg-muted/20 p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">粮款代发签约</span>
                {form.id != null && (
                  <Button size="sm" variant="outline" onClick={() => setContractOpen(true)}>
                    <FileSignatureIcon />
                    {liveContract ? "换签 / 续约" : "新增代发签约"}
                  </Button>
                )}
              </div>
              {form.id == null ? (
                <p className="text-xs text-muted-foreground">
                  先保存建档，再回到这张档案即可发起「哪家的粮款由谁代发」的签约。
                </p>
              ) : liveContract ? (
                <p className="text-xs text-muted-foreground">
                  现由 <b className="text-foreground">{liveContract.org_name}</b> 代发，
                  <span className="tnum"> {liveContract.effective_date} ~ {liveContract.expiry_date ?? "长期"}</span>
                  {liveContract.agreement_no ? <>，编号 {liveContract.agreement_no}</> : null}。
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  尚未签约，粮款直接付本人。签约只是让组织成为可选代发方，不改变每张磅单各自的收款选择。
                </p>
              )}
            </div>
          )}
          <Label className="flex flex-col items-stretch gap-1 text-xs text-muted-foreground">
            银行户名
            <Input value={form.bank_account_name} placeholder={form.name || "默认使用档案名称"} onChange={e=>patch({bank_account_name:e.target.value})} />
          </Label>
          {/* 开户行（§9.33 两级级联）：先选总行、再选网点，落库仍是选中那一行的名字文本。
              字典没数据、或老档案手录的值认不中时，回落成原来的自由文本框，不挡保存。 */}
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>开户行</span>
            {(() => {
              const trimmed = form.bank_name.trim();
              const pick = findBank(trimmed || null);
              const manual = trimmed !== "" && pick == null;
              if (bankTree.length === 0 || manual) {
                return (
                  <div className="flex items-center gap-2">
                    <Input value={form.bank_name} onChange={(e) => patch({ bank_name: e.target.value })} className="text-sm" />
                    {manual && bankTree.length > 0 && (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        className="shrink-0"
                        onClick={() => patch({ bank_name: "" })}
                      >
                        改用下拉
                      </Button>
                    )}
                  </div>
                );
              }
              const headNode = pick ? bankTree.find((n) => n.head.name === pick.head) : undefined;
              return (
                <div className="flex flex-col gap-1.5">
                  <FilterChoose
                    aria-label="开户银行总行"
                    value={pick?.head ?? ""}
                    placeholder="搜索并选择总行"
                    emptyText="没有匹配的总行，请到「基础档案 › 开户银行」维护"
                    onChange={(v) => patch({ bank_name: v })}
                    options={bankTree.map((n) => n.head.name)}
                  />
                  {headNode && headNode.children.length > 0 && (
                    <FilterChoose
                      aria-label="开户银行网点"
                      value={pick?.child ?? ""}
                      placeholder="搜索网点（留空即按总行）"
                      emptyText="该总行下暂无网点，留空即按总行"
                      onChange={(v) => patch({ bank_name: v || headNode.head.name })}
                      options={headNode.children.map((c) => c.name)}
                    />
                  )}
                </div>
              );
            })()}
          </div>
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
          <WeightField label="参考皮重" keypad value01kg={form.tare01kg} onChange={(v) => patch({ tare01kg: v })} hint="仅供皮重比对" />
          {/*
            站长自建的档案字段（03 §9.31）。放在内置字段之后、启停与备注之前：
            这一屏是"本地要额外记的那些事"，不该插进证件/银行/挂账这条主线里打断录入节奏。
            控件与整块外壳都在 `CustomFieldControl` 里，与品种表单共用同一份。
          */}
          <CustomFieldBlock
            fields={customFields}
            values={form.custom}
            onChange={(custom) => patch({ custom })}
          />
          <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
            <Switch checked={form.active} onCheckedChange={(v) => patch({ active: v === true })} aria-label="档案启用" />
            档案启用（停用后不能再用此人制单）
          </Label>
          <Label className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2">
            备注
            <Textarea rows={2} value={form.remark} onChange={(e) => patch({ remark: e.target.value })} className="text-sm" />
          </Label>
        </div>

        <DialogFooter className="sm:justify-between">
          <div className="flex flex-col gap-2">
            {/* 框内刷证摆在左下角：新建到一半发现证件就在手边，就地刷一下把卡面铺进这张表 */}
            <Button size="sm" variant="outline" onClick={() => setScanOpen(true)}>
              <CreditCardIcon />
              刷身份证
            </Button>
          </div>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button onClick={() => save.mutate()} disabled={hasErr || save.isPending}>
              <ContactIcon />
              {save.isPending
                ? "保存中…"
                : form.id == null
                  ? onSaved
                    ? "建档并用于本单"
                    : "建档"
                  : onSaved
                    ? "保存并应用到本单"
                    : "保存修改"}
            </Button>
          </div>
        </DialogFooter>

        {/*
          监听弹窗嵌在本框之内（与出库侧同一形状）：读到卡由 `onCardRead` 就地接手，
          不清页面共享的 `last`——页面级读卡流不被打扰。
        */}
        <CardScanDialog open={scanOpen} onOpenChange={setScanOpen} scene="enroll" onCardRead={onCardRead} />

        {/*
          代发签约子框嵌在档案框之内：定死本农户、只挑组织，落库即刷新档案的签约态。
          `ContractDialog` 自身会作废签约相关查询，这里再补档案与列表，让状态当场回显。
        */}
        {contractOpen && form.id != null && (
          <ContractDialog
            farmerPartyId={form.id}
            onClose={() => setContractOpen(false)}
            onDone={() => {
              void qc.invalidateQueries({ queryKey: ["party", form.id] });
              void qc.invalidateQueries({ queryKey: ["parties"] });
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
