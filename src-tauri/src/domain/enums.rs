//! 业务枚举的单一来源（docs/design/03 §3.6）。
//!
//! 同一个枚举在三个地方存在：SQLite 的 `CHECK (col IN (...))`、这里的 Rust 类型、
//! 前端 `src/lib/constants.ts` 的字面量联合。历史上它们分叉过一次（80mm 小票的
//! `thermal80` 只在 `constants.ts` 里补了，文档值域没跟上），所以这里既当代码用，
//! 也当"值域登记表"用：`tests/schema_contract.rs` 会拿 [`ENUM_SPECS`] 去逐一比对
//! 实际建出来的库结构和 `constants.ts`，任一处漏改 CI 直接红。
//!
//! 新增枚举的规矩：
//!   1. 在这里定义，wire 字符串与 §9 表结构里的值逐字一致；
//!   2. 在 [`ENUM_SPECS`] 登记它落在哪张表哪一列、对应前端哪个类型名；
//!   3. 同步 `0001_init.sql`（或新迁移脚本）的 CHECK 与 `constants.ts`。

/// 定义一个与数据库字符串一一对应的枚举，并生成 [`strum`] 双向映射与 `VALUES` 常量。
#[macro_export]
macro_rules! db_enum {
    (
        $(#[$meta:meta])*
        $name:ident { $($variant:ident => $wire:literal),* $(,)? }
    ) => {
        $(#[$meta])*
        #[derive(
            Debug, Clone, Copy, PartialEq, Eq, Hash,
            ::serde::Serialize, ::serde::Deserialize,
            ::strum::EnumIter, ::strum::EnumString, ::strum::Display,
        )]
        pub enum $name {
            $(
                #[strum(serialize = $wire)]
                #[serde(rename = $wire)]
                $variant,
            )*
        }

        impl $name {
            /// 数据库与前端使用的字面量集合，顺序与文档值域一致。
            pub const VALUES: &'static [&'static str] = &[$($wire),*];
        }
    };
}

crate::db_enum! {
    /// 磅单状态（§4.1 全 13 态；终态 archived/voided/reversed/rejected）
    OrderStatus {
        Draft => "draft",
        Registered => "registered",
        QcDone => "qc_done",
        GrossWeighed => "gross_weighed",
        TareWeighed => "tare_weighed",
        Reweigh => "reweigh",
        ToSettle => "to_settle",
        Settled => "settled",
        Paid => "paid",
        Archived => "archived",
        Voided => "voided",
        Reversed => "reversed",
        Rejected => "rejected",
    }
}

crate::db_enum! {
    /// 岗位（§9.4）
    Role {
        StationMaster => "station_master",
        Registrar => "registrar",
        Weigher => "weigher",
        Inspector => "inspector",
        Keeper => "keeper",
        Cashier => "cashier",
        Viewer => "viewer",
    }
}

crate::db_enum! {
    /// 归属：direct=直接付给售粮方；agency=代收付到某主体（村集体/合作社/粮商等任意 party）；group=级联分组节点（仅导航，不可选为付款方式）
    MethodKind {
        Direct => "direct",
        Agency => "agency",
        Group => "group",
    }
}
crate::db_enum! {
    /// 支付方式在报表/流水里的展示配色（取代 payments.rs::CHANNELS 硬编码）
    MethodTone {
        Success => "success",
        Info => "info",
        Warning => "warning",
        Danger => "danger",
        Neutral => "neutral",
    }
}
crate::db_enum! {
    /// 企业资金账户性质（§9.39 `fund_account.bank_account_type`，迁移 0056）。
    /// 仅银行账户填写；非银行类资金账户（现金/微信/支付宝）该列为 NULL。
    FundAccountType {
        Basic => "basic",
        General => "general",
        Special => "special",
        Temporary => "temporary",
        Other => "other",
    }
}
crate::db_enum! {
    /// 售粮人类型（§9.6）
    PartyType {
        Farmer => "farmer",
        LargeGrower => "large_grower",
        Broker => "broker",
        Cooperative => "cooperative",
        Company => "company",
        VillageCollective => "village_collective",
    }
}

crate::db_enum! {
    /// 档案状态（§9.6：停用只置 status，不删行）
    PartyStatus {
        Active => "active",
        Disabled => "disabled",
    }
}

crate::db_enum! {
    /// 流转卡占用态（§9.26 / 06 篇：在册循环资产，一卡一单）
    CardStatus {
        InPool => "in_pool",
        InUse => "in_use",
        Retired => "retired",
    }
}

crate::db_enum! {
    /// 结算单付款状态（§9.16：比磅单少 `not_required`，结算一定产生应付）
    SettlementPaymentStatus {
        Unpaid => "unpaid",
        Partial => "partial",
        Paid => "paid",
    }
}

crate::db_enum! {
    /// 磅单付款状态（§9.11）
    OrderPaymentStatus {
        Unpaid => "unpaid",
        Partial => "partial",
        Paid => "paid",
        NotRequired => "not_required",
    }
}

crate::db_enum! {
    /// 结算单状态（§9.16：撤销结算标记 revoked）
    SettlementStatus {
        Normal => "normal",
        Revoked => "revoked",
    }
}

crate::db_enum! {
    /// 重量来源（§9.11 `weight_source` / §9.12 `source`；手录是迎检必查项）
    WeightSource {
        Scale => "scale",
        Manual => "manual",
    }
}

crate::db_enum! {
    /// 称重类型（§9.12）
    WeighType {
        Gross => "gross",
        Tare => "tare",
    }
}

crate::db_enum! {
    /// 一条称重轨迹属于哪张单据（§9.12 `doc_kind`，迁移 0029）。
    ///
    /// 值就是**表名**，与 `print_log.doc_type`（[`PrintDocType`]）同一套说法：这一列把
    /// `order_id` 解释成「哪张表的哪个 id」。出库（`outbound_order`）自 02 §M11 波 2 起
    /// 也能过地磅，毛/皮与复称轨迹要和磅单存在同一张表里——「这个重量是怎么来的」查一处
    /// 就够，分两处存迟早对不上。
    ///
    /// 代价是这一列上的外键留不住（两张表的 id 各自递增、数字重叠），引用完整性由服务层判，
    /// 详见迁移 0029 头注。
    WeighDocKind {
        WeighOrder => "weigh_order",
        OutboundOrder => "outbound_order",
    }
}

crate::db_enum! {
    /// 化验判定（§9.13）
    QcDecision {
        Accept => "accept",
        Reject => "reject",
        Conditional => "conditional",
    }
}

crate::db_enum! {
    /// 化验方法（§9.13：近红外/化验室/目测）
    TestMethod {
        Nir => "nir",
        Lab => "lab",
        Visual => "visual",
    }
}

crate::db_enum! {
    /// 化验指标单位（§9.14，与 §3.1 的 0.01% / g/L 一致）
    IndicatorUnit {
        Pct001 => "0.01pct",
        GramPerLitre => "gL",
        Text => "text",
    }
}

crate::db_enum! {
    /// 出库性质（§9.27 `outbound_order.kind`）
    ///
    /// 只有两档，刻意不做多：`sale` 有领出方与单价、产生货款；`record` 是
    /// 领用/自用/损耗这类「粮出了仓但不产生钱」的登记出库。二者的单据结构、
    /// 状态机、库存扣减完全同一条路，差别只在要不要单价与应收。
    /// 转仓（transfer）属 M11 后半段，本期不提供录入入口。
    OutboundKind {
        Sale => "sale",
        Record => "record",
    }
}

crate::db_enum! {
    /// 出库单状态（§9.27）。刻意不复用磅单那 13 态：出库链没有化验、没有二次称重强制序，
    /// 最短路径就是「制单 → 完成出库」，加两个终态兜住冲销。
    /// `reversed` 是已完成单的红冲（补一条对称入库流水，原流水不删），见 §4.3 不变式。
    OutboundStatus {
        Draft => "draft",
        Done => "done",
        Voided => "voided",
        Reversed => "reversed",
    }
}

crate::db_enum! {
    /// 仓房类型（§9.9）
    WarehouseKind {
        House => "house",
        Barn => "barn",
        Shed => "shed",
        Silo => "silo",
    }
}

crate::db_enum! {
    /// 往来单位联系项类型（§9.7）
    ContactKind {
        Contact => "contact",
        Bank => "bank",
        Vehicle => "vehicle",
    }
}

crate::db_enum! {
    /// 附件业务类型（§9.15）
    AttachmentBizType {
        ScaleCapture => "scale_capture",
        IdCardPhoto => "id_card_photo",
        Signature => "signature",
        SamplePhoto => "sample_photo",
        Other => "other",
    }
}

crate::db_enum! {
    /// 付款方式（§9.18）
    PaymentMethod {
        Cash => "cash",
        Bank => "bank",
        Wechat => "wechat",
        Alipay => "alipay",
        Transfer => "transfer",
        CreditWriteoff => "credit_writeoff",
    }
}

crate::db_enum! {
    /// 打印单据类型（§9.19）。
    ///
    /// **这一列写的就是前端那个场景 id**（`silent.ts` 里 `doc_type: scenario`，中间没有
    /// 第二份映射），所以值域必须与 `components/print/receipt/types.ts` 的 `ReceiptScenario`
    /// 逐字对齐。这条对齐 `schema_contract` 够不着（它只解析 `src/lib/constants.ts` 的联合，
    /// 而 `ReceiptScenario` 不在那儿），钉它的是 `scripts/receipt-code/check.ts` 的 N 段（N1/N2/N3）。
    /// 从前就是这里漏了 `payment_receipt`，付款小票在桌面端每打一张留痕都撞 CHECK（迁移 0030 补回）。
    ///
    /// `internal_flow` 是 §9.19 预留的内部流转单，前端还没有对应场景（只有库里有值），
    /// 所以 N1 的判据是「场景 ⊆ 值域」而不是「相等」（N3 另外钉住库里不许再多出没人写的占位值）。
    PrintDocType {
        WeighOrder => "weigh_order",
        QualityReport => "quality_report",
        SettlementVoucher => "settlement_voucher",
        PaymentReceipt => "payment_receipt",
        OutboundOrder => "outbound_order",
        OutboundVoucher => "outbound_voucher",
        InternalFlow => "internal_flow",
        Ledger => "ledger",
        DailyReport => "daily_report",
    }
}

crate::db_enum! {
    /// 打印通道（§9.19 / 04 文档三通道抽象）
    PrintChannel {
        Preview => "preview",
        PdfSilent => "pdf_silent",
        Raw => "raw",
    }
}

crate::db_enum! {
    /// 打印结果（§9.19）
    PrintResult {
        Success => "success",
        Failed => "failed",
    }
}

crate::db_enum! {
    /// 纸型（§9.3.1 `print_paper`、§9.19 `print_log.paper`）。
    /// thermal80 是现场实机（斯普瑞特 SPRT 80mm，ESC/POS Font A 实测一行 48 列）。
    /// 注意：`print_log.paper` 目前文档未要求 CHECK，见 §3.6 待拍板清单。
    /// A5 与前端 `src/lib/constants.ts::PaperKind`、§9 文档值域同步；否则模板选 A5 后留痕会在后端枚举侧失配。
    PaperKind {
        A4 => "A4",
        A5 => "A5",
        Dot241 => "dot241",
        Thermal58 => "thermal58",
        Thermal80 => "thermal80",
    }
}

crate::db_enum! {
    /// 设备类别（§9.20）
    DeviceKind {
        Scale => "scale",
        IdCard => "idcard",
        Camera => "camera",
        Printer => "printer",
        Scanner => "scanner",
        Led => "led",
        CashBox => "cashbox",
        SignPad => "signpad",
    }
}

crate::db_enum! {
    /// 设备在线态（§9.20 `last_status`）
    DeviceStatus {
        Unknown => "unknown",
        Online => "online",
        Offline => "offline",
        Error => "error",
    }
}

crate::db_enum! {
    /// 审计结果（§9.21：越权尝试同样要记）
    AuditResult {
        Ok => "ok",
        Denied => "denied",
        Error => "error",
    }
}

crate::db_enum! {
    /// 出入库流水类型（§9.23，首版只建表不写入）
    StockMoveKind {
        In => "in",
        Out => "out",
        Transfer => "transfer",
        Loss => "loss",
        Adjust => "adjust",
    }
}

crate::db_enum! {
    /// 系统参数值类型（§9.3）
    SettingValueType {
        String => "string",
        Int => "int",
        Bool => "bool",
        Json => "json",
    }
}

crate::db_enum! {
    /// 自定义字段的控件类型（§9.31，迁移 0043 建表、0045 泛化）。
    /// 值域与前端 `constants.ts::PARTY_FIELD_TYPE` 的键逐字一致——每一种都必须有控件可渲，
    /// 少一边就会在表单里出现"这格根本填不进去"。
    CustomFieldType {
        Text => "text",
        Textarea => "textarea",
        Number => "number",
        Date => "date",
        Select => "select",
        Bool => "bool",
    }
}

crate::db_enum! {
    /// 结算单的收款选择（§9.16，迁移 0053）。三档互斥且都必须**看得见**：
    /// `unset`＝付款时再定（进待付但不算任何组织的待付，见规划文档 §业务规则 6）、
    /// `self`＝本单付售粮人本人（不解除签约）、`org`＝由签约组织代发（只进待付清单，不记支出）。
    SettlementPayeeChoice {
        Unset => "unset",
        SelfPayee => "self",
        OrgPayee => "org",
    }
}

crate::db_enum! {
    /// 付款流水的收款用途（§9.18，迁移 0053）。`agency` 那一行印的是**组织**收款，
    /// 凭证上绝不写"农户本人已收款"（规划文档 §页面与操作 末段）。
    PayeePurpose {
        SelfPayee => "self",
        AgencyPayee => "agency",
    }
}

crate::db_enum! {
    /// 代发组织资格的启停（§9.37，迁移 0052）。与 `PartyStatus` 同字面但**不是同一件事**：
    /// 这一列停的是"这家组织还能不能被指定为收款方"，档案停用停的是"这人还收不收粮"。
    /// 停用前要先看有效签约与未清单据（`disbursement::set_org_status`）。
    DisbursementOrgStatus {
        Active => "active",
        Disabled => "disabled",
    }
}

crate::db_enum! {
    /// 代发签约的在册状态（§9.38，迁移 0052）。
    /// `active`＝协议在册（**今天是否有效由生效日/到期日现算**，到期不翻这一列，
    /// 否则"到期的旧约"和"解约的旧约"在履历里就分不开了）；`terminated`＝人为终止（解约或换签）。
    DisbursementContractStatus {
        Active => "active",
        Terminated => "terminated",
    }
}

/// 一个枚举在系统中的落点，供契约测试比对。
#[derive(Debug, Clone, Copy)]
pub struct EnumSpec {
    /// Rust 类型名，仅用于报告可读性
    pub rust: &'static str,
    /// 值域（唯一来源：上面 `db_enum!` 生成的 `VALUES`）
    pub values: &'static [&'static str],
    /// 落库的表；`None` 表示该枚举不落库
    pub table: Option<&'static str>,
    /// 落库的列，`CHECK (col IN (...))` 应当与此完全一致
    pub column: &'static str,
    /// 前端 `src/lib/constants.ts` 里的类型名；`None` 表示前端尚未定义
    pub ts: Option<&'static str>,
    /// 前端值域是否必须与后端完全相等。
    /// `false` 表示前端是共用显示字典（超集），只要求后端每个值都有标签。
    pub ts_strict: bool,
}

/// 值域以「CSV 组合」落库的列（0073 起 fee_item.doc_scope 可多选）。
/// 库里存的是这些原子的规范化组合（如 `inbound,outbound`），契约测试按逗号展开后
/// 与原子值域逐字比对，避免把 7 个合法组合当成 7 个新枚举。
pub const CSV_ENUM_COLUMNS: &[(&str, &str)] = &[("fee_item", "doc_scope")];

// 人工费用引擎（0064_fee_unify 承接 0060 卸货管理）：项目、对象、费率、作业与付款状态四处同源
crate::db_enum! {
    /// 费用项目适用流程（§9.41 fee_item.doc_scope 的成员原子，0073 起多选）。
    /// 库里存的是这些原子的规范化 CSV 组合（如 `inbound,outbound`），CHECK 逐字枚举
    /// 7 个合法组合；契约测试按逗号解析 CHECK 后落回这三个原子值，与本枚举逐字一致。
    FeeDocScope {
        Inbound => "inbound",
        Outbound => "outbound",
        Processing => "processing",
    }
}
crate::db_enum! {
    /// 费用项目计费单位（§9.41 fee_item.calc_unit）：净重吨 / 结算吨 / 按次
    FeeCalcUnit {
        TonNet => "ton_net",
        TonSettlement => "ton_settlement",
        Trip => "trip",
    }
}
crate::db_enum! {
    /// 费用承担方（§9.41 default_payer / §9.43 payer）：粮站自付 / 对方代扣（农户、司机）
    FeePayer {
        Station => "station",
        Counterparty => "counterparty",
    }
}
crate::db_enum! {
    /// 收款对象类型（§9.42 fee_provider.provider_type，承接原 unload_worker.worker_type 并新增公司）
    FeeProviderType {
        Person => "person",
        Team => "team",
        Company => "company",
    }
}
crate::db_enum! {
    /// 费用单据方向（§9.42 fee_rate / §9.43 fee_record.doc_kind）。
    /// `fee_rate.doc_kind` 允许空串＝不限方向的通用规则，契约测试比对 CHECK 值域时空串被剔除。
    FeeDocKind {
        Inbound => "inbound",
        Outbound => "outbound",
        Processing => "processing",
    }
}
crate::db_enum! {
    /// 费用计重依据（§9.42 / §9.43）
    FeeWeightBasis {
        Net => "net",
        Settlement => "settlement",
    }
}
crate::db_enum! {
    /// 费用记录状态（§9.44 fee_record.status，0070 起）：登记即 `recorded` 生效，
    /// 结算只重算金额不再翻转状态；`exempt` 免收（承接原 `self` 农户自理）
    FeeRecordStatus {
        Recorded => "recorded",
        Exempt => "exempt",
        Voided => "voided",
    }
}
crate::db_enum! {
    /// 费用付款单状态（§9.44 fee_payment.status）
    FeePaymentStatus {
        Normal => "normal",
        Revoked => "revoked",
    }
}
crate::db_enum! {
    /// 费率命中来源（§9.43 fee_record.rate_source，承接原 worker/variety/station_default 三档）
    FeeRateSource {
        Override => "override",
        ProviderRate => "provider_rate",
        GeneralRate => "general_rate",
        ItemDefault => "item_default",
    }
}
crate::db_enum! {
    /// 费用记录计费口径（§9.44 fee_record.calc_mode，0071 起）：
    /// `weight` 单价×重量；`fixed` 一口价（金额＝rate_fen，含项目级元/车次与本单一口价）
    FeeCalcMode {
        Weight => "weight",
        Fixed => "fixed",
    }
}
crate::db_enum! {
    /// 库存调拨单状态（0061）：只有已完成与已红冲两个终态，无草稿/审批/在途
    StockTransferStatus {
        Done => "done",
        Reversed => "reversed",
    }
}
crate::db_enum! {
    /// 库存盘点单状态（0062）：与调拨同族，只有两个终态（§8.1）
    StockCountStatus {
        Done => "done",
        Reversed => "reversed",
    }
}
crate::db_enum! {
    /// 损耗单状态（0062）：与调拨同族，只有两个终态（§8.1）
    StockLossStatus {
        Done => "done",
        Reversed => "reversed",
    }
}
crate::db_enum! {
    /// 损耗类型（0062，§7.1）：烘干、晾晒、筛选除杂、自然损耗、霉变报损、运输损耗、其他。
    /// 前后水分只在 drying / sunning 时允许录入，只做追溯不参与扣重。
    StockLossType {
        Drying => "drying",
        Sunning => "sunning",
        Screening => "screening",
        Natural => "natural",
        Mold => "mold",
        Transport => "transport",
        Other => "other",
    }
}
crate::db_enum! {
    /// 损耗计算方式（0062，§7.1）：前后重量相减，或直接登记损耗量
    StockLossCalcMode {
        BeforeAfter => "before_after",
        Direct => "direct",
    }
}
crate::db_enum! {
    /// 商品类型（0068，§9.8 `grain_variety.kind`）：原料、成品、副产品、一般商品。
    /// 存量粮食默认按原料迁移；非粮商品可建成一般商品，加工产出可显式选成品/副产品。
    ProductKind {
        Raw => "raw",
        Finished => "finished",
        Byproduct => "byproduct",
        Goods => "goods",
    }
}

crate::db_enum! {
    /// 商品基本单位（0068，§9.8 `grain_variety.base_unit`）：公斤、件、袋。
    /// 首期库存流水仍统一按 0.1kg 记账；本列主要用于商品档案展示和后续业务模式选择。
    ProductBaseUnit {
        Kg => "kg",
        Piece => "piece",
        Bag => "bag",
    }
}

crate::db_enum! {
    /// 出库计价模式（0066，§9.28 `outbound_order.sale_mode`）：称重或按件。
    /// 按件只是**数钱方式**不同——净重折进 `net_weight_01kg`，库存账仍是同一条流水。
    OutboundSaleMode {
        Weight => "weight",
        Piece => "piece",
    }
}
crate::db_enum! {
    /// 加工单状态（0065，§9.49）：与 `outbound_order` 同族四态——
    /// 上午投料开草稿、下午压榨完填产出重量过账是车间常态，也支持「保存并直接完工」。
    ProcessingStatus {
        Draft => "draft",
        Done => "done",
        Voided => "voided",
        Reversed => "reversed",
    }
}
crate::db_enum! {
    /// 加工产出行角色（0065，§9.51 `processing_output.output_role`）：主产品 / 副产品。
    /// 副产品（油饼、油渣、米糠）同样入仓、同样可售，只是统计口径与出成率归集分开。
    ProcessingOutputRole {
        Main => "main",
        Byproduct => "byproduct",
    }
}

/// 枚举落点登记表。新增枚举不登记 = 不参与校验，`tests` 里的数量断言会拦住。
pub const ENUM_SPECS: &[EnumSpec] = &[
    EnumSpec { rust: "MethodKind", values: MethodKind::VALUES, table: Some("payment_method_def"), column: "kind", ts: None, ts_strict: false },
    EnumSpec { rust: "MethodTone", values: MethodTone::VALUES, table: Some("payment_method_def"), column: "tone", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("payment_method_def"), column: "is_system", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("payment_method_def"), column: "is_active", ts: None, ts_strict: false },
    EnumSpec { rust: "OrderStatus", values: OrderStatus::VALUES, table: Some("weigh_order"), column: "status", ts: Some("OrderStatus"), ts_strict: true },
    EnumSpec { rust: "Role", values: Role::VALUES, table: Some("user_account"), column: "role", ts: Some("Role"), ts_strict: true },
    EnumSpec { rust: "PartyType", values: PartyType::VALUES, table: Some("party"), column: "party_type", ts: Some("PartyType"), ts_strict: true },
    EnumSpec { rust: "PartyStatus", values: PartyStatus::VALUES, table: Some("party"), column: "status", ts: None, ts_strict: false },
    EnumSpec { rust: "CardStatus", values: CardStatus::VALUES, table: Some("card"), column: "status", ts: Some("CardStatus"), ts_strict: true },
    EnumSpec { rust: "WeightSource", values: WeightSource::VALUES, table: Some("weigh_order"), column: "weight_source", ts: Some("WeightSource"), ts_strict: true },
    EnumSpec { rust: "WeightSource", values: WeightSource::VALUES, table: Some("weigh_record"), column: "source", ts: Some("WeightSource"), ts_strict: true },
    EnumSpec { rust: "WeighType", values: WeighType::VALUES, table: Some("weigh_record"), column: "weigh_type", ts: None, ts_strict: false },
    EnumSpec { rust: "WeighDocKind", values: WeighDocKind::VALUES, table: Some("weigh_record"), column: "doc_kind", ts: None, ts_strict: false },
    EnumSpec { rust: "OrderPaymentStatus", values: OrderPaymentStatus::VALUES, table: Some("weigh_order"), column: "payment_status", ts: Some("PaymentStatus"), ts_strict: true },
    EnumSpec { rust: "SettlementPaymentStatus", values: SettlementPaymentStatus::VALUES, table: Some("settlement"), column: "payment_status", ts: Some("PaymentStatus"), ts_strict: false },
    EnumSpec { rust: "SettlementStatus", values: SettlementStatus::VALUES, table: Some("settlement"), column: "status", ts: None, ts_strict: false },
    EnumSpec { rust: "QcDecision", values: QcDecision::VALUES, table: Some("qc_report"), column: "decision", ts: Some("QcDecision"), ts_strict: true },
    EnumSpec { rust: "TestMethod", values: TestMethod::VALUES, table: Some("qc_report"), column: "test_method", ts: Some("TestMethod"), ts_strict: true },
    EnumSpec { rust: "IndicatorUnit", values: IndicatorUnit::VALUES, table: Some("qc_indicator"), column: "unit", ts: Some("IndicatorUnit"), ts_strict: true },
    EnumSpec { rust: "WarehouseKind", values: WarehouseKind::VALUES, table: Some("warehouse"), column: "kind", ts: None, ts_strict: false },
    EnumSpec { rust: "ContactKind", values: ContactKind::VALUES, table: Some("party_contact"), column: "kind", ts: None, ts_strict: false },
    EnumSpec { rust: "AttachmentBizType", values: AttachmentBizType::VALUES, table: Some("attachment"), column: "biz_type", ts: None, ts_strict: false },
    // payment_record.method 自 0047 起是开放外键（见 §9.18），不再是闭集 CHECK，故不登记枚举。
    EnumSpec { rust: "PrintDocType", values: PrintDocType::VALUES, table: Some("print_log"), column: "doc_type", ts: None, ts_strict: false },
    EnumSpec { rust: "PrintChannel", values: PrintChannel::VALUES, table: Some("print_log"), column: "channel", ts: Some("PrintChannel"), ts_strict: true },
    EnumSpec { rust: "PrintResult", values: PrintResult::VALUES, table: Some("print_log"), column: "result", ts: None, ts_strict: false },
    EnumSpec { rust: "PaperKind", values: PaperKind::VALUES, table: Some("print_log"), column: "paper", ts: Some("PaperKind"), ts_strict: true },
    EnumSpec { rust: "DeviceKind", values: DeviceKind::VALUES, table: Some("device_config"), column: "kind", ts: Some("DeviceKind"), ts_strict: true },
    EnumSpec { rust: "DeviceStatus", values: DeviceStatus::VALUES, table: Some("device_config"), column: "last_status", ts: Some("DeviceStatus"), ts_strict: true },
    EnumSpec { rust: "AuditResult", values: AuditResult::VALUES, table: Some("audit_log"), column: "result", ts: None, ts_strict: false },
    EnumSpec { rust: "StockMoveKind", values: StockMoveKind::VALUES, table: Some("stock_movement"), column: "kind", ts: None, ts_strict: false },
    EnumSpec { rust: "StockTransferStatus", values: StockTransferStatus::VALUES, table: Some("stock_transfer"), column: "status", ts: Some("StockTransferStatus"), ts_strict: true },
    // 库存盘点与损耗（0062）：状态与调拨同族两终态；类型/算法/勾选值域三处同源。
    EnumSpec { rust: "StockCountStatus", values: StockCountStatus::VALUES, table: Some("stock_count"), column: "status", ts: Some("StockCountStatus"), ts_strict: true },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("stock_count"), column: "pending_excluded", ts: None, ts_strict: false },
    EnumSpec { rust: "StockLossStatus", values: StockLossStatus::VALUES, table: Some("stock_loss"), column: "status", ts: Some("StockLossStatus"), ts_strict: true },
    EnumSpec { rust: "StockLossType", values: StockLossType::VALUES, table: Some("stock_loss"), column: "loss_type", ts: Some("StockLossType"), ts_strict: true },
    EnumSpec { rust: "StockLossCalcMode", values: StockLossCalcMode::VALUES, table: Some("stock_loss"), column: "calc_mode", ts: Some("StockLossCalcMode"), ts_strict: true },
    // 商品主档（0068，§9.8）：类型/单位/进销角色四列建表带 CHECK。角色两列沿用通用 0/1，
    // 不登记前端严格枚举，保证旧客户端只读也能继续显示。
    EnumSpec { rust: "ProductKind", values: ProductKind::VALUES, table: Some("grain_variety"), column: "kind", ts: None, ts_strict: false },
    EnumSpec { rust: "ProductBaseUnit", values: ProductBaseUnit::VALUES, table: Some("grain_variety"), column: "base_unit", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("grain_variety"), column: "purchase_enabled", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("grain_variety"), column: "sale_enabled", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("product_purchase_profile"), column: "qc_required", ts: None, ts_strict: false },
    // 销售画像复用出库计价模式值域，出库按件档案默认与单据按件模式同语义
    EnumSpec { rust: "OutboundSaleMode", values: OutboundSaleMode::VALUES, table: Some("product_sale_profile"), column: "sale_mode", ts: Some("OutboundSaleMode"), ts_strict: true },
    // 出库计价模式（0066，§9.28）：建表带 CHECK，三处同源必须一起走
    EnumSpec { rust: "OutboundSaleMode", values: OutboundSaleMode::VALUES, table: Some("outbound_order"), column: "sale_mode", ts: Some("OutboundSaleMode"), ts_strict: true },
    // 加工业务（0065，§9.49/§9.51）：状态四态与产出行角色两处同源
    EnumSpec { rust: "ProcessingStatus", values: ProcessingStatus::VALUES, table: Some("processing_order"), column: "status", ts: Some("ProcessingStatus"), ts_strict: true },
    EnumSpec { rust: "ProcessingOutputRole", values: ProcessingOutputRole::VALUES, table: Some("processing_output"), column: "output_role", ts: Some("ProcessingOutputRole"), ts_strict: true },
    EnumSpec { rust: "OutboundKind", values: OutboundKind::VALUES, table: Some("outbound_order"), column: "kind", ts: Some("OutboundKind"), ts_strict: true },
    EnumSpec { rust: "OutboundStatus", values: OutboundStatus::VALUES, table: Some("outbound_order"), column: "status", ts: Some("OutboundStatus"), ts_strict: true },
    EnumSpec { rust: "WeightSource", values: WeightSource::VALUES, table: Some("outbound_order"), column: "weight_source", ts: Some("WeightSource"), ts_strict: true },
    EnumSpec { rust: "OrderPaymentStatus", values: OrderPaymentStatus::VALUES, table: Some("outbound_order"), column: "payment_status", ts: Some("PaymentStatus"), ts_strict: true },
    EnumSpec { rust: "SettingValueType", values: SettingValueType::VALUES, table: Some("app_setting"), column: "value_type", ts: None, ts_strict: false },
    EnumSpec { rust: "CustomFieldType", values: CustomFieldType::VALUES, table: Some("custom_field"), column: "data_type", ts: Some("CustomFieldType"), ts_strict: true },
    // 农户签约与粮款代发（0052/0053）：收款归属从"支付方式"里拆出来，值域同样四处同源。
    EnumSpec { rust: "SettlementPayeeChoice", values: SettlementPayeeChoice::VALUES, table: Some("settlement"), column: "payee_choice", ts: Some("SettlementPayeeChoice"), ts_strict: true },
    EnumSpec { rust: "PayeePurpose", values: PayeePurpose::VALUES, table: Some("payment_record"), column: "payee_purpose", ts: Some("PayeePurpose"), ts_strict: true },
    EnumSpec { rust: "DisbursementOrgStatus", values: DisbursementOrgStatus::VALUES, table: Some("disbursement_org"), column: "status", ts: Some("DisbursementOrgStatus"), ts_strict: true },
    EnumSpec { rust: "DisbursementContractStatus", values: DisbursementContractStatus::VALUES, table: Some("party_disbursement_contract"), column: "status", ts: Some("DisbursementContractStatus"), ts_strict: true },
    // 企业资金账户（0056）：账户性质与启停/默认标记三处同源。
    EnumSpec { rust: "FundAccountType", values: FundAccountType::VALUES, table: Some("fund_account"), column: "bank_account_type", ts: Some("FundAccountType"), ts_strict: true },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("fund_account"), column: "is_default", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("fund_account"), column: "enabled", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("party_bank_account"), column: "is_default", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("party_bank_account"), column: "enabled", ts: None, ts_strict: false },
    // 人工费用引擎（0064_fee_unify，替代 0060 卸货五表）：值域落点见 §9.41–§9.45
    EnumSpec { rust: "FeeDocScope", values: FeeDocScope::VALUES, table: Some("fee_item"), column: "doc_scope", ts: None, ts_strict: false },
    EnumSpec { rust: "FeeCalcUnit", values: FeeCalcUnit::VALUES, table: Some("fee_item"), column: "calc_unit", ts: None, ts_strict: false },
    EnumSpec { rust: "FeePayer", values: FeePayer::VALUES, table: Some("fee_item"), column: "default_payer", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("fee_item"), column: "required_on_create", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("fee_item"), column: "required_on_confirm", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("fee_item"), column: "allow_exempt", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("fee_item"), column: "enabled", ts: None, ts_strict: false },
    EnumSpec { rust: "FeeProviderType", values: FeeProviderType::VALUES, table: Some("fee_provider"), column: "provider_type", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("fee_provider"), column: "enabled", ts: None, ts_strict: false },
    EnumSpec { rust: "FeeDocKind", values: FeeDocKind::VALUES, table: Some("fee_rate"), column: "doc_kind", ts: None, ts_strict: false },
    EnumSpec { rust: "FeeWeightBasis", values: FeeWeightBasis::VALUES, table: Some("fee_rate"), column: "weight_basis", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("fee_rate"), column: "enabled", ts: None, ts_strict: false },
    EnumSpec { rust: "FeeDocKind", values: FeeDocKind::VALUES, table: Some("fee_record"), column: "doc_kind", ts: None, ts_strict: false },
    EnumSpec { rust: "FeeRecordStatus", values: FeeRecordStatus::VALUES, table: Some("fee_record"), column: "status", ts: None, ts_strict: false },
    EnumSpec { rust: "FeeCalcMode", values: FeeCalcMode::VALUES, table: Some("fee_record"), column: "calc_mode", ts: None, ts_strict: false },
    EnumSpec { rust: "ActiveFlag", values: &["0","1"], table: Some("fee_record"), column: "is_exempt", ts: None, ts_strict: false },
    EnumSpec { rust: "FeePaymentStatus", values: FeePaymentStatus::VALUES, table: Some("fee_payment"), column: "status", ts: None, ts_strict: false },
];
