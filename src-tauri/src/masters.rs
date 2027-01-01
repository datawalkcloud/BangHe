//! 基础档案读写（02 §7 M6；03 §9.2 station / §9.3 app_setting / §9.4 user_account /
//! §9.8 grain_variety / §9.9 warehouse+storage_slot / §9.10 price_list）
//!
//! 参数那一块有个特别处：库里只有「键 / 值 JSON / 值类型 / 说明」，界面上的中文名、
//! 分组、控件类型一律在前端 `src/lib/settings-catalog.ts`；只有站点三项（站名 / 地址 /
//! 电话）反过来例外——它们读自 §9.2 的 `station` 行，不占 `app_setting` 键，免得同一份
//! 站点信息存两份。
//!
//! 这是「从 mock 换成真库」的第一块业务读写，顺手把后面各模块要沿用的规矩立在这里：
//!  1. **DTO 字段名与 `src/mock/types.ts` 逐字一致（保持 snake_case，不改 camelCase）**。
//!     页面里 `v.std_moisture_001pct` 这类取数已经写死，换后端时改字段名等于改页面，
//!     而 05 §8 的验收口径是"页面零改动"。[`crate::auth`] 用 camelCase 是因为那份类型
//!     本来就是随登录功能新写的，两边各自对齐自己的前端类型，不冲突。
//!  2. **库里可空、界面只认字符串的列在 SQL 里 `COALESCE` 掉**（站名、电话、货位标签）。
//!     品种的国家基准**反过来保留 NULL**：写 0 会被读成"国标规定水分是 0.00%"，
//!     而 `percent()` 遇到 null 本来就渲染成"—"，不如让它空着等站长来填。
//!  3. **业务校验回中文短句**，不往外抛 SQLite 原文。档案页点保存的是站长，
//!     `UNIQUE constraint failed: grain_variety.code` 对他没有任何意义。
//!  4. **写入一律留审计**；审计写失败不挡保存（与 [`crate::auth`] 同一取舍）。
//!  5. **权限在命令层判**，不靠前端 disabled。`can()` 只管界面显隐（05 §5），
//!     这里再判一次站长岗，前端被改也越不过去；`operator_id` 由会话给出，入参里的那个忽略。

use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::auth::{self, AuthProfile};
use crate::codes::{next_code, stored_code};
use crate::db::{locked, Db};
use crate::domain::enums::{CustomFieldType, PartyType, Role, WarehouseKind};

type Pool = Arc<Mutex<Connection>>;

/// 写档案要求的岗位。与 05 §6.1 给前端的 `setting.write` / `price.edit` 同源，
/// 只是这边是最后一道闸。
const WRITE_ROLE: Role = Role::StationMaster;

fn pool_of(app: &AppHandle) -> Result<Pool, String> {
    app.try_state::<Db>()
        .map(|d| d.shared())
        .ok_or_else(|| "数据库尚未就绪（启动迁移未完成）".to_string())
}

/// 命令层的写入闸门：必须在线，且当前岗位被授予指定 RBAC 权限点
/// （档案/参数/员工走 `setting.write`，价目表走 `price.edit`，出厂默认均只给站长）。
fn operator(app: &AppHandle, permission: &str, what: &str) -> Result<AuthProfile, String> {
    let actor = auth::current_actor(app)
        .ok_or_else(|| "登录已失效，请重新登录后再保存档案".to_string())?;
    let pool = pool_of(app)?;
    let guard = pool.lock().unwrap_or_else(|p| p.into_inner());
    crate::rbac::check_permission(&guard, &actor, permission, what)?;
    Ok(actor)
}

fn now_iso() -> String {
    crate::db::migrate::now_iso()
}

/// `client_info` 与 [`crate::auth`] 同口径：现场排障要区分的是"哪台磅房机改的"，
/// 时间已经在 `at` 列里了，这里再拼一遍毫无意义。
fn client_info() -> String {
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "未知机器".into());
    format!("{host} / banghe {}", env!("CARGO_PKG_VERSION"))
}

/// `audit_log`（§9.21）只插入。`entity` 填表名，`entity_no` 填业务码，
/// 与 mock 层 `auditMaster` 的动作名逐字一致，审计页换真库时不用改筛选条件。
fn audit(
    conn: &Connection,
    actor: &AuthProfile,
    action: &str,
    entity: &str,
    entity_no: &str,
    reason: Option<&str>,
) {
    let result = conn.execute(
        "INSERT INTO audit_log (at, actor_id, actor_name, action, entity, entity_no, reason, result, client_info)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'ok', ?8)",
        params![
            now_iso(),
            actor.id,
            actor.display_name,
            action,
            entity,
            entity_no,
            reason,
            client_info(),
        ],
    );
    if let Err(e) = result {
        eprintln!("[banghe] 档案审计写入失败（{action} {entity} {entity_no}）：{e}");
    }
}

fn is_unique_conflict(e: &rusqlite::Error) -> bool {
    e.to_string().contains("UNIQUE") || e.to_string().contains("constraint failed")
}

// --------------------------------------------------------------------- 读出结构

/// §9.8 品种
#[derive(Debug, Clone, Serialize)]
pub struct Variety {
    pub id: i64,
    pub code: String,
    pub name: String,
    pub category: String,
    pub std_moisture_001pct: Option<i64>,
    pub std_impurity_001pct: Option<i64>,
    pub std_unsound_001pct: Option<i64>,
    pub std_bulk_density: Option<i64>,
    pub reject_moisture_001pct: Option<i64>,
    pub enabled_indicators: Vec<String>,
    pub default_package_deduct_01kg: i64,
    /// 按比例扣包（0.01% 定点）。非空且 > 0 时它赢过上面那个固定公斤数
    pub default_package_deduct_001pct: Option<i64>,
    pub sort_order: i64,
    pub is_active: i64,
    /// 商品类型（0068）：raw 原料 / finished 成品 / byproduct 副产品 / goods 一般商品
    pub kind: String,
    /// 基本计量单位（0068）：kg / piece / bag；首期用于展示与业务模式选择，库存仍按 0.1kg 记账
    pub base_unit: String,
    /// 是否参与进货/收购场景（0068）；存量默认 1，保证老站点下拉与流程不变
    pub purchase_enabled: i64,
    /// 是否参与销售/出库场景（0068）；存量默认 1
    pub sale_enabled: i64,
    /// 进货画像：是否强制质检（非粮商品可关；关闭后检测项目可为空）
    pub qc_required: i64,
    /// 销售画像：按重量 weight / 按件·按袋 piece
    pub sale_mode: String,
    /// 销售画像：默认袋型（可空）
    pub default_bag_type_id: Option<i64>,
    /// 销售画像：默认单件/单袋重量（0.1kg，可空）
    pub default_piece_weight_01kg: Option<i64>,
    /// 站长按 §9.31 给「品种」这个对象加的自定义字段值（含已停用字段的旧值）。
    /// 与 `orders::Party.custom_fields` 同一形状；`map_variety` 一律给空，由取用侧挂上。
    #[serde(default)]
    pub custom_fields: Vec<CustomFieldValue>,
}

/// §9.9 货位。库里没有 `deleted_at`，停用即 `is_active = 0`
#[derive(Debug, Clone, Serialize)]
pub struct Slot {
    pub id: i64,
    pub warehouse_id: i64,
    pub code: String,
    pub label: String,
    pub is_active: i64,
}

/// §9.9 仓房（带下属货位，档案页一屏看完，不再发第二次请求）
#[derive(Debug, Clone, Serialize)]
pub struct Warehouse {
    pub id: i64,
    pub code: String,
    pub name: String,
    /// 类型与容量保留 NULL：后端替它编 `house` / `0` 会让档案页把"没填"演成"填了"
    pub kind: Option<String>,
    pub capacity_ton: Option<i64>,
    // -------------------------------------------------- 库存那一格（§9.23 / 0022 派生）
    // 全部读自 `stock::warehouse_totals`，判据不在这里重写一遍：结存与出库可用量共用同一份，
    // 两处各算一次就是「档案页说还有 300 吨、出库说无货」这种最难归因的错账。
    /// 期初建账量（0.1kg）。NULL＝从没申报过；`Some(0)` 是一句明确的「空仓起账」
    pub opening_01kg: Option<i64>,
    /// 期初登记到哪个品种（`grain_variety.id`）。NULL＝期初没细分品种：仓房总量照计，
    /// 但按品种的出库账面看不见它（界面上要显出来，别让站长以为已经细分过）
    pub opening_variety_id: Option<i64>,
    /// 账面结存（0.1kg）＝ Σ入 − Σ出，含期初
    pub balance_01kg: i64,
    /// 已上磅但还没结算入账的部分：不计入 `balance_01kg`，但真实占容积
    pub pending_in_01kg: i64,
    /// 剩余容量（0.1kg）＝ 核定容量 − 结存 − 待入账。核定容量没填则为 NULL（不替它猜）。
    /// **负数不是错误**：那是一句「这间仓已经超容」的提示，本系统一律不因此拦单
    pub remain_01kg: Option<i64>,
    pub is_active: i64,
    pub slots: Vec<Slot>,
}

/// §9.10 价目。`made_by` 为 NULL 只可能是直接翻库留下的脏行，界面显示"—"
#[derive(Debug, Clone, Serialize)]
pub struct Price {
    pub id: i64,
    pub variety_id: i64,
    pub grade: String,
    pub price_fen_per_ton: i64,
    pub effective_from: String,
    pub effective_to: String,
    pub basis: String,
    pub made_by: Option<i64>,
    pub approved_by: Option<i64>,
    pub remark: Option<String>,
}

/// §9.4 员工。**不含 `password_hash` / `failed_count` / `locked_until`**——
/// 同 [`crate::auth::AuthProfile`] 的理由：能出 WebView 的字段就是可以被改的字段。
#[derive(Debug, Clone, Serialize)]
pub struct Staff {
    pub id: i64,
    pub username: String,
    pub display_name: String,
    pub role: String,
    pub phone: String,
    pub is_active: i64,
    pub last_login_at: Option<String>,
}

/// §9.2 站点（v1 仅一条）
#[derive(Debug, Clone, Serialize)]
pub struct Station {
    pub id: i64,
    pub code: String,
    pub name: String,
    pub address: String,
    pub phone: String,
}

// ----------------------------------------------------------------------- 入参

/// `is_active` 缺省按"启用"处理：新增表单没有这个开关时不该静默建出一条停用的档案
fn enabled() -> i64 {
    1
}

#[derive(Debug, Deserialize)]
pub struct VarietyInput {
    pub id: Option<i64>,
    pub code: String,
    pub name: String,
    #[serde(default)]
    pub category: String,
    pub std_moisture_001pct: Option<i64>,
    pub std_impurity_001pct: Option<i64>,
    pub std_unsound_001pct: Option<i64>,
    pub std_bulk_density: Option<i64>,
    pub reject_moisture_001pct: Option<i64>,
    #[serde(default)]
    pub enabled_indicators: Vec<String>,
    #[serde(default)]
    pub default_package_deduct_01kg: i64,
    /// 按比例扣包（0.01% 定点）；留空＝这档不用比例，按上面那个固定公斤数
    pub default_package_deduct_001pct: Option<i64>,
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default = "enabled")]
    pub is_active: i64,
    /// 以下为 0068 商品主档/画像字段。全部 `Option`：老客户端不传时，更新保留旧值、新建取保守默认，
    /// 保证老版本前端/脚本继续调用同一命令不报错、不改变原有进销行为。
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub base_unit: Option<String>,
    #[serde(default)]
    pub purchase_enabled: Option<i64>,
    #[serde(default)]
    pub sale_enabled: Option<i64>,
    #[serde(default)]
    pub qc_required: Option<i64>,
    #[serde(default)]
    pub sale_mode: Option<String>,
    #[serde(default)]
    pub default_bag_type_id: Option<i64>,
    #[serde(default)]
    pub default_piece_weight_01kg: Option<i64>,
    /// 站长按 §9.31 给品种填的自定义字段值。缺键＝这次不碰值表（与 `PartySaveInput` 同一口径）；
    /// 传了则按该品种当前分类可见的启用字段解释：非空写入、空串清空、不在可见集里的不动。
    #[serde(default)]
    pub custom_values: Option<Vec<CustomFieldValue>>,
}

#[derive(Debug, Deserialize)]
pub struct DeleteVarietyInput {
    pub id: i64,
    /// 前端透传，后端以会话为准忽略
    #[serde(default)]
    pub operator_id: i64,
}

/// 删除仓房入参。与 [`DeleteVarietyInput`] 同形：`operator_id` 前端透传、后端以会话为准忽略。
#[derive(Debug, Deserialize)]
pub struct DeleteWarehouseInput {
    pub id: i64,
    #[serde(default)]
    pub operator_id: i64,
}

/// 删除货位入参，同上。
#[derive(Debug, Deserialize)]
pub struct DeleteSlotInput {
    pub id: i64,
    #[serde(default)]
    pub operator_id: i64,
}

#[derive(Debug, Deserialize)]
pub struct WarehouseInput {
    pub id: Option<i64>,
    pub code: String,
    pub name: String,
    pub kind: String,
    /// 空着就是没核定，落 NULL；`0` 吨是一条明确的"不允许存粮"
    #[serde(default)]
    pub capacity_ton: Option<i64>,
    /// 期初建账（0.1kg；界面按吨录入，换算只在边界发生一次）。**不落 warehouse 表的列**，
    /// 而是落成 §9.23 那笔 `is_opening = 1` 的入库流水（0022）——库存账只有一个账本。
    /// NULL＝从没申报过（不建流水行）；`Some(0)` 是一句明确的「空仓起账」。
    #[serde(default)]
    pub opening_01kg: Option<i64>,
    /// 期初登记到哪个品种（可空＝不细分：仓房总量照计，按品种的出库账面看不见它）
    #[serde(default)]
    pub opening_variety_id: Option<i64>,
    #[serde(default = "enabled")]
    pub is_active: i64,
}

#[derive(Debug, Deserialize)]
pub struct SlotInput {
    pub id: Option<i64>,
    pub warehouse_id: i64,
    pub code: String,
    #[serde(default)]
    pub label: String,
    #[serde(default = "enabled")]
    pub is_active: i64,
}

#[derive(Debug, Deserialize)]
pub struct PriceInput {
    pub id: Option<i64>,
    pub variety_id: i64,
    pub grade: String,
    pub price_fen_per_ton: i64,
    pub effective_from: String,
    pub effective_to: String,
    #[serde(default)]
    pub basis: String,
    pub remark: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct StaffInput {
    pub id: Option<i64>,
    pub username: String,
    pub display_name: String,
    pub role: String,
    #[serde(default)]
    pub phone: String,
    #[serde(default = "enabled")]
    pub is_active: i64,
}

// ------------------------------------------------------------------ 纯库操作
// 全部收 `&Connection`，命令层只负责取锁与会话，测试因此可以不连 Tauri 直接跑。

const VARIETY_COLS: &str = "v.id, v.code, v.name, COALESCE(v.category, ''),
        COALESCE(pp.std_moisture_001pct, v.std_moisture_001pct),
        COALESCE(pp.std_impurity_001pct, v.std_impurity_001pct),
        COALESCE(pp.std_unsound_001pct, v.std_unsound_001pct),
        COALESCE(pp.std_bulk_density, v.std_bulk_density),
        COALESCE(pp.reject_moisture_001pct, v.reject_moisture_001pct),
        COALESCE(pp.enabled_indicators_json, v.enabled_indicators_json, '[]'),
        COALESCE(pp.default_package_deduct_01kg, v.default_package_deduct_01kg, 0),
        COALESCE(pp.default_package_deduct_001pct, v.default_package_deduct_001pct),
        v.sort_order, v.is_active,
        COALESCE(v.kind, 'raw'), COALESCE(v.base_unit, 'kg'),
        COALESCE(v.purchase_enabled, 1), COALESCE(v.sale_enabled, 1),
        COALESCE(pp.qc_required, 1),
        COALESCE(sp.sale_mode, 'weight'), sp.default_bag_type_id, sp.default_piece_weight_01kg";

/// 商品主档读取统一走这三表 LEFT JOIN：即使旧库里画像行暂缺，也回退到主档旧列/保守默认值，
/// 老站点的「品种」在下拉和打印里照常出现（迁移 0068 会回填，但读取侧仍保留兜底）。
const VARIETY_FROM: &str = "grain_variety v
        LEFT JOIN product_purchase_profile pp ON pp.product_id = v.id
        LEFT JOIN product_sale_profile sp ON sp.product_id = v.id";

fn map_variety(r: &rusqlite::Row<'_>) -> rusqlite::Result<Variety> {
    let indicators: String = r.get(9)?;
    Ok(Variety {
        id: r.get(0)?,
        code: r.get(1)?,
        name: r.get(2)?,
        category: r.get(3)?,
        std_moisture_001pct: r.get(4)?,
        std_impurity_001pct: r.get(5)?,
        std_unsound_001pct: r.get(6)?,
        std_bulk_density: r.get(7)?,
        reject_moisture_001pct: r.get(8)?,
        // 脏 JSON 只丢掉指标勾选，不让整个档案页白屏
        enabled_indicators: serde_json::from_str(&indicators).unwrap_or_default(),
        default_package_deduct_01kg: r.get(10)?,
        default_package_deduct_001pct: r.get(11)?,
        sort_order: r.get(12)?,
        is_active: r.get(13)?,
        kind: r.get(14)?,
        base_unit: r.get(15)?,
        purchase_enabled: r.get(16)?,
        sale_enabled: r.get(17)?,
        qc_required: r.get(18)?,
        sale_mode: r.get(19)?,
        default_bag_type_id: r.get(20)?,
        default_piece_weight_01kg: r.get(21)?,
        // 值不在 VARIETY_COLS 里：要另读一张值表，由 `attach_variety_fields` 显式挂，
        // 免得每次内部读品种（价目、化验那边也在读）都白跑一趟
        custom_fields: Vec::new(),
    })
}

/// 给一个品种挂上自定义字段值（含已停用字段的旧值，界面与导出照旧展示）。
fn attach_variety_fields(conn: &Connection, v: &mut Variety) -> Result<(), String> {
    v.custom_fields = custom_field_values(conn, "grain_variety", v.id)?;
    Ok(())
}

pub fn list_varieties(conn: &Connection) -> Result<Vec<Variety>, String> {
    // §3.4 档案表软删除：所有查询必须带 deleted_at IS NULL，没有例外
    let sql = format!(
        "SELECT {VARIETY_COLS} FROM {VARIETY_FROM}
         WHERE v.deleted_at IS NULL ORDER BY v.sort_order, v.code"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取品种失败：{e}"))?;
    let mut rows = stmt
        .query_map([], map_variety)
        .map_err(|e| format!("读取品种失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取品种失败：{e}"))?;
    // 值一次批量读、按品种归堆，不给每个品种单发一条查询（与档案列表同一做法）
    let mut by_variety: std::collections::HashMap<i64, Vec<CustomFieldValue>> = std::collections::HashMap::new();
    for r in list_custom_field_value_rows(conn, "grain_variety")? {
        by_variety.entry(r.entity_id).or_default().push(CustomFieldValue { field_id: r.field_id, value_text: r.value_text });
    }
    for v in rows.iter_mut() {
        v.custom_fields = by_variety.remove(&v.id).unwrap_or_default();
    }
    Ok(rows)
}

fn variety_by_id(conn: &Connection, id: i64) -> Result<Variety, String> {
    let mut row = conn.query_row(
        &format!("SELECT {VARIETY_COLS} FROM {VARIETY_FROM} WHERE v.id = ?1"),
        params![id],
        map_variety,
    ).map_err(|e| format!("品种保存后读取失败：{e}"))?;
    attach_variety_fields(conn, &mut row)?;
    Ok(row)
}

fn ensure_variety_code_free(conn: &Connection, code: &str, self_id: Option<i64>) -> Result<(), String> {
    let taken: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM grain_variety
             WHERE code = ?1 AND deleted_at IS NULL AND (?2 IS NULL OR id <> ?2)",
            params![code, self_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查品种编码失败：{e}"))?;
    if taken > 0 {
        return Err(format!("品种编码「{code}」已存在，编码站内唯一，换一个"));
    }
    Ok(())
}

fn norm_product_flag(v: i64, what: &str) -> Result<i64, String> {
    if v == 0 || v == 1 {
        Ok(v)
    } else {
        Err(format!("{what}只能是 0 或 1"))
    }
}

fn norm_product_kind(s: &str) -> Result<String, String> {
    let v = s.trim();
    if matches!(v, "raw" | "finished" | "byproduct" | "goods") {
        Ok(v.to_string())
    } else {
        Err("商品类型只能是原料/成品/副产品/一般商品".into())
    }
}

fn norm_base_unit(s: &str) -> Result<String, String> {
    let v = s.trim();
    if matches!(v, "kg" | "piece" | "bag") {
        Ok(v.to_string())
    } else {
        Err("基本单位只能是 kg/件/袋".into())
    }
}

fn norm_sale_mode(s: &str) -> Result<String, String> {
    let v = s.trim();
    if matches!(v, "weight" | "piece") {
        Ok(v.to_string())
    } else {
        Err("销售方式只能是按重量或按件/袋".into())
    }
}

/// 商品两张可选画像的写入快照（0068）。主档旧列仍双写，保持旧备份/旧查询可读。
struct ProductProfileWrite<'a> {
    qc_required: i64,
    std_moisture_001pct: Option<i64>,
    std_impurity_001pct: Option<i64>,
    std_unsound_001pct: Option<i64>,
    std_bulk_density: Option<i64>,
    reject_moisture_001pct: Option<i64>,
    enabled_indicators_json: &'a str,
    default_package_deduct_01kg: i64,
    default_package_deduct_001pct: Option<i64>,
    sale_mode: &'a str,
    default_bag_type_id: Option<i64>,
    default_piece_weight_01kg: Option<i64>,
}

fn upsert_product_profiles(conn: &Connection, product_id: i64, p: &ProductProfileWrite<'_>, ts: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO product_purchase_profile (
             product_id, qc_required,
             std_moisture_001pct, std_impurity_001pct, std_unsound_001pct,
             std_bulk_density, reject_moisture_001pct,
             enabled_indicators_json, default_package_deduct_01kg, default_package_deduct_001pct,
             created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)
         ON CONFLICT(product_id) DO UPDATE SET
             qc_required = excluded.qc_required,
             std_moisture_001pct = excluded.std_moisture_001pct,
             std_impurity_001pct = excluded.std_impurity_001pct,
             std_unsound_001pct = excluded.std_unsound_001pct,
             std_bulk_density = excluded.std_bulk_density,
             reject_moisture_001pct = excluded.reject_moisture_001pct,
             enabled_indicators_json = excluded.enabled_indicators_json,
             default_package_deduct_01kg = excluded.default_package_deduct_01kg,
             default_package_deduct_001pct = excluded.default_package_deduct_001pct,
             updated_at = excluded.updated_at",
        params![
            product_id, p.qc_required,
            p.std_moisture_001pct, p.std_impurity_001pct, p.std_unsound_001pct,
            p.std_bulk_density, p.reject_moisture_001pct,
            p.enabled_indicators_json, p.default_package_deduct_01kg, p.default_package_deduct_001pct,
            ts,
        ],
    )
    .map_err(|e| format!("保存商品进货属性失败：{e}"))?;
    conn.execute(
        "INSERT INTO product_sale_profile (
             product_id, sale_mode, default_bag_type_id, default_piece_weight_01kg, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)
         ON CONFLICT(product_id) DO UPDATE SET
             sale_mode = excluded.sale_mode,
             default_bag_type_id = excluded.default_bag_type_id,
             default_piece_weight_01kg = excluded.default_piece_weight_01kg,
             updated_at = excluded.updated_at",
        params![product_id, p.sale_mode, p.default_bag_type_id, p.default_piece_weight_01kg, ts],
    )
    .map_err(|e| format!("保存商品销售属性失败：{e}"))?;
    Ok(())
}

pub fn save_variety(conn: &Connection, actor: &AuthProfile, input: VarietyInput) -> Result<Variety, String> {
    let mut code = input.code.trim().to_uppercase();
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("品种名称必填".into());
    }
    if code.is_empty() {
        code = match input.id {
            Some(id) => stored_code(conn, "SELECT code FROM grain_variety WHERE id = ?1", id, "品种")?,
            None => next_code(conn, "SELECT COUNT(*) FROM grain_variety WHERE code = ?1", "V", 2, "品种")?,
        };
    }
    // 0068 商品主档与双画像：老客户端不传新字段时保留原值 / 取保守默认，原进销行为不变
    let existing = match input.id {
        Some(id) => Some(variety_by_id(conn, id)?),
        None => None,
    };
    let kind = match input.kind.as_deref() {
        Some(s) => norm_product_kind(s)?,
        None => existing.as_ref().map(|v| v.kind.clone()).unwrap_or_else(|| "goods".into()),
    };
    let base_unit = match input.base_unit.as_deref() {
        Some(s) => norm_base_unit(s)?,
        None => existing.as_ref().map(|v| v.base_unit.clone()).unwrap_or_else(|| "kg".into()),
    };
    let purchase_enabled = match input.purchase_enabled {
        Some(v) => norm_product_flag(v, "参与进货")?,
        None => existing.as_ref().map(|v| v.purchase_enabled).unwrap_or(1),
    };
    let sale_enabled = match input.sale_enabled {
        Some(v) => norm_product_flag(v, "参与销售")?,
        None => existing.as_ref().map(|v| v.sale_enabled).unwrap_or(1),
    };
    let qc_required = match input.qc_required {
        Some(v) => norm_product_flag(v, "强制质检")?,
        None => existing.as_ref().map(|v| v.qc_required).unwrap_or(1),
    };
    let sale_mode = match input.sale_mode.as_deref() {
        Some(s) => norm_sale_mode(s)?,
        None => existing.as_ref().map(|v| v.sale_mode.clone()).unwrap_or_else(|| "weight".into()),
    };
    let has_sale_profile_input = input.sale_mode.is_some()
        || input.default_bag_type_id.is_some()
        || input.default_piece_weight_01kg.is_some();
    let default_bag_type_id = if has_sale_profile_input {
        input.default_bag_type_id
    } else {
        existing.as_ref().and_then(|v| v.default_bag_type_id)
    };
    let default_piece_weight_01kg = if has_sale_profile_input {
        input.default_piece_weight_01kg
    } else {
        existing.as_ref().and_then(|v| v.default_piece_weight_01kg)
    };
    if let Some(w) = default_piece_weight_01kg {
        if w <= 0 {
            return Err("默认单件/单袋重量必须大于 0".into());
        }
    }
    if let Some(bid) = default_bag_type_id {
        let exists: i64 = conn
            .query_row("SELECT COUNT(*) FROM bag_type WHERE id = ?1", params![bid], |r| r.get(0))
            .map_err(|e| format!("检查默认袋型失败：{e}"))?;
        if exists == 0 {
            return Err("默认袋型不存在".into());
        }
    }
    // 只有「参与进货且要求质检」才必须勾检测项；非粮商品关掉质检后允许为空
    if purchase_enabled == 1 && qc_required == 1 && input.enabled_indicators.is_empty() {
        return Err("至少勾选一个检测项目，否则化验面板没有可录指标".into());
    }
    let indicators = serde_json::to_string(&input.enabled_indicators)
        .map_err(|e| format!("检测项目序列化失败：{e}"))?;
    let profile = ProductProfileWrite {
        qc_required,
        std_moisture_001pct: input.std_moisture_001pct,
        std_impurity_001pct: input.std_impurity_001pct,
        std_unsound_001pct: input.std_unsound_001pct,
        std_bulk_density: input.std_bulk_density,
        reject_moisture_001pct: input.reject_moisture_001pct,
        enabled_indicators_json: &indicators,
        default_package_deduct_01kg: input.default_package_deduct_01kg,
        default_package_deduct_001pct: input.default_package_deduct_001pct,
        sale_mode: &sale_mode,
        default_bag_type_id,
        default_piece_weight_01kg,
    };

    let ts = now_iso();
    match input.id {
        Some(id) => {
            ensure_variety_code_free(conn, &code, Some(id))?;
            conn.execute(
                "UPDATE grain_variety SET
                    code = ?1, name = ?2, category = NULLIF(?3, ''),
                    std_moisture_001pct = ?4, std_impurity_001pct = ?5, std_unsound_001pct = ?6,
                    std_bulk_density = ?7, reject_moisture_001pct = ?8,
                    enabled_indicators_json = ?9, default_package_deduct_01kg = ?10,
                    default_package_deduct_001pct = ?11,
                    sort_order = ?12, is_active = ?13, updated_at = ?14,
                    kind = ?15, base_unit = ?16, purchase_enabled = ?17, sale_enabled = ?18
                 WHERE id = ?19 AND deleted_at IS NULL",
                params![
                    code, name, input.category,
                    input.std_moisture_001pct, input.std_impurity_001pct, input.std_unsound_001pct,
                    input.std_bulk_density, input.reject_moisture_001pct,
                    indicators, input.default_package_deduct_01kg,
                    input.default_package_deduct_001pct,
                    input.sort_order, input.is_active, &ts,
                    &kind, &base_unit, purchase_enabled, sale_enabled, id,
                ],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("品种编码「{code}」已存在，编码站内唯一，换一个")
                } else {
                    format!("品种保存失败：{e}")
                }
            })?;
            upsert_product_profiles(conn, id, &profile, &ts)?;
            // 值按**保存后**的分类过滤：这一枪顺手改了 category 时，新分类下可见的必填字段
            // 要一起判、可见的格要一起写（与 `save_party` 同一条）。先读一次拿到落库后的
            // category，再写值，最后重读一次把值带上——三次都是主键点查，比把 UPDATE 的
            // SET 列再拼一遍好读，也不会出现"值写进去了但返回的行没带值"。
            let saved = variety_by_id(conn, id)?;
            if let Some(cv) = &input.custom_values {
                apply_custom_field_values(conn, "grain_variety", id, &saved.category, cv)?;
            }
            let row = variety_by_id(conn, id)?;
            audit(conn, actor, "variety.update", "grain_variety", &code, None);
            Ok(row)
        }
        None => {
            ensure_variety_code_free(conn, &code, None)?;
            conn.execute(
                "INSERT INTO grain_variety (
                    code, name, category, std_moisture_001pct, std_impurity_001pct,
                    std_unsound_001pct, std_bulk_density, reject_moisture_001pct,
                    enabled_indicators_json, default_package_deduct_01kg,
                    default_package_deduct_001pct, sort_order,
                    is_active, created_at, kind, base_unit, purchase_enabled, sale_enabled)
                 VALUES (?1, ?2, NULLIF(?3, ''), ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
                params![
                    code, name, input.category,
                    input.std_moisture_001pct, input.std_impurity_001pct, input.std_unsound_001pct,
                    input.std_bulk_density, input.reject_moisture_001pct,
                    indicators, input.default_package_deduct_01kg,
                    input.default_package_deduct_001pct, input.sort_order,
                    input.is_active, &ts,
                    &kind, &base_unit, purchase_enabled, sale_enabled,
                ],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("品种编码「{code}」已存在，编码站内唯一，换一个")
                } else {
                    format!("品种保存失败：{e}")
                }
            })?;
            let new_id = conn.last_insert_rowid();
            upsert_product_profiles(conn, new_id, &profile, &ts)?;
            // 新品种不是"零等级"：立刻按默认模板补齐，站长随后可增删改。同一事务内，
            // 与品种一起提交，绝不会出现"品种建好了但等级下拉空着"的半截态。
            seed_default_grades(conn, new_id)?;
            if let Some(cv) = &input.custom_values {
                // 新品种的 category 可能为空串（NULLIF 落 NULL），空分类照样能落"不限范围"的字段
                let saved = variety_by_id(conn, new_id)?;
                apply_custom_field_values(conn, "grain_variety", new_id, &saved.category, cv)?;
            }
            let row = variety_by_id(conn, new_id)?;
            audit(conn, actor, "variety.create", "grain_variety", &code, None);
            Ok(row)
        }
    }
}

/// 删除品种（§3.4 档案表软删除：置 `deleted_at`，历史单据照旧能读回品种名）。
///
/// 先查引用：品种一旦被价目表 / 磅单 / 化验单挂过，就不能删——删掉会让历史价目与
/// 台账找不到品种来源，那种只能「停用」（`is_active = 0`，留档保追溯）。这与设备删
/// 除同一套纪律：有业务历史的拒删，只允许清理错录。
pub fn delete_variety(conn: &Connection, actor: &AuthProfile, id: i64) -> Result<Variety, String> {
    let row = variety_by_id(conn, id)?;
    let refs = |sql: &str| -> Result<i64, String> {
        conn.query_row(sql, params![id], |r| r.get(0))
            .map_err(|e| format!("检查品种引用失败：{e}"))
    };
    let in_price = refs("SELECT COUNT(*) FROM price_list WHERE variety_id = ?1")?;
    let in_order = refs("SELECT COUNT(*) FROM weigh_order WHERE variety_id = ?1")?;
    let in_qc = refs("SELECT COUNT(*) FROM qc_report WHERE variety_id = ?1")?;
    if in_price > 0 || in_order > 0 || in_qc > 0 {
        let mut parts: Vec<String> = Vec::new();
        if in_price > 0 {
            parts.push(format!("价目表 {in_price} 条"));
        }
        if in_order > 0 {
            parts.push(format!("磅单 {in_order} 条"));
        }
        if in_qc > 0 {
            parts.push(format!("化验单 {in_qc} 条"));
        }
        let reason = format!(
            "品种「{}」仍被{}引用，不能删除；如不再使用请改为「停用」",
            row.name,
            parts.join("、")
        );
        audit(conn, actor, "variety.delete", "grain_variety", &row.code, Some(&reason));
        return Err(reason);
    }
    conn.execute(
        "UPDATE grain_variety SET deleted_at = ?1, is_active = 0, updated_at = ?1
         WHERE id = ?2 AND deleted_at IS NULL",
        params![now_iso(), id],
    )
    .map_err(|e| format!("品种删除失败：{e}"))?;
    audit(conn, actor, "variety.delete", "grain_variety", &row.code, None);
    Ok(row)
}

const SLOT_COLS: &str = "id, warehouse_id, code, COALESCE(label, code), is_active";

fn map_slot(r: &rusqlite::Row<'_>) -> rusqlite::Result<Slot> {
    Ok(Slot {
        id: r.get(0)?,
        warehouse_id: r.get(1)?,
        code: r.get(2)?,
        label: r.get(3)?,
        is_active: r.get(4)?,
    })
}

fn list_slots(conn: &Connection) -> Result<Vec<Slot>, String> {
    let sql = format!("SELECT {SLOT_COLS} FROM storage_slot ORDER BY warehouse_id, code");
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取货位失败：{e}"))?;
    let rows = stmt
        .query_map([], map_slot)
        .map_err(|e| format!("读取货位失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取货位失败：{e}"))?;
    Ok(rows)
}

pub fn list_warehouses(conn: &Connection) -> Result<Vec<Warehouse>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, code, name, kind, capacity_ton, is_active
             FROM warehouse WHERE deleted_at IS NULL ORDER BY code",
        )
        .map_err(|e| format!("读取仓房失败：{e}"))?;
    let heads: Vec<(i64, String, String, Option<String>, Option<i64>, i64)> = stmt
        .query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
        })
        .map_err(|e| format!("读取仓房失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取仓房失败：{e}"))?;
    // 货位一共几十条，一次取完再挂到各仓房下，省掉 N+1
    let slots = list_slots(conn)?;
    // 库存那一格同理一次取完。判据不在这里重写——结存与出库可用量共用 `stock.rs` 那一份，
    // 两处各算一次就是「档案页说还有 300 吨、出库说无货」这种最难归因的错账。
    let totals = crate::stock::warehouse_totals(conn)?;
    Ok(heads
        .into_iter()
        .map(|(id, code, name, kind, capacity_ton, is_active)| {
            let t = totals.iter().find(|t| t.warehouse_id == id);
            let (balance_01kg, pending_in_01kg) = (
                t.map(|t| t.balance_01kg).unwrap_or(0),
                t.map(|t| t.pending_in_01kg).unwrap_or(0),
            );
            Warehouse {
                slots: slots.iter().filter(|s| s.warehouse_id == id).cloned().collect(),
                opening_01kg: t.and_then(|t| t.opening_01kg),
                opening_variety_id: t.and_then(|t| t.opening_variety_id),
                balance_01kg,
                pending_in_01kg,
                // 1 吨 = 10000 个 0.1kg；容量没核定就留 NULL，不替站长猜一个"能装多少"
                remain_01kg: capacity_ton.map(|c| c * 10_000 - balance_01kg - pending_in_01kg),
                id,
                code,
                name,
                kind,
                capacity_ton,
                is_active,
            }
        })
        .collect())
}

fn warehouse_by_id(conn: &Connection, id: i64) -> Result<Warehouse, String> {
    list_warehouses(conn)?
        .into_iter()
        .find(|w| w.id == id)
        .ok_or_else(|| "仓房保存后读取失败".to_string())
}

pub fn save_warehouse(conn: &Connection, actor: &AuthProfile, input: WarehouseInput) -> Result<Warehouse, String> {
    let mut code = input.code.trim().to_uppercase();
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("仓房名称必填".into());
    }
    if code.is_empty() {
        code = match input.id {
            Some(id) => stored_code(conn, "SELECT code FROM warehouse WHERE id = ?1", id, "仓房")?,
            None => next_code(conn, "SELECT COUNT(*) FROM warehouse WHERE code = ?1", "CW", 2, "仓房")?,
        };
    }
    if !WarehouseKind::VALUES.contains(&input.kind.as_str()) {
        return Err(format!(
            "仓房类型「{}」不在值域内（{}）",
            input.kind,
            WarehouseKind::VALUES.join(" / ")
        ));
    }
    let taken: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM warehouse
             WHERE code = ?1 AND deleted_at IS NULL AND (?2 IS NULL OR id <> ?2)",
            params![code, input.id],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查仓房编码失败：{e}"))?;
    if taken > 0 {
        return Err(format!("仓房编码「{code}」已存在，换一个"));
    }

    // 一次保存动两张表（warehouse + stock_movement）＋审计，必须一起成或一起滚：
    // 档案存上、库存账没记上，系统就会指着一间压着 1200 吨的库房说它是空的。
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("仓房保存失败：{e}"))?;

    let id = match input.id {
        Some(id) => {
            tx.execute(
                "UPDATE warehouse SET code = ?1, name = ?2, kind = ?3, capacity_ton = ?4,
                        is_active = ?5, updated_at = ?6
                 WHERE id = ?7 AND deleted_at IS NULL",
                params![code, name, input.kind, input.capacity_ton, input.is_active, now_iso(), id],
            )
            .map_err(|e| format!("仓房保存失败：{e}"))?;
            id
        }
        None => {
            tx.execute(
                "INSERT INTO warehouse (code, name, kind, capacity_ton, is_active, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![code, name, input.kind, input.capacity_ton, input.is_active, now_iso()],
            )
            .map_err(|e| format!("仓房保存失败：{e}"))?;
            tx.last_insert_rowid()
        }
    };

    // 期初：写进库存账本（§9.23 的那笔建账流水），不占 warehouse 表的列。
    if let Some(vid) = input.opening_variety_id.filter(|v| *v > 0) {
        let variety: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM grain_variety WHERE id = ?1 AND deleted_at IS NULL",
                params![vid],
                |r| r.get(0),
            )
            .map_err(|e| format!("检查品种失败：{e}"))?;
        if variety == 0 {
            return Err("所选品种不存在或已删除".into());
        }
    }
    let before = crate::stock::opening_01kg(&tx, id)?;
    let mut reason = None;
    if input.opening_01kg != before {
        crate::stock::set_opening(
            &tx,
            actor,
            id,
            input.opening_variety_id.filter(|v| *v > 0),
            input.opening_01kg,
        )?;
        // 基线被改过必须留痕：结存对不上时第一个被问的就是「期初到底填了多少」。
        // 挂在本次保存那一条审计的 reason 上，不另开一行——档案写入「一次操作一条审计」
        // 是 masters_contract 钉住的纪律，多一条就把那条断言改成了测试迁就实现。
        reason = Some(format!(
            "期初建账 {} → {}",
            opening_label(before),
            opening_label(input.opening_01kg)
        ));
    }
    // 回读排在期初之后：档案页与制单下拉拿到的结存/剩余容量必须是这次的最终值
    let row = warehouse_by_id(&tx, id)?;
    audit(
        &tx,
        actor,
        if input.id.is_some() { "warehouse.update" } else { "warehouse.create" },
        "warehouse",
        &code,
        reason.as_deref(),
    );
    tx.commit().map_err(|e| format!("仓房保存提交失败：{e}"))?;
    Ok(row)
}

/// 审计里那句人话：`None` 与 `Some(0)` 必须能区分开（一个是"从没申报过"，一个是"空仓起账"）
fn opening_label(v01kg: Option<i64>) -> String {
    match v01kg {
        None => "未申报".to_string(),
        Some(v) => format!("{:.2} 吨", v as f64 / 10_000.0),
    }
}

fn slot_by_id(conn: &Connection, id: i64) -> Result<Slot, String> {
    list_slots(conn)?
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| "货位保存后读取失败".to_string())
}

pub fn save_slot(conn: &Connection, actor: &AuthProfile, input: SlotInput) -> Result<Slot, String> {
    let mut code = input.code.trim().to_uppercase();
    let warehouse_code = conn
        .query_row(
            "SELECT code FROM warehouse WHERE id = ?1 AND deleted_at IS NULL",
            params![input.warehouse_id],
            |r| r.get::<_, String>(0),
        )
        .map_err(|_| "所属仓房不存在或已删除，货位无法保存".to_string())?;
    if code.is_empty() {
        code = match input.id {
            Some(id) => stored_code(conn, "SELECT code FROM storage_slot WHERE id = ?1", id, "货位")?,
            None => next_code(
                conn,
                "SELECT COUNT(*) FROM storage_slot WHERE code = ?1",
                &format!("{warehouse_code}-"),
                2,
                "货位",
            )?,
        };
    }
    let label = input.label.trim().to_string();
    let result = match input.id {
        Some(id) => conn.execute(
            "UPDATE storage_slot SET warehouse_id = ?1, code = ?2, label = NULLIF(?3, ''), is_active = ?4
             WHERE id = ?5",
            params![input.warehouse_id, code, label, input.is_active, id],
        ),
        None => conn.execute(
            "INSERT INTO storage_slot (warehouse_id, code, label, is_active) VALUES (?1, ?2, NULLIF(?3, ''), ?4)",
            params![input.warehouse_id, code, label, input.is_active],
        ),
    };
    match result {
        Ok(_) => {
            let id = match input.id {
                Some(id) => id,
                None => conn.last_insert_rowid(),
            };
            let row = slot_by_id(conn, id)?;
            audit(
                conn,
                actor,
                if input.id.is_some() { "slot.update" } else { "slot.create" },
                "storage_slot",
                &code,
                None,
            );
            Ok(row)
        }
        // uk_slot(warehouse_id, code) 就活在这一句上
        Err(e) if is_unique_conflict(&e) => Err(format!(
            "该仓房下已有货位「{code}」，同一仓房内货位编码不可重复"
        )),
        Err(e) => Err(format!("货位保存失败：{e}")),
    }
}

/// 删除仓房（§3.4 档案表软删除：置 `deleted_at`，历史磅单的去向照旧能读回仓房名）。
///
/// 先查引用：仓房一旦被磅单、出入库流水或往来单位「常用去向」挂过就不能删——删掉会让
/// 历史台账找不到去向来源，那种只能「停用」（`is_active = 0`）。引用统计把「本仓房下的
/// 货位」一并算进来（磅单可能只登记到货位、没填仓房），任一命中即拒删。全部为 0 时，
/// 连带硬删这些没有历史的货位子行（`storage_slot.warehouse_id` 非空外键，留孤儿货位既
/// 不会被档案页显示、又可能在别处冒出来），再把仓房软删。与品种、设备同一套纪律。
pub fn delete_warehouse(conn: &Connection, actor: &AuthProfile, id: i64) -> Result<Warehouse, String> {
    let row = warehouse_by_id(conn, id)?;
    let refs = |sql: &str| -> Result<i64, String> {
        conn.query_row(sql, params![id], |r| r.get(0))
            .map_err(|e| format!("检查仓房引用失败：{e}"))
    };
    // 「本仓房下的货位」子查询：仓房级与货位级引用一次算全
    const OWN_SLOTS: &str = "(SELECT id FROM storage_slot WHERE warehouse_id = ?1)";
    let in_order = refs(&format!(
        "SELECT COUNT(*) FROM weigh_order WHERE warehouse_id = ?1 OR slot_id IN {OWN_SLOTS}"
    ))?;
    // 期初行**不算**外部引用：它是这间仓房自己的建账基线，不是别人挂上来的单据。
    // 不排掉的话，站长只要填过期初就再也删不掉这间仓（只能停用），而「先清空期初再删」
    // 又是平白多绕一步——所以这里排除、下面连带撤掉。
    let in_move = refs(&format!(
        "SELECT COUNT(*) FROM stock_movement
         WHERE is_opening = 0
            AND (from_warehouse_id = ?1 OR to_warehouse_id = ?1
                 OR from_slot_id IN {OWN_SLOTS} OR to_slot_id IN {OWN_SLOTS})"
    ))?;
    let in_party = refs("SELECT COUNT(*) FROM party WHERE default_warehouse_id = ?1 AND deleted_at IS NULL")?;
    if in_order > 0 || in_move > 0 || in_party > 0 {
        let mut parts: Vec<String> = Vec::new();
        if in_order > 0 {
            parts.push(format!("磅单 {in_order} 张"));
        }
        if in_move > 0 {
            parts.push(format!("出入库流水 {in_move} 条"));
        }
        if in_party > 0 {
            parts.push(format!("往来单位常用去向 {in_party} 处"));
        }
        let reason = format!(
            "仓房「{}」仍被{}引用，不能删除；如不再使用请改为「停用」",
            row.name,
            parts.join("、")
        );
        audit(conn, actor, "warehouse.delete", "warehouse", &row.code, Some(&reason));
        return Err(reason);
    }
    conn.execute("DELETE FROM storage_slot WHERE warehouse_id = ?1", params![id])
        .map_err(|e| format!("仓房删除失败：{e}"))?;
    // 期初行随仓房一起撤掉（留着一行指向已删仓房的流水，结存矩阵里会冒出一格没有主人的货）
    conn.execute(
        "DELETE FROM stock_movement WHERE is_opening = 1 AND to_warehouse_id = ?1",
        params![id],
    )
    .map_err(|e| format!("仓房删除失败：{e}"))?;
    conn.execute(
        "UPDATE warehouse SET deleted_at = ?1, is_active = 0, updated_at = ?1
         WHERE id = ?2 AND deleted_at IS NULL",
        params![now_iso(), id],
    )
    .map_err(|e| format!("仓房删除失败：{e}"))?;
    audit(conn, actor, "warehouse.delete", "warehouse", &row.code, None);
    Ok(row)
}

/// 删除货位。`storage_slot` 没有 `deleted_at` 列（§9.9 停用即 `is_active = 0`），
/// 因此这里走硬删，与设备删除同一取舍：先查引用，被历史单据挂过的拒删、只允许「停用」，
/// 干净的错录才真删。货位是叶子、无子表，删了不留悬空引用。
pub fn delete_slot(conn: &Connection, actor: &AuthProfile, id: i64) -> Result<Slot, String> {
    let row = slot_by_id(conn, id)?;
    let refs = |sql: &str| -> Result<i64, String> {
        conn.query_row(sql, params![id], |r| r.get(0))
            .map_err(|e| format!("检查货位引用失败：{e}"))
    };
    let in_order = refs("SELECT COUNT(*) FROM weigh_order WHERE slot_id = ?1")?;
    let in_move =
        refs("SELECT COUNT(*) FROM stock_movement WHERE from_slot_id = ?1 OR to_slot_id = ?1")?;
    if in_order > 0 || in_move > 0 {
        let mut parts: Vec<String> = Vec::new();
        if in_order > 0 {
            parts.push(format!("磅单 {in_order} 张"));
        }
        if in_move > 0 {
            parts.push(format!("出入库流水 {in_move} 条"));
        }
        let reason = format!(
            "货位「{}」仍被{}引用，不能删除；如不再使用请改为「停用」",
            row.label,
            parts.join("、")
        );
        audit(conn, actor, "slot.delete", "storage_slot", &row.code, Some(&reason));
        return Err(reason);
    }
    conn.execute("DELETE FROM storage_slot WHERE id = ?1", params![id])
        .map_err(|e| format!("货位删除失败：{e}"))?;
    audit(conn, actor, "slot.delete", "storage_slot", &row.code, None);
    Ok(row)
}

const PRICE_COLS: &str = "id, variety_id, grade, price_fen_per_ton, effective_from,
        effective_to, COALESCE(basis, ''), made_by, approved_by, remark";

fn map_price(r: &rusqlite::Row<'_>) -> rusqlite::Result<Price> {
    Ok(Price {
        id: r.get(0)?,
        variety_id: r.get(1)?,
        grade: r.get(2)?,
        price_fen_per_ton: r.get(3)?,
        effective_from: r.get(4)?,
        effective_to: r.get(5)?,
        basis: r.get(6)?,
        made_by: r.get(7)?,
        approved_by: r.get(8)?,
        remark: r.get(9)?,
    })
}

pub fn list_prices(conn: &Connection) -> Result<Vec<Price>, String> {
    let sql = format!(
        "SELECT {PRICE_COLS} FROM price_list
         WHERE deleted_at IS NULL ORDER BY effective_from DESC, variety_id, grade"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取价目失败：{e}"))?;
    let rows = stmt
        .query_map([], map_price)
        .map_err(|e| format!("读取价目失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取价目失败：{e}"))?;
    Ok(rows)
}

fn price_by_id(conn: &Connection, id: i64) -> Result<Price, String> {
    conn.query_row(
        &format!("SELECT {PRICE_COLS} FROM price_list WHERE id = ?1"),
        params![id],
        map_price,
    )
    .map_err(|e| format!("价目保存后读取失败：{e}"))
}

pub fn save_price(conn: &Connection, actor: &AuthProfile, input: PriceInput) -> Result<Price, String> {
    if input.price_fen_per_ton <= 0 {
        return Err("单价必须大于 0".into());
    }
    if input.effective_from > input.effective_to {
        return Err("生效起始日不能晚于截止日".into());
    }
    let variety: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM grain_variety WHERE id = ?1 AND deleted_at IS NULL",
            params![input.variety_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查品种失败：{e}"))?;
    if variety == 0 {
        return Err("所选品种不存在或已删除".into());
    }

    // 等级必须属于该品种的字典（§9.29）。从前 save_price 完全不校验 grade，写死枚举只在
    // 磅单/出库侧挡；价目这一侧一旦放开自定义，就得在这里也钉住，否则能发出品种根本不
    // 存在的等级、结算按 (品种,等级) 取价取到孤儿行。variety_id 非空，必走字典校验。
    if let Some(names) = grade_names_for(conn, Some(input.variety_id))? {
        if !names.iter().any(|n| n == &input.grade) {
            return Err(format!(
                "等级「{}」不属于该品种（当前可选：{}）",
                input.grade,
                if names.is_empty() { "尚未配置等级，请先到品种档案添加".to_string() } else { names.join(" / ") }
            ));
        }
    }

    // §9.10：重叠校验放服务层（SQLite 的排除型约束表达力不足）。
    // 标准区间相交判据：a.from <= b.to AND b.from <= a.to，改自己那条时要按 id 排除。
    let clash: Option<(String, String)> = conn
        .query_row(
            "SELECT effective_from, effective_to FROM price_list
             WHERE deleted_at IS NULL AND variety_id = ?1 AND grade = ?2
               AND effective_from <= ?4 AND ?3 <= effective_to
               AND (?5 IS NULL OR id <> ?5)
             LIMIT 1",
            params![input.variety_id, input.grade, input.effective_from, input.effective_to, input.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();
    if let Some((from, to)) = clash {
        return Err(format!(
            "{} 在 {from} ~ {to} 已经有一条生效价，区间重叠。调价请先给旧价填截止日，再发新价",
            input.grade
        ));
    }

    match input.id {
        Some(id) => {
            conn.execute(
                "UPDATE price_list SET variety_id = ?1, grade = ?2, price_fen_per_ton = ?3,
                        effective_from = ?4, effective_to = ?5, basis = ?6, remark = ?7,
                        approved_by = ?8
                 WHERE id = ?9 AND deleted_at IS NULL",
                params![
                    input.variety_id, input.grade, input.price_fen_per_ton,
                    input.effective_from, input.effective_to, input.basis, input.remark,
                    actor.id, id,
                ],
            )
            .map_err(|e| format!("价目保存失败：{e}"))?;
            let row = price_by_id(conn, id)?;
            audit(
                conn,
                actor,
                "price.update",
                "price_list",
                &format!("{}/{}", input.variety_id, input.grade),
                Some(&input.basis),
            );
            Ok(row)
        }
        None => {
            conn.execute(
                "INSERT INTO price_list (variety_id, grade, price_fen_per_ton, effective_from,
                        effective_to, basis, made_by, approved_by, remark, created_at, created_by)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8, ?9, ?7)",
                params![
                    input.variety_id, input.grade, input.price_fen_per_ton,
                    input.effective_from, input.effective_to, input.basis,
                    actor.id, input.remark, now_iso(),
                ],
            )
            .map_err(|e| format!("价目保存失败：{e}"))?;
            let row = price_by_id(conn, conn.last_insert_rowid())?;
            audit(
                conn,
                actor,
                "price.create",
                "price_list",
                &format!("{}/{}", input.variety_id, input.grade),
                Some(&input.basis),
            );
            Ok(row)
        }
    }
}

const STAFF_COLS: &str = "id, username, display_name, role, COALESCE(phone, ''), is_active, last_login_at";

fn map_staff(r: &rusqlite::Row<'_>) -> rusqlite::Result<Staff> {
    Ok(Staff {
        id: r.get(0)?,
        username: r.get(1)?,
        display_name: r.get(2)?,
        role: r.get(3)?,
        phone: r.get(4)?,
        is_active: r.get(5)?,
        last_login_at: r.get(6)?,
    })
}

pub fn list_staff(conn: &Connection) -> Result<Vec<Staff>, String> {
    let sql = format!(
        "SELECT {STAFF_COLS} FROM user_account
         WHERE deleted_at IS NULL ORDER BY is_active DESC, id"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取员工失败：{e}"))?;
    let rows = stmt
        .query_map([], map_staff)
        .map_err(|e| format!("读取员工失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取员工失败：{e}"))?;
    Ok(rows)
}

fn staff_by_id(conn: &Connection, id: i64) -> Result<Staff, String> {
    conn.query_row(
        &format!("SELECT {STAFF_COLS} FROM user_account WHERE id = ?1"),
        params![id],
        map_staff,
    )
    .map_err(|e| format!("员工保存后读取失败：{e}"))
}

pub fn save_staff(conn: &Connection, actor: &AuthProfile, input: StaffInput) -> Result<Staff, String> {
    let mut username = input.username.trim().to_lowercase();
    let display_name = input.display_name.trim().to_string();
    if display_name.is_empty() {
        return Err("员工姓名必填".into());
    }
    if username.is_empty() {
        username = match input.id {
            Some(id) => stored_code(conn, "SELECT username FROM user_account WHERE id = ?1", id, "员工")?,
            None => next_code(
                conn,
                "SELECT COUNT(*) FROM user_account WHERE username = ?1",
                "u",
                2,
                "登录名",
            )?,
        };
    }
    if !Role::VALUES.contains(&input.role.as_str()) {
        return Err(format!("岗位「{}」不在值域内", input.role));
    }
    let taken: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM user_account
             WHERE username = ?1 AND deleted_at IS NULL AND (?2 IS NULL OR id <> ?2)",
            params![username, input.id],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查登录名失败：{e}"))?;
    if taken > 0 {
        return Err(format!("登录名「{username}」已被占用，换一个"));
    }

    match input.id {
        Some(id) => {
            // 全站最后一名在职站长不能被停用或改岗：授权类操作（作废 / 红冲 / 补打）
            // 只认站长密码，改完就没人在磅房里能签这个字了。
            if input.is_active == 0 || input.role != WRITE_ROLE.to_string() {
                let others: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM user_account
                         WHERE deleted_at IS NULL AND is_active = 1 AND role = ?1 AND id <> ?2",
                        params![WRITE_ROLE.to_string(), id],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("检查站长在岗情况失败：{e}"))?;
                let is_master: bool = conn
                    .query_row(
                        "SELECT role = ?1 AND is_active = 1 FROM user_account WHERE id = ?2",
                        params![WRITE_ROLE.to_string(), id],
                        |r| r.get::<_, i64>(0),
                    )
                    .unwrap_or(0)
                    == 1;
                if is_master && others == 0 {
                    return Err("这是最后一名在职站长，停用或改岗后无人能授权，请先设好接班人".into());
                }
            }
            conn.execute(
                "UPDATE user_account SET display_name = ?1, role = ?2, phone = NULLIF(?3, ''),
                        is_active = ?4, updated_at = ?5
                 WHERE id = ?6 AND deleted_at IS NULL",
                params![display_name, input.role, input.phone, input.is_active, now_iso(), id],
            )
            .map_err(|e| format!("员工保存失败：{e}"))?;
            let row = staff_by_id(conn, id)?;
            audit(conn, actor, "staff.update", "user_account", &row.username, None);
            Ok(row)
        }
        None => {
            // 新员工落占位哈希：进得来（只认装机初始密码）、且首登必改
            // ——同 `0003_seed_superadmin.sql` 那条路，见 crate::auth 模块头规矩 5。
            conn.execute(
                "INSERT INTO user_account (username, display_name, password_hash, role, phone,
                        must_change_pwd, is_active, created_at)
                 VALUES (?1, ?2, ?3, ?4, NULLIF(?5, ''), 1, ?6, ?7)",
                params![
                    username, display_name, auth::PWD_UNSET, input.role, input.phone,
                    input.is_active, now_iso()
                ],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("登录名「{username}」已被占用，换一个")
                } else {
                    format!("员工保存失败：{e}")
                }
            })?;
            let row = staff_by_id(conn, conn.last_insert_rowid())?;
            audit(conn, actor, "staff.create", "user_account", &row.username, None);
            Ok(row)
        }
    }
}

pub fn get_station(conn: &Connection) -> Result<Station, String> {
    conn.query_row(
        "SELECT id, code, name, COALESCE(address, ''), COALESCE(phone, '')
         FROM station WHERE is_active = 1 ORDER BY id LIMIT 1",
        [],
        |r| {
            Ok(Station {
                id: r.get(0)?,
                code: r.get(1)?,
                name: r.get(2)?,
                address: r.get(3)?,
                phone: r.get(4)?,
            })
        },
    )
    .map_err(|_| "站点档案尚未初始化，请先在系统设置里填写站名".to_string())
}

pub fn flatten_slots(conn: &Connection) -> Result<Vec<Slot>, String> {
    list_slots(conn)
}

// --------------------------------------------------------------------- 站点参数

/// §9.3 站点参数。库里只有「键 / 值 / 值类型 / 一行说明」，界面上的中文名、分组、
/// 控件类型、单位口径全在 `src/lib/settings-catalog.ts`——那是展示层的字典，
/// 入库就等于把 UI 焊死在数据里，改个文案要跑一次迁移。
#[derive(Debug, Clone, Serialize)]
pub struct Setting {
    pub key: String,
    /// `value_json` 解开后的**标量文本**：`"BD"` → `BD`、`300` → `300`、`true` → `true`。
    /// 前端 `useSetting` 只有 raw / num / bool 三种读法，不该再解一层 JSON。
    pub value: String,
    pub value_type: String,
    pub description: String,
}

/// 站点名称不在 `app_setting`，它在 §9.2 的 `station` 表里。参数页照旧列这一项，
/// 读时合成、写时回 station 行——同一个站名在库里存两份，早晚对不上。
/// 地址 / 电话同理：票头那两行读的是 station 行，不是参数表。
const STATION_NAME_KEY: &str = "station_name";
const STATION_ADDRESS_KEY: &str = "station_address";
const STATION_PHONE_KEY: &str = "station_phone";

fn flatten_json_value(raw: &str) -> String {
    serde_json::from_str::<serde_json::Value>(raw)
        .map(|v| match v {
            serde_json::Value::String(s) => s,
            other => other.to_string(), // bool / int / json 原样成文本给界面
        })
        .unwrap_or_else(|_| raw.to_string())
}

/// 按各键**已有的** `value_type` 把界面文本编码成 `value_json`。
/// 类型是 0001 建表时就 CHECK 死的四选一，界面不能借保存的机会偷改它。
fn encode_setting_value(value_type: &str, raw: &str) -> Result<String, String> {
    let t = raw.trim();
    match value_type {
        "int" => t
            .parse::<i64>()
            .map(|n| n.to_string())
            .map_err(|_| format!("这一项要填整数，「{raw}」读不进去")),
        "bool" => match t.to_lowercase().as_str() {
            "true" | "1" => Ok("true".into()),
            "false" | "0" => Ok("false".into()),
            _ => Err(format!("这一项只有开、关两种值，收到「{raw}」")),
        },
        "json" => serde_json::from_str::<serde_json::Value>(t)
            .map(|v| v.to_string())
            .map_err(|_| "这一项必须是一段合法 JSON".to_string()),
        _ => serde_json::to_string(t).map_err(|e| format!("参数编码失败：{e}")),
    }
}

pub fn list_settings(conn: &Connection) -> Result<Vec<Setting>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT key, value_json, value_type, COALESCE(description, '')
             FROM app_setting ORDER BY key",
        )
        .map_err(|e| format!("读取参数失败：{e}"))?;
    let mut rows: Vec<Setting> = stmt
        .query_map([], |r| {
            Ok(Setting {
                key: r.get(0)?,
                value: flatten_json_value(&r.get::<_, String>(1)?),
                value_type: r.get(2)?,
                description: r.get(3)?,
            })
        })
        .map_err(|e| format!("读取参数失败：{e}"))?
        .filter_map(|r| r.ok())
        .collect();
    // 站点档案没建全时参数页仍要能打得开：三项合成空串，让界面自己提示去补
    let station: Option<(String, String, String)> = conn
        .query_row(
            "SELECT name, COALESCE(address, ''), COALESCE(phone, '')
             FROM station WHERE is_active = 1 ORDER BY id LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok();
    let (name, address, phone) = station.unwrap_or_default();
    rows.insert(
        0,
        Setting {
            key: STATION_NAME_KEY.into(),
            value: name,
            value_type: "string".into(),
            description: "打印抬头与磅单第一行".into(),
        },
    );
    rows.insert(
        1,
        Setting {
            key: STATION_ADDRESS_KEY.into(),
            value: address,
            value_type: "string".into(),
            description: "票头地址行，留空则不打印".into(),
        },
    );
    rows.insert(
        2,
        Setting {
            key: STATION_PHONE_KEY.into(),
            value: phone,
            value_type: "string".into(),
            description: "票头电话行，留空则不打印".into(),
        },
    );
    Ok(rows)
}

#[derive(Debug, Deserialize)]
pub struct SettingInput {
    pub key: String,
    pub value: String,
    /// 打印门禁的结论（"未经真机验证"之类）。只进审计原因，不参与放行判断——
    /// 测不测得到打印机是前端与设备层的事，Rust 侧只负责把话说清楚并留痕。
    pub verify_note: Option<String>,
}

/// 返回**保存后重读的整表**，与 mock 的 `saveSetting` 同签名：
/// 参数页保存后直接换数据源，不必逐键回填本地 state。
pub fn save_setting(conn: &Connection, actor: &AuthProfile, input: SettingInput) -> Result<Vec<Setting>, String> {
    let reason = |old: &str, new: &str| match input.verify_note.as_deref() {
        Some(n) if !n.is_empty() => format!("{old} → {new}（{n}）"),
        _ => format!("{old} → {new}"),
    };
    // 站点三项写回 station 行。列名来自这里的固定匹配，不拼界面输入。
    let station_col = match input.key.as_str() {
        STATION_NAME_KEY => Some(("name", "站点名称", false)),
        STATION_ADDRESS_KEY => Some(("address", "站点地址", true)),
        STATION_PHONE_KEY => Some(("phone", "站点电话", true)),
        _ => None,
    };
    if let Some((col, label, nullable)) = station_col {
        let next = input.value.trim();
        if !nullable && next.is_empty() {
            return Err(format!("{label}不能为空：打印抬头与磅单第一行都要用它"));
        }
        let old: String = conn
            .query_row(
                &format!("SELECT COALESCE({col}, '') FROM station WHERE is_active = 1 ORDER BY id LIMIT 1"),
                [],
                |r| r.get(0),
            )
            .map_err(|_| format!("站点档案尚未初始化，改不了{label}"))?;
        if old != next {
            conn.execute(
                &format!("UPDATE station SET {col} = NULLIF(?1, '') WHERE is_active = 1"),
                params![next],
            )
            .map_err(|e| format!("{label}保存失败：{e}"))?;
            audit(
                conn,
                actor,
                "setting.update",
                "station",
                &input.key,
                Some(&reason(&old, next)),
            );
        }
        return list_settings(conn);
    }
    let (old_json, value_type): (String, String) = conn
        .query_row(
            "SELECT value_json, value_type FROM app_setting WHERE key = ?1",
            params![input.key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| format!("参数「{}」在库里没有这一项", input.key))?;
    let next_json = encode_setting_value(&value_type, &input.value)?;
    conn.execute(
        "UPDATE app_setting SET value_json = ?1, updated_at = ?2, updated_by = ?3 WHERE key = ?4",
        params![next_json, now_iso(), actor.id, input.key],
    )
    .map_err(|e| format!("参数保存失败：{e}"))?;
    audit(
        conn,
        actor,
        "setting.update",
        "app_setting",
        &input.key,
        Some(&reason(&flatten_json_value(&old_json), &flatten_json_value(&next_json))),
    );
    list_settings(conn)
}

// ----------------------------------------------------------------- Tauri 命令

/// 读取一律不校验岗位：档案里的品种/仓房/价目是看板、工作台、单据详情的公共下拉，
/// 连只读岗（viewer）都要能看见。写入才要站长，见 [`operator`]。

#[tauri::command]
pub async fn master_station(app: AppHandle) -> Result<Station, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| get_station(conn)))
        .await
        .map_err(|e| format!("站点读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_varieties(app: AppHandle) -> Result<Vec<Variety>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_varieties(conn)))
        .await
        .map_err(|e| format!("品种读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_warehouses(app: AppHandle) -> Result<Vec<Warehouse>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_warehouses(conn)))
        .await
        .map_err(|e| format!("仓房读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_slots(app: AppHandle) -> Result<Vec<Slot>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| flatten_slots(conn)))
        .await
        .map_err(|e| format!("货位读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_prices(app: AppHandle) -> Result<Vec<Price>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_prices(conn)))
        .await
        .map_err(|e| format!("价目读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_staff(app: AppHandle) -> Result<Vec<Staff>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_staff(conn)))
        .await
        .map_err(|e| format!("员工读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_save_variety(app: AppHandle, input: VarietyInput) -> Result<Variety, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_variety(conn, &actor, input)))
        .await
        .map_err(|e| format!("品种保存任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_delete_variety(app: AppHandle, input: DeleteVarietyInput) -> Result<Variety, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| delete_variety(conn, &actor, input.id)))
        .await
        .map_err(|e| format!("品种删除任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_save_warehouse(app: AppHandle, input: WarehouseInput) -> Result<Warehouse, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_warehouse(conn, &actor, input)))
        .await
        .map_err(|e| format!("仓房保存任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_save_slot(app: AppHandle, input: SlotInput) -> Result<Slot, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_slot(conn, &actor, input)))
        .await
        .map_err(|e| format!("货位保存任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_delete_warehouse(app: AppHandle, input: DeleteWarehouseInput) -> Result<Warehouse, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| delete_warehouse(conn, &actor, input.id)))
        .await
        .map_err(|e| format!("仓房删除任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_delete_slot(app: AppHandle, input: DeleteSlotInput) -> Result<Slot, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| delete_slot(conn, &actor, input.id)))
        .await
        .map_err(|e| format!("货位删除任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_save_price(app: AppHandle, input: PriceInput) -> Result<Price, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "price.edit", "维护价目表")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_price(conn, &actor, input)))
        .await
        .map_err(|e| format!("价目保存任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_save_staff(app: AppHandle, input: StaffInput) -> Result<Staff, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_staff(conn, &actor, input)))
        .await
        .map_err(|e| format!("员工保存任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_settings(app: AppHandle) -> Result<Vec<Setting>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_settings(conn)))
        .await
        .map_err(|e| format!("参数读取任务失败：{e}"))?
}

/// 改参数会立刻影响正在进行的过磅（皮重容差、分度值、判稳窗口），
/// 所以这道闸只在服务端把：前端的 `can("setting.write")` 是体验，不是边界。
#[tauri::command]
pub async fn master_save_setting(app: AppHandle, input: SettingInput) -> Result<Vec<Setting>, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_setting(conn, &actor, input)))
        .await
        .map_err(|e| format!("参数保存任务失败：{e}"))?
}


// ------------------------------------------------------- §9.27 常用语/快捷选项

/// 事由/原因/结论类文本框「点一句人话」的下拉候选（03 §9.27、05 §3）。
/// 落库仍是自由文本，本表只预备选。DTO 字段与 `src/mock/types.ts::QuickOption` 逐字一致。
#[derive(Debug, Clone, Serialize)]
pub struct QuickOption {
    pub id: i64,
    pub kind: String,
    pub label: String,
    pub value: String,
    pub sort_order: i64,
    pub is_active: i64,
}

/// 分类白名单。与前端 `QuickOptionKind`、§9.27 的 kind 值域逐字一致；库里对 `kind`
/// 不加 CHECK（扩一类只改这里 + 前端类型 + 迁移种子，不动表结构）。
pub const QUICK_OPTION_KINDS: [&str; 6] =
    ["void", "price", "reject", "card_retire", "remark", "odor"];

const QUICK_OPTION_COLS: &str = "id, kind, label, value, sort_order, is_active";

fn map_quick_option(r: &rusqlite::Row<'_>) -> rusqlite::Result<QuickOption> {
    Ok(QuickOption {
        id: r.get(0)?,
        kind: r.get(1)?,
        label: r.get(2)?,
        value: r.get(3)?,
        sort_order: r.get(4)?,
        is_active: r.get(5)?,
    })
}

/// 一次读全表（含停用行）：「基础档案 › 常用语/快捷选项」整页维护要看得到停用的，
/// 字段用侧的下拉由前端按 `is_active` 过滤。按 kind、sort_order、id 稳定排序。
pub fn list_quick_options(conn: &Connection) -> Result<Vec<QuickOption>, String> {
    let sql = format!("SELECT {QUICK_OPTION_COLS} FROM quick_option ORDER BY kind, sort_order, id");
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取常用语失败：{e}"))?;
    let rows = stmt
        .query_map([], map_quick_option)
        .map_err(|e| format!("读取常用语失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取常用语失败：{e}"))?;
    Ok(rows)
}

fn quick_option_by_id(conn: &Connection, id: i64) -> Result<QuickOption, String> {
    conn.query_row(
        &format!("SELECT {QUICK_OPTION_COLS} FROM quick_option WHERE id = ?1"),
        params![id],
        map_quick_option,
    )
    .map_err(|e| format!("常用语保存后读取失败：{e}"))
}

#[derive(Debug, Deserialize)]
pub struct QuickOptionInput {
    pub id: Option<i64>,
    pub kind: String,
    pub label: String,
    pub value: String,
    /// 0＝没给排序号，保存时自动排到同类末尾
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default = "enabled")]
    pub is_active: i64,
}

#[derive(Debug, Deserialize)]
pub struct DeleteQuickOptionInput {
    pub id: i64,
    /// 前端透传，后端以会话为准忽略
    #[serde(default)]
    pub operator_id: i64,
}

/// 新增 / 修改一条常用语。只保证分类合法、简称与内容不为空；落库是自由文本不做枚举锁死。
pub fn save_quick_option(
    conn: &Connection,
    actor: &AuthProfile,
    input: QuickOptionInput,
) -> Result<QuickOption, String> {
    let kind = input.kind.trim().to_string();
    let label = input.label.trim().to_string();
    let value = input.value.trim().to_string();
    if !QUICK_OPTION_KINDS.contains(&kind.as_str()) {
        return Err(format!(
            "常用语分类「{kind}」不在值域内（{}）",
            QUICK_OPTION_KINDS.join(" / ")
        ));
    }
    if label.is_empty() {
        return Err("简称必填：下拉清单上就显示这几个字".into());
    }
    if value.is_empty() {
        return Err("完整内容必填：点一下要填进文本框的就是这句话".into());
    }
    let sort_order = if input.sort_order > 0 {
        input.sort_order
    } else {
        conn.query_row(
            "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM quick_option WHERE kind = ?1",
            params![kind],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(1)
    };

    match input.id {
        Some(id) => {
            // 先确认这行在，别对不存在的 id 静默 UPDATE 影响 0 行还回「保存成功」
            quick_option_by_id(conn, id)?;
            conn.execute(
                "UPDATE quick_option SET kind = ?1, label = ?2, value = ?3, sort_order = ?4, is_active = ?5
                 WHERE id = ?6",
                params![kind, label, value, sort_order, input.is_active, id],
            )
            .map_err(|e| format!("常用语保存失败：{e}"))?;
            let row = quick_option_by_id(conn, id)?;
            audit(conn, actor, "quick_option.update", "quick_option", &kind, Some(&label));
            Ok(row)
        }
        None => {
            conn.execute(
                "INSERT INTO quick_option (kind, label, value, sort_order, is_active, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![kind, label, value, sort_order, input.is_active, now_iso()],
            )
            .map_err(|e| format!("常用语保存失败：{e}"))?;
            let row = quick_option_by_id(conn, conn.last_insert_rowid())?;
            audit(conn, actor, "quick_option.create", "quick_option", &kind, Some(&label));
            Ok(row)
        }
    }
}

/// 删除一条常用语（物理删）。单据上存的是那句文本本身，不引用本表行，删了不动历史。
pub fn delete_quick_option(conn: &Connection, actor: &AuthProfile, id: i64) -> Result<QuickOption, String> {
    let row = quick_option_by_id(conn, id)?;
    conn.execute("DELETE FROM quick_option WHERE id = ?1", params![id])
        .map_err(|e| format!("常用语删除失败：{e}"))?;
    audit(conn, actor, "quick_option.delete", "quick_option", &row.kind, Some(&row.label));
    Ok(row)
}

#[tauri::command]
pub async fn master_quick_options(app: AppHandle) -> Result<Vec<QuickOption>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_quick_options(conn)))
        .await
        .map_err(|e| format!("常用语读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_save_quick_option(app: AppHandle, input: QuickOptionInput) -> Result<QuickOption, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_quick_option(conn, &actor, input)))
        .await
        .map_err(|e| format!("常用语保存任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_delete_quick_option(
    app: AppHandle,
    input: DeleteQuickOptionInput,
) -> Result<QuickOption, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| delete_quick_option(conn, &actor, input.id)))
        .await
        .map_err(|e| format!("常用语删除任务失败：{e}"))?
}

// ------------------------------------------------------- §9.29 品种等级字典

/// 新建品种时自动补齐的默认等级模板，也是 0040 给老品种灌的那 5 档。与前端
/// `constants.ts::DEFAULT_GRADE_TEMPLATE` 逐字一致。等级从前是写死的枚举
/// （`orders.rs::GRADES`），现在降级成"开箱即用的起点"：品种建好后站长在档案页
/// 就地增删改（红枣加「通货 / 混枣」等），系统因此可扩展到收粮以外的品类。
pub(crate) const DEFAULT_GRADE_TEMPLATE: [&str; 5] = ["一等", "二等", "三等", "四等", "等外"];

/// 品种的一条等级。DTO 字段与 `src/mock/types.ts::VarietyGrade` 逐字一致。
#[derive(Debug, Clone, Serialize)]
pub struct VarietyGrade {
    pub id: i64,
    pub variety_id: i64,
    pub name: String,
    pub sort_order: i64,
    pub is_active: i64,
}

const VARIETY_GRADE_COLS: &str = "id, variety_id, name, sort_order, is_active";

fn map_variety_grade(r: &rusqlite::Row<'_>) -> rusqlite::Result<VarietyGrade> {
    Ok(VarietyGrade {
        id: r.get(0)?,
        variety_id: r.get(1)?,
        name: r.get(2)?,
        sort_order: r.get(3)?,
        is_active: r.get(4)?,
    })
}

/// 某品种的等级集合（含停用行，档案整页维护要看得到；下拉由前端按 `is_active` 过滤）。
pub fn list_variety_grades(conn: &Connection, variety_id: i64) -> Result<Vec<VarietyGrade>, String> {
    let sql = format!("SELECT {VARIETY_GRADE_COLS} FROM variety_grade WHERE variety_id = ?1 ORDER BY sort_order, id");
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取品种等级失败：{e}"))?;
    let rows = stmt
        .query_map(params![variety_id], map_variety_grade)
        .map_err(|e| format!("读取品种等级失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取品种等级失败：{e}"))?;
    Ok(rows)
}

/// 全部品种的等级整表（含停用行、含停用品种的行）：磅单中心「等级」筛选在未选品种时
/// 要列出跨品种的候选名，一次读全表，不再按品种逐个发 N 次查询。
pub fn list_all_variety_grades(conn: &Connection) -> Result<Vec<VarietyGrade>, String> {
    let sql = format!("SELECT {VARIETY_GRADE_COLS} FROM variety_grade ORDER BY variety_id, sort_order, id");
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取品种等级失败：{e}"))?;
    let rows = stmt
        .query_map([], map_variety_grade)
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取品种等级失败：{e}"))?;
    Ok(rows)
}

/// 某品种**当前可选**（`is_active = 1`）的等级名集合，供各写路径按品种校验。
///
/// - `variety_id` 为 `None`（未定品种）→ 返回 `None`：没有归属品种就没有字典可查，
///   这一档刻意不做值域约束（库里 grade 本就是自由 TEXT），别拿空集合把"还没选品种"的
///   中间态一律挡死。调用方据此跳过校验。
/// - `variety_id` 为 `Some` → 返回该品种启用等级的有序列表（可能为空——品种没配等级时，
///   非空等级一律拒，逼站长先去档案页配）。
pub(crate) fn grade_names_for(conn: &Connection, variety_id: Option<i64>) -> Result<Option<Vec<String>>, String> {
    let Some(vid) = variety_id else { return Ok(None) };
    let mut stmt = conn
        .prepare("SELECT name FROM variety_grade WHERE variety_id = ?1 AND is_active = 1 ORDER BY sort_order, id")
        .map_err(|e| format!("读取品种等级失败：{e}"))?;
    let names = stmt
        .query_map(params![vid], |r| r.get::<_, String>(0))
        .map_err(|e| format!("读取品种等级失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取品种等级失败：{e}"))?;
    Ok(Some(names))
}

/// 给新建品种灌入默认等级模板（`save_variety` 的 INSERT 分支调用）。已在
/// `save_variety` 同一事务里，随品种一起提交。
fn seed_default_grades(conn: &Connection, variety_id: i64) -> Result<(), String> {
    for (i, g) in DEFAULT_GRADE_TEMPLATE.iter().enumerate() {
        conn.execute(
            "INSERT INTO variety_grade (variety_id, name, sort_order, is_active, created_at) VALUES (?1, ?2, ?3, 1, ?4)",
            params![variety_id, g, (i as i64) + 1, now_iso()],
        )
        .map_err(|e| format!("初始化品种等级失败：{e}"))?;
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct VarietyGradeInput {
    pub id: Option<i64>,
    pub variety_id: i64,
    pub name: String,
    /// 0＝没给排序号，保存时自动排到本品种末尾
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default = "enabled")]
    pub is_active: i64,
}

#[derive(Debug, Deserialize)]
pub struct DeleteVarietyGradeInput {
    pub id: i64,
    /// 前端透传，后端以会话为准忽略
    #[serde(default)]
    pub operator_id: i64,
}

fn variety_grade_by_id(conn: &Connection, id: i64) -> Result<VarietyGrade, String> {
    conn.query_row(
        &format!("SELECT {VARIETY_GRADE_COLS} FROM variety_grade WHERE id = ?1"),
        params![id],
        map_variety_grade,
    )
    .map_err(|e| format!("品种等级保存后读取失败：{e}"))
}

/// 新增 / 修改一条品种等级。只保证品种存在、名称不为空；落库是自由文本不做枚举锁死
/// （业务表 grade 列存的就是这串文本本身）。同品种重名由 `uk_variety_grade` 拦下。
pub fn save_variety_grade(
    conn: &Connection,
    actor: &AuthProfile,
    input: VarietyGradeInput,
) -> Result<VarietyGrade, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("等级名称必填".into());
    }
    let variety: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM grain_variety WHERE id = ?1 AND deleted_at IS NULL",
            params![input.variety_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查品种失败：{e}"))?;
    if variety == 0 {
        return Err("所选品种不存在或已删除".into());
    }
    let sort_order = if input.sort_order > 0 {
        input.sort_order
    } else {
        conn.query_row(
            "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM variety_grade WHERE variety_id = ?1",
            params![input.variety_id],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(1)
    };

    match input.id {
        Some(id) => {
            let prev = variety_grade_by_id(conn, id)?;
            // 改名称可能撞同品种另一条：先撞检查回一句人话，别让 SQLite 原文糊到站长脸上
            if name != prev.name {
                let dup: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM variety_grade WHERE variety_id = ?1 AND name = ?2 AND id <> ?3",
                        params![input.variety_id, name, id],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("检查等级重名失败：{e}"))?;
                if dup > 0 {
                    return Err(format!("该品种已有等级「{name}」，换一个"));
                }
            }
            conn.execute(
                "UPDATE variety_grade SET variety_id = ?1, name = ?2, sort_order = ?3, is_active = ?4 WHERE id = ?5",
                params![input.variety_id, name, sort_order, input.is_active, id],
            )
            .map_err(|e| format!("品种等级保存失败：{e}"))?;
            let row = variety_grade_by_id(conn, id)?;
            audit(conn, actor, "variety_grade.update", "variety_grade", &name, Some(&input.variety_id.to_string()));
            Ok(row)
        }
        None => {
            conn.execute(
                "INSERT INTO variety_grade (variety_id, name, sort_order, is_active, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![input.variety_id, name, sort_order, input.is_active, now_iso()],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("该品种已有等级「{name}」，换一个")
                } else {
                    format!("品种等级保存失败：{e}")
                }
            })?;
            let row = variety_grade_by_id(conn, conn.last_insert_rowid())?;
            audit(conn, actor, "variety_grade.create", "variety_grade", &name, Some(&input.variety_id.to_string()));
            Ok(row)
        }
    }
}

/// 删除一条品种等级（物理删）。单据上存的是那串等级文本本身、不引用本表行，删了不动历史；
/// 老单据在报表里仍按原文本计数（`ledger` 会把字典外的历史等级并进来）。
pub fn delete_variety_grade(conn: &Connection, actor: &AuthProfile, id: i64) -> Result<VarietyGrade, String> {
    let row = variety_grade_by_id(conn, id)?;
    conn.execute("DELETE FROM variety_grade WHERE id = ?1", params![id])
        .map_err(|e| format!("品种等级删除失败：{e}"))?;
    audit(conn, actor, "variety_grade.delete", "variety_grade", &row.name, Some(&row.variety_id.to_string()));
    Ok(row)
}

#[tauri::command]
pub async fn master_variety_grades(app: AppHandle, variety_id: i64) -> Result<Vec<VarietyGrade>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_variety_grades(conn, variety_id)))
        .await
        .map_err(|e| format!("品种等级读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_variety_grades_all(app: AppHandle) -> Result<Vec<VarietyGrade>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_all_variety_grades(conn)))
        .await
        .map_err(|e| format!("品种等级读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_save_variety_grade(app: AppHandle, input: VarietyGradeInput) -> Result<VarietyGrade, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_variety_grade(conn, &actor, input)))
        .await
        .map_err(|e| format!("品种等级保存任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_delete_variety_grade(
    app: AppHandle,
    input: DeleteVarietyGradeInput,
) -> Result<VarietyGrade, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| delete_variety_grade(conn, &actor, input.id)))
        .await
        .map_err(|e| format!("品种等级删除任务失败：{e}"))?
}

// ============================================================ §9.30 品种分类字典
// 「类别」这一级的可维护候选字典（03 §9.30、迁移 0041）。品种归属哪一类，仍写回
// `grain_variety.category`（自由 TEXT，存类别名本身）——与等级字典 `variety_grade` 完全同构：
//   · 业务表存文本、不引用字典行 id，删字典行不动历史、票面「货物类别」永不因字典改动断链；
//   · 报表按 `category` 文本 roll-up（多品种先看类别合计）。
// 刻意不建 parent_id 外键：那会与既有 category 并存成两个分类概念（重复轮子）。
// 类别就是上级、品种就是叶子，两级靠 category 分组即成立。

/// 一条品种分类。DTO 字段与 `src/mock/types.ts::VarietyCategory` 逐字一致。
#[derive(Debug, Clone, Serialize)]
pub struct VarietyCategory {
    pub id: i64,
    pub name: String,
    pub sort_order: i64,
    pub is_active: i64,
}

const VARIETY_CATEGORY_COLS: &str = "id, name, sort_order, is_active";

fn map_variety_category(r: &rusqlite::Row<'_>) -> rusqlite::Result<VarietyCategory> {
    Ok(VarietyCategory {
        id: r.get(0)?,
        name: r.get(1)?,
        sort_order: r.get(2)?,
        is_active: r.get(3)?,
    })
}

/// 分类整表（含停用行，档案整页维护要看得到；品种「类别」下拉由前端按 is_active 过滤）。
pub fn list_variety_categories(conn: &Connection) -> Result<Vec<VarietyCategory>, String> {
    let sql = format!("SELECT {VARIETY_CATEGORY_COLS} FROM variety_category ORDER BY sort_order, name");
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取品种分类失败：{e}"))?;
    let rows = stmt
        .query_map([], map_variety_category)
        .map_err(|e| format!("读取品种分类失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取品种分类失败：{e}"))?;
    Ok(rows)
}

#[derive(Debug, Deserialize)]
pub struct VarietyCategoryInput {
    pub id: Option<i64>,
    pub name: String,
    /// 0＝没给排序号，保存时自动排到末尾
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default = "enabled")]
    pub is_active: i64,
}

#[derive(Debug, Deserialize)]
pub struct DeleteVarietyCategoryInput {
    pub id: i64,
    /// 前端透传，后端以会话为准忽略
    #[serde(default)]
    pub operator_id: i64,
}

fn variety_category_by_id(conn: &Connection, id: i64) -> Result<VarietyCategory, String> {
    conn.query_row(
        &format!("SELECT {VARIETY_CATEGORY_COLS} FROM variety_category WHERE id = ?1"),
        params![id],
        map_variety_category,
    )
    .map_err(|e| format!("品种分类保存后读取失败：{e}"))
}

/// 新增 / 修改一条分类。名称必填、全局不重名（撞 `uk_variety_category`）；落库是自由文本，
/// 品种 category 存的就是这串文本本身。与 `save_variety_grade` 同一套软字典纪律。
pub fn save_variety_category(
    conn: &Connection,
    actor: &AuthProfile,
    input: VarietyCategoryInput,
) -> Result<VarietyCategory, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("分类名称必填".into());
    }
    let sort_order = if input.sort_order > 0 {
        input.sort_order
    } else {
        conn.query_row(
            "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM variety_category",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(1)
    };

    match input.id {
        Some(id) => {
            if name != variety_category_by_id(conn, id)?.name {
                let dup: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM variety_category WHERE name = ?1 AND id <> ?2",
                        params![name, id],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("检查分类重名失败：{e}"))?;
                if dup > 0 {
                    return Err(format!("已有同名分类「{name}」，换一个"));
                }
            }
            conn.execute(
                "UPDATE variety_category SET name = ?1, sort_order = ?2, is_active = ?3 WHERE id = ?4",
                params![name, sort_order, input.is_active, id],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("已有同名分类「{name}」，换一个")
                } else {
                    format!("品种分类保存失败：{e}")
                }
            })?;
            let row = variety_category_by_id(conn, id)?;
            audit(conn, actor, "variety_category.update", "variety_category", &name, None);
            Ok(row)
        }
        None => {
            conn.execute(
                "INSERT INTO variety_category (name, sort_order, is_active, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![name, sort_order, input.is_active, now_iso()],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("已有同名分类「{name}」，换一个")
                } else {
                    format!("品种分类保存失败：{e}")
                }
            })?;
            let row = variety_category_by_id(conn, conn.last_insert_rowid())?;
            audit(conn, actor, "variety_category.create", "variety_category", &name, None);
            Ok(row)
        }
    }
}

/// 删除一条分类（物理删，与 `variety_grade` 同口径）。品种 category 存的是那串文本本身、
/// 不引用本表行，删了不动历史；老品种票面仍照旧印它原来的类别，报表也仍按原文本 roll-up。
pub fn delete_variety_category(conn: &Connection, actor: &AuthProfile, id: i64) -> Result<VarietyCategory, String> {
    let row = variety_category_by_id(conn, id)?;
    conn.execute("DELETE FROM variety_category WHERE id = ?1", params![id])
        .map_err(|e| format!("品种分类删除失败：{e}"))?;
    audit(conn, actor, "variety_category.delete", "variety_category", &row.name, None);
    Ok(row)
}

#[tauri::command]
pub async fn master_variety_categories(app: AppHandle) -> Result<Vec<VarietyCategory>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_variety_categories(conn)))
        .await
        .map_err(|e| format!("品种分类读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_save_variety_category(app: AppHandle, input: VarietyCategoryInput) -> Result<VarietyCategory, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_variety_category(conn, &actor, input)))
        .await
        .map_err(|e| format!("品种分类保存任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_delete_variety_category(
    app: AppHandle,
    input: DeleteVarietyCategoryInput,
) -> Result<VarietyCategory, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| delete_variety_category(conn, &actor, input.id)))
        .await
        .map_err(|e| format!("品种分类删除任务失败：{e}"))?
}

// ============================================================ §9.52 袋型字典
// 出库按袋计量的固定规格袋子（03 §9.52、迁移 0067）：袋型名 + 单袋固定重量。
// 与品种分类字典同构的软字典纪律：出库单存 `bag_type_id` 供追溯、同时把当时的
// 袋型名快照写进 `bag_type_name`（改名/停用不动历史票面），单袋重量由服务端按本表
// 取值写进 `piece_weight_01kg`——前端传的重量不作数，固定规格才不会被敲成另一个数。
// 删除有引用的袋型一律拦下并提示改用停用（外键也不是 ON DELETE SET NULL，保留留痕）。

/// 一条袋型。DTO 字段与 `src/mock/types.ts::BagType` 逐字一致。
#[derive(Debug, Clone, Serialize)]
pub struct BagType {
    pub id: i64,
    pub name: String,
    /// 单袋固定重量（0.1kg）：25kg 袋落 250，1 吨袋落 10000
    pub weight_01kg: i64,
    pub remark: Option<String>,
    pub sort_order: i64,
    pub is_active: i64,
}

const BAG_TYPE_COLS: &str = "id, name, weight_01kg, remark, sort_order, is_active";

fn map_bag_type(r: &rusqlite::Row<'_>) -> rusqlite::Result<BagType> {
    Ok(BagType {
        id: r.get(0)?,
        name: r.get(1)?,
        weight_01kg: r.get(2)?,
        remark: r.get(3)?,
        sort_order: r.get(4)?,
        is_active: r.get(5)?,
    })
}

/// 袋型整表（含停用行，维护页要看得到；出库表单下拉由前端按 is_active 过滤）。
pub fn list_bag_types(conn: &Connection) -> Result<Vec<BagType>, String> {
    let sql = format!("SELECT {BAG_TYPE_COLS} FROM bag_type ORDER BY sort_order, name");
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取袋型失败：{e}"))?;
    let rows = stmt
        .query_map([], map_bag_type)
        .map_err(|e| format!("读取袋型失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取袋型失败：{e}"))?;
    Ok(rows)
}

#[derive(Debug, Deserialize)]
pub struct BagTypeInput {
    #[serde(default)]
    pub id: Option<i64>,
    pub name: String,
    /// 单袋固定重量（0.1kg）
    pub weight_01kg: i64,
    #[serde(default)]
    pub remark: Option<String>,
    /// 0＝没给排序号，保存时自动排到末尾
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default = "enabled")]
    pub is_active: i64,
    /// 前端透传，后端以会话为准忽略
    #[serde(default)]
    #[allow(dead_code)]
    pub operator_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct DeleteBagTypeInput {
    pub id: i64,
    /// 前端透传，后端以会话为准忽略
    #[serde(default)]
    #[allow(dead_code)]
    pub operator_id: Option<i64>,
}

fn bag_type_by_id(conn: &Connection, id: i64) -> Result<BagType, String> {
    conn.query_row(
        &format!("SELECT {BAG_TYPE_COLS} FROM bag_type WHERE id = ?1"),
        params![id],
        map_bag_type,
    )
    .map_err(|e| format!("袋型保存后读取失败：{e}"))
}

/// 新增 / 修改一条袋型。名称必填且全局唯一（`uk_bag_type_name`），
/// 单袋重量必须为正（0.1kg）——库存按 袋数 × 单袋重量 扣账，0 或负数算不出净重。
pub fn save_bag_type(conn: &Connection, actor: &AuthProfile, input: BagTypeInput) -> Result<BagType, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("袋型名称必填".into());
    }
    if name.chars().count() > 30 {
        return Err("袋型名称不得超过 30 个字，简写一下（如：吨袋、25kg小袋）".into());
    }
    if input.weight_01kg <= 0 {
        return Err("单袋重量必须大于 0（kg）".into());
    }
    if input.weight_01kg > 100_000_000 {
        return Err("单袋重量超过 10000 吨，请核对单位是否填成了公斤的 10 倍".into());
    }
    let remark = input
        .remark
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let sort_order = if input.sort_order > 0 {
        input.sort_order
    } else {
        conn.query_row(
            "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM bag_type",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(1)
    };

    match input.id {
        Some(id) => {
            if name != bag_type_by_id(conn, id)?.name {
                let dup: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM bag_type WHERE name = ?1 AND id <> ?2",
                        params![name, id],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("检查袋型重名失败：{e}"))?;
                if dup > 0 {
                    return Err(format!("已有同名袋型「{name}」，换一个"));
                }
            }
            conn.execute(
                "UPDATE bag_type SET name = ?1, weight_01kg = ?2, remark = ?3, sort_order = ?4, is_active = ?5 WHERE id = ?6",
                params![name, input.weight_01kg, remark, sort_order, input.is_active, id],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("已有同名袋型「{name}」，换一个")
                } else {
                    format!("袋型保存失败：{e}")
                }
            })?;
            let row = bag_type_by_id(conn, id)?;
            audit(conn, actor, "bag_type.update", "bag_type", &name, None);
            Ok(row)
        }
        None => {
            conn.execute(
                "INSERT INTO bag_type (name, weight_01kg, remark, sort_order, is_active, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![name, input.weight_01kg, remark, sort_order, input.is_active, now_iso()],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("已有同名袋型「{name}」，换一个")
                } else {
                    format!("袋型保存失败：{e}")
                }
            })?;
            let row = bag_type_by_id(conn, conn.last_insert_rowid())?;
            audit(conn, actor, "bag_type.create", "bag_type", &name, None);
            Ok(row)
        }
    }
}

/// 删除一条袋型：被出库单引用过就拒绝（历史票面与审计要认得出这袋是什么），
/// 不需要了请改「停用」——停用只挡住下拉，不删历史引用。
pub fn delete_bag_type(conn: &Connection, actor: &AuthProfile, id: i64) -> Result<BagType, String> {
    let row = bag_type_by_id(conn, id)?;
    let used: i64 = conn
        .query_row(
            "SELECT (SELECT COUNT(*) FROM outbound_order WHERE bag_type_id = ?1)
                  + (SELECT COUNT(*) FROM product_sale_profile WHERE default_bag_type_id = ?1)",
            params![id],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查袋型引用失败：{e}"))?;
    if used > 0 {
        return Err(format!(
            "袋型「{}」已被 {used} 处出库单或商品销售属性引用，不能删除；不需要的话请改为停用",
            row.name
        ));
    }
    conn.execute("DELETE FROM bag_type WHERE id = ?1", params![id])
        .map_err(|e| format!("袋型删除失败：{e}"))?;
    audit(conn, actor, "bag_type.delete", "bag_type", &row.name, None);
    Ok(row)
}

#[tauri::command]
pub async fn master_bag_types(app: AppHandle) -> Result<Vec<BagType>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_bag_types(conn)))
        .await
        .map_err(|e| format!("袋型读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_save_bag_type(app: AppHandle, input: BagTypeInput) -> Result<BagType, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_bag_type(conn, &actor, input)))
        .await
        .map_err(|e| format!("袋型保存任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_delete_bag_type(app: AppHandle, input: DeleteBagTypeInput) -> Result<BagType, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| delete_bag_type(conn, &actor, input.id)))
        .await
        .map_err(|e| format!("袋型删除任务失败：{e}"))?
}

// ============================================================ §9.31 自定义字段字典
//
// 按对象分的字段字典（03 §9.31、§9.32，迁移 0045 把 0043/0044 的 party 专属表泛化过来）。
// 现场要的是「左侧按对象分，每个对象都能加自己的栏」：`entity` 认表名（与
// `weigh_record.doc_kind`、`print_log.doc_type` 同一套说法），`scope_values` 说的是
// 「该对象内部哪些子集」——对 `party` 就是 §9.6 的五类身份，对单据可以是方向/状态。
//
// 目前接通的对象见 `CUSTOM_FIELD_ENTITIES`（`party`、`grain_variety`）。加一个对象要动三处，缺一不可：
//   1. 这个数组里加项；
//   2. 该对象的表单/详情/导出接上 `apply_custom_field_values` 与 `custom_field_values`；
//   3. 该对象若走物理删（如 `delete_slot`），删除路径要手工清值——泛化之后
//      `entity_id` 是多态列，建不了外键，原来 `ON DELETE CASCADE` 那道保险没有了。
// 只加第 1 步就会做出一个"能建字段但值没人写、没人读"的空壳对象。
//
// 一条不能妥协的口径：**停用不删值**。`is_active=0` 只让字段从新建/编辑表单里消失，
// 已填的值原样留在库里，详情页、导出与小票照旧展示——迎检时"去年填的今天还在"
// 比界面少一栏重要得多。真删字段才清值，且删除前数一遍受影响条数写进审计。

// `CustomFieldType` / `PartyType` 已在文件顶部随 `Role`、`WarehouseKind` 一起导入。

/// 已接通的对象。值就是表名；`label` 给界面，`scope` 说明这一列在该对象里指什么。
pub struct CustomFieldEntity {
    pub code: &'static str,
    pub label: &'static str,
    /// `scope_values` 在这个对象里的含义，界面上要写清楚，否则站长不知道勾什么
    pub scope_hint: &'static str,
    /// 是否已接通：false = 界面上灰显「暂未开放」，写接口一律拒
    pub enabled: bool,
}

pub const CUSTOM_FIELD_ENTITIES: &[CustomFieldEntity] = &[
    CustomFieldEntity { code: "party", label: "农户单位", scope_hint: "出现在哪些身份的档案上", enabled: true },
    CustomFieldEntity { code: "grain_variety", label: "品种", scope_hint: "出现在哪些品种分类上", enabled: true },
    CustomFieldEntity { code: "weigh_order", label: "磅单", scope_hint: "出现在哪些磅单上（本轮不限子集）", enabled: true },
];

pub fn custom_field_entity(code: &str) -> Option<&'static CustomFieldEntity> {
    CUSTOM_FIELD_ENTITIES.iter().find(|e| e.code == code)
}

/// 一个自定义字段的定义。DTO 字段与 `src/mock/types.ts::CustomField` 逐字一致。
///
/// `dict_values` / `scope_values` 库里是 JSON 文本列（同 §9.8 `enabled_indicators_json` 的写法），
/// 出参展开成数组，前端不必再解 JSON。
#[derive(Debug, Clone, Serialize)]
pub struct CustomField {
    pub id: i64,
    pub entity: String,
    pub label: String,
    pub data_type: String,
    pub unit: Option<String>,
    pub dict_values: Vec<String>,
    pub scope_values: Vec<String>,
    pub required: i64,
    pub sort_order: i64,
    pub is_active: i64,
    /// 建档人（0044）。0043 那批建出来时还没有这一列，留 `NULL`、界面显示「--」，
    /// 不替没有记录的过去编一个作者出来。姓名由前端 `useStaffNames()` 现查。
    pub created_by: Option<i64>,
    pub created_at: String,
    /// 这栏该填什么的说明（0044）。表单那一格的提示文案吃它。
    pub description: Option<String>,
}

/// 某个对象行上某一栏的值。值统一是字符串，由 `data_type` 决定怎么渲、怎么校验。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomFieldValue {
    pub field_id: i64,
    pub value_text: String,
}

/// 列表侧的批量值行：比 [`CustomFieldValue`] 多带对象坐标，因为列表一次要铺很多行。
#[derive(Debug, Clone, Serialize)]
pub struct CustomFieldValueRow {
    pub entity: String,
    pub entity_id: i64,
    pub field_id: i64,
    pub value_text: String,
}

/// 库里可直接映射的列序；第 13 列 `dict_values` 由取用侧自己接（见下面两处）。
const CUSTOM_FIELD_COLS: &str = "id, entity, label, data_type, unit, scope_values, required, sort_order, is_active, created_by, created_at, description";

fn json_text_list(raw: Option<String>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
}

fn map_custom_field(r: &rusqlite::Row<'_>) -> rusqlite::Result<CustomField> {
    Ok(CustomField {
        id: r.get(0)?,
        entity: r.get(1)?,
        label: r.get(2)?,
        data_type: r.get(3)?,
        unit: r.get(4)?,
        // dict_values 不在 CUSTOM_FIELD_COLS 里：它只在 select 类型有意义，由取用侧按下一列读
        dict_values: Vec::new(),
        scope_values: json_text_list(r.get::<_, Option<String>>(5)?),
        required: r.get(6)?,
        sort_order: r.get(7)?,
        is_active: r.get(8)?,
        created_by: r.get(9)?,
        created_at: r.get(10)?,
        description: r.get(11)?,
    })
}

/// 某对象的字段整表（含停用行）：维护页要看得到停用的，表单侧由前端按 `is_active` 过滤。
pub fn list_custom_fields(conn: &Connection, entity: &str) -> Result<Vec<CustomField>, String> {
    let sql = format!("SELECT {CUSTOM_FIELD_COLS}, dict_values FROM custom_field WHERE entity = ?1 ORDER BY sort_order, id");
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取字段字典失败：{e}"))?;
    let rows = stmt
        .query_map(params![entity], |r| {
            let mut f = map_custom_field(r)?;
            f.dict_values = json_text_list(r.get::<_, Option<String>>(12)?);
            Ok(f)
        })
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取字段字典失败：{e}"))?;
    Ok(rows)
}

fn custom_field_by_id(conn: &Connection, id: i64) -> Result<CustomField, String> {
    conn.query_row(
        &format!("SELECT {CUSTOM_FIELD_COLS}, dict_values FROM custom_field WHERE id = ?1"),
        params![id],
        |r| {
            let mut f = map_custom_field(r)?;
            f.dict_values = json_text_list(r.get::<_, Option<String>>(12)?);
            Ok(f)
        },
    )
    .map_err(|_| "字段不存在，请刷新后重试".to_string())
}

#[derive(Debug, Deserialize)]
pub struct CustomFieldInput {
    pub id: Option<i64>,
    pub entity: String,
    pub label: String,
    pub data_type: String,
    #[serde(default)]
    pub unit: Option<String>,
    #[serde(default)]
    pub dict_values: Vec<String>,
    #[serde(default)]
    pub scope_values: Vec<String>,
    #[serde(default)]
    pub required: i64,
    /// 0＝没给排序号，保存时自动排到末尾
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default = "enabled")]
    pub is_active: i64,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub operator_id: i64,
}

#[derive(Debug, Deserialize)]
pub struct DeleteCustomFieldInput {
    pub id: i64,
    #[serde(default)]
    #[allow(dead_code)]
    pub operator_id: i64,
}

/// 值的长度上限：字段是备注性的档案信息，不是正文。超了直接拒，免得有人把整篇说明塞进一格
/// 再在 CSV 与详情页里撑破版式。
const VALUE_MAX_CHARS: usize = 500;

/// 字段说明的上限（0044）。它要当表单那一格的提示文案用，写成长篇说明会把表单撑变形；
/// 真要说清楚一件事，那是「常用语」和备注的活，不是字段定义。
const DESCRIPTION_MAX_CHARS: usize = 120;

/// 对象必须已接通。灰显占位的对象连写入口都不给，免得做出一堆"字段建了、值没人写"的空壳。
fn ensure_entity_enabled(entity: &str) -> Result<&'static CustomFieldEntity, String> {
    let e = custom_field_entity(entity).ok_or_else(|| format!("对象「{entity}」不在值域内"))?;
    if !e.enabled {
        return Err(format!("「{}」还不能加自定义字段", e.label));
    }
    Ok(e)
}

/// 按字段定义校验并归一一格值。返回 `None` 表示"这格等于没填"，由调用方删行。
///
/// 校验只守**形状**（数字能不能解析、日期是不是 `YYYY-MM-DD`、布尔只有 1/0），
/// 不守字典候选：`select` 的控件在候选为空时会退化成可自造项的下拉（与 `quick_option`
/// 「落库仍是自由文本」同一条口径），历史值也不能因为站长删了某个候选就写不进去。
fn normalize_field_value(field: &CustomField, raw: &str) -> Result<Option<String>, String> {
    let v = raw.trim();
    if v.is_empty() {
        return Ok(None);
    }
    if v.chars().count() > VALUE_MAX_CHARS {
        return Err(format!("「{}」最长 {VALUE_MAX_CHARS} 字，当前 {} 字", field.label, v.chars().count()));
    }
    let ok = match field.data_type.as_str() {
        "number" => v.parse::<f64>().is_ok(),
        "date" => chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").is_ok(),
        "bool" => v == "1" || v == "0",
        _ => true,
    };
    if !ok {
        return Err(match field.data_type.as_str() {
            "number" => format!("「{}」要填数字{}", field.label, field.unit.as_deref().map(|u| format!("（单位：{u}）")).unwrap_or_default()),
            "date" => format!("「{}」要填日期，形如 2026-05-01", field.label),
            _ => format!("「{}」的值格式不对", field.label),
        });
    }
    Ok(Some(v.to_string()))
}

/// 新增 / 修改一个字段。值域全在服务层判：`entity` 必须已接通、`data_type` 必须在
/// [`CustomFieldType`]（库里那列另有 CHECK 兜底）、`scope_values` 必须是该对象认得的子集。
pub fn save_custom_field(
    conn: &Connection,
    actor: &AuthProfile,
    input: CustomFieldInput,
) -> Result<CustomField, String> {
    let ent = ensure_entity_enabled(input.entity.trim())?;
    let label = input.label.trim().to_string();
    if label.is_empty() {
        return Err("字段名称必填：表单、详情页与导出表头都显示它".into());
    }
    if !CustomFieldType::VALUES.contains(&input.data_type.as_str()) {
        return Err(format!(
            "字段类型「{}」不在值域内（{}）",
            input.data_type,
            CustomFieldType::VALUES.join(" / ")
        ));
    }
    let scope_values: Vec<String> = {
        let mut out: Vec<String> = Vec::new();
        for s in input.scope_values.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            if !out.iter().any(|x| x == s) {
                out.push(s.to_string());
            }
        }
        out
    };
    // 子集值域按对象解释：`party` 认 §9.6 五类身份，别的对象将来各自定。
    // **空数组是合法值，含义是「不限子集」**（03 §9.31）。这一维界面上暂时不暴露
    // （现场用不上"同一栏只给某些身份看"），新建一律落空数组；列留着，将来要按身份分档
    // 只加界面、不动表。非空时仍校验值域，别让历史数据或手工写入绕过界面写进野值。
    for s in &scope_values {
        if ent.code == "party" && !PartyType::VALUES.contains(&s.as_str()) {
            return Err(format!("身份「{s}」不在值域内（{}）", PartyType::VALUES.join(" / ")));
        }
    }
    let mut dict_values: Vec<String> = Vec::new();
    for v in input.dict_values.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if !dict_values.iter().any(|x| x == v) {
            dict_values.push(v.to_string());
        }
    }
    let unit = input.unit.map(|u| u.trim().to_string()).filter(|u| !u.is_empty());
    let description = input
        .description
        .map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty());
    if let Some(d) = &description {
        let n = d.chars().count();
        if n > DESCRIPTION_MAX_CHARS {
            return Err(format!("字段说明最长 {DESCRIPTION_MAX_CHARS} 字，当前 {n} 字"));
        }
    }

    let sort_order = if input.sort_order > 0 {
        input.sort_order
    } else {
        conn.query_row(
            "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM custom_field WHERE entity = ?1",
            params![ent.code],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(1)
    };
    let scope_json = serde_json::to_string(&scope_values).map_err(|e| format!("范围清单序列化失败：{e}"))?;
    let dict_json = if dict_values.is_empty() {
        None
    } else {
        Some(serde_json::to_string(&dict_values).map_err(|e| format!("候选清单序列化失败：{e}"))?)
    };

    match input.id {
        Some(id) => {
            let before = custom_field_by_id(conn, id)?;
            // 对象不许改：改了等于把一批已填的值留在旧对象下（entity_id 是那条值的归属）
            if before.entity != ent.code {
                return Err("字段所属对象不能改，请在新对象下重建".into());
            }
            // 同名字段只在同一对象的启用行之间互斥（uk_custom_field_label 是部分唯一索引）
            conn.execute(
                "UPDATE custom_field SET label = ?1, data_type = ?2, unit = ?3, dict_values = ?4,
                    scope_values = ?5, required = ?6, sort_order = ?7, is_active = ?8, description = ?9
                 WHERE id = ?10",
                params![label, input.data_type, unit, dict_json, scope_json, input.required, sort_order, input.is_active, description, id],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("已有同名字段「{label}」，换一个名字或先启用它")
                } else {
                    format!("字段保存失败：{e}")
                }
            })?;
            let row = custom_field_by_id(conn, id)?;
            // 改了类型：已存的值可能不再是新类型的合法形状。这里不去清洗历史（清就是丢数据），
            // 而是在审计里留一句，让站长知道有多少格要重新看一眼。
            if before.data_type != row.data_type {
                let stale: i64 = conn
                    .query_row("SELECT COUNT(*) FROM custom_field_value WHERE field_id = ?1", params![id], |r| r.get(0))
                    .unwrap_or(0);
                audit(
                    conn,
                    actor,
                    "custom_field.update",
                    "custom_field",
                    &label,
                    Some(&format!("类型由 {} 改为 {}，已存的 {stale} 格值请按新类型复核", before.data_type, row.data_type)),
                );
                return Ok(row);
            }
            audit(conn, actor, "custom_field.update", "custom_field", &label, None);
            Ok(row)
        }
        None => {
            conn.execute(
                "INSERT INTO custom_field (entity, label, data_type, unit, dict_values, scope_values, required, sort_order, is_active, created_at, created_by, description)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                params![ent.code, label, input.data_type, unit, dict_json, scope_json, input.required, sort_order, input.is_active, now_iso(), actor.id, description],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("已有同名字段「{label}」，换一个名字")
                } else {
                    format!("字段保存失败：{e}")
                }
            })?;
            let row = custom_field_by_id(conn, conn.last_insert_rowid())?;
            audit(conn, actor, "custom_field.create", "custom_field", &label, None);
            Ok(row)
        }
    }
}

/// 删除一个字段定义，并**手工**清掉所有对象行上的那一格值。
///
/// 泛化之后 `entity_id` 是多态列、建不了外键，原来 `ON DELETE CASCADE` 那道保险没了，
/// 所以清值必须写在这里——漏掉就是留下没人认领的孤儿行，而且再也删不掉。
/// 想保数据该用「停用」，故删除前把受影响条数记进审计，让站长看得见自己抹了什么。
pub fn delete_custom_field(conn: &Connection, actor: &AuthProfile, id: i64) -> Result<CustomField, String> {
    let row = custom_field_by_id(conn, id)?;
    let used: i64 = conn
        .query_row("SELECT COUNT(*) FROM custom_field_value WHERE field_id = ?1", params![id], |r| r.get(0))
        .unwrap_or(0);
    conn.execute("DELETE FROM custom_field_value WHERE field_id = ?1", params![id])
        .map_err(|e| format!("字段值清理失败：{e}"))?;
    conn.execute("DELETE FROM custom_field WHERE id = ?1", params![id])
        .map_err(|e| format!("字段删除失败：{e}"))?;
    let reason = if used > 0 {
        Some(format!("已同时清掉 {used} 行上的这一格值；要保留请改用「停用」"))
    } else {
        None
    };
    audit(conn, actor, "custom_field.delete", "custom_field", &row.label, reason.as_deref());
    Ok(row)
}

/// 读某个对象行的全部字段值（含已停用字段的值——详情页、导出与小票照旧展示）。
pub fn custom_field_values(conn: &Connection, entity: &str, entity_id: i64) -> Result<Vec<CustomFieldValue>, String> {
    let mut stmt = conn
        .prepare("SELECT field_id, value_text FROM custom_field_value WHERE entity = ?1 AND entity_id = ?2 ORDER BY field_id")
        .map_err(|e| format!("读取字段值失败：{e}"))?;
    let rows = stmt
        .query_map(params![entity, entity_id], |r| {
            Ok(CustomFieldValue { field_id: r.get(0)?, value_text: r.get(1)? })
        })
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取字段值失败：{e}"))?;
    Ok(rows)
}

/// 某对象整表的字段值，供列表一次带上所有行（铺列、按值筛选都从这份来）。
///
/// 一次读全表而不是每行一查：这张表的行数是「对象行数 × 字段数」，站长加的字段就那么几根，
/// 两千行撑死两万来行、每行四个短字段，一趟比 N 趟往返便宜得多。
///
/// 泛化后 `entity_id` 是多态列，没法一条外键把"对象还在"这个条件写死，只能按对象逐个补：
/// `party` 与 `grain_variety` 都是软删（§9.6 / §3.4 `deleted_at`），值行留着是给恢复用的，
/// 但维护页那句「已填 N 条」不该把删掉的行数进去。**没在 WHERE 里列出的对象一律查不出值**，
/// 所以接新对象必须同时加一条 JOIN + 一个分支——漏了不会报错，只会静默显示「已填 0 条」，
/// 那比报错更糟。`CUSTOM_FIELD_ENTITIES` 加项时这里同步改。
pub fn list_custom_field_value_rows(conn: &Connection, entity: &str) -> Result<Vec<CustomFieldValueRow>, String> {
    let mut stmt = conn
        .prepare(
             "SELECT v.entity, v.entity_id, v.field_id, v.value_text
                FROM custom_field_value v
                LEFT JOIN party p ON v.entity = 'party' AND p.id = v.entity_id
                LEFT JOIN grain_variety g ON v.entity = 'grain_variety' AND g.id = v.entity_id
                LEFT JOIN weigh_order w ON v.entity = 'weigh_order' AND w.id = v.entity_id
               WHERE v.entity = ?1
                 AND ((v.entity = 'party' AND p.deleted_at IS NULL)
                   OR (v.entity = 'grain_variety' AND g.deleted_at IS NULL)
                   OR (v.entity = 'weigh_order' AND w.id IS NOT NULL))
               ORDER BY v.entity_id, v.field_id",
        )
        .map_err(|e| format!("读取字段值失败：{e}"))?;
    let rows = stmt
        .query_map(params![entity], |r| {
            Ok(CustomFieldValueRow {
                entity: r.get(0)?,
                entity_id: r.get(1)?,
                field_id: r.get(2)?,
                value_text: r.get(3)?,
            })
        })
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取字段值失败：{e}"))?;
    Ok(rows)
}

/// 字段是否出现在某个对象行的表单上：`scope_values` 为空＝**不限子集**（03 §9.31），
/// 非空时须含本行的范围值。
///
/// 这一维界面上暂时不暴露（现场用不上"同一栏只给某些身份看"），新建一律落空数组；
/// 列与判据都留着，将来要按身份分档只加界面、不动表也不动这条函数。
pub fn custom_field_applies(field: &CustomField, scope: &str) -> bool {
    field.scope_values.is_empty() || field.scope_values.iter().any(|s| s == scope)
}

/// 写入某个对象行的字段值。`values` 是表单提交的**当前可见启用字段**那一屏的值：
/// 在里面且非空＝写入，在里面但交空串＝清空那一格，**不在可见集里的字段一律不动**——
/// 已停用的与该对象以别的范围时期填下的值都原样保留。
///
/// 每格先过 [`normalize_field_value`] 的形状校验；`required` 也在这里判。
/// 回滚不在本函数里：调用方跑在命令层 `write_tx` 的事务内，返回 `Err` 整次保存一起作废。
pub fn apply_custom_field_values(
    conn: &Connection,
    entity: &str,
    entity_id: i64,
    scope: &str,
    values: &[CustomFieldValue],
) -> Result<(), String> {
    let submitted: std::collections::HashMap<i64, &str> =
        values.iter().map(|v| (v.field_id, v.value_text.as_str())).collect();

    for field in list_custom_fields(conn, entity)?.into_iter().filter(|f| f.is_active == 1 && custom_field_applies(f, scope)) {
        let raw = submitted.get(&field.id).copied().unwrap_or("");
        match normalize_field_value(&field, raw)? {
            Some(text) => {
                conn.execute(
                    "INSERT INTO custom_field_value (entity, entity_id, field_id, value_text, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(entity, entity_id, field_id) DO UPDATE SET value_text = ?4, updated_at = ?5",
                    params![entity, entity_id, field.id, text, now_iso()],
                )
                .map_err(|e| format!("字段值保存失败：{e}"))?;
            }
            None => {
                if field.required == 1 {
                    return Err(format!("「{}」是必填字段", field.label));
                }
                conn.execute(
                    "DELETE FROM custom_field_value WHERE entity = ?1 AND entity_id = ?2 AND field_id = ?3",
                    params![entity, entity_id, field.id],
                )
                .map_err(|e| format!("字段值清空失败：{e}"))?;
            }
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct CustomFieldsQuery {
    pub entity: String,
}

#[tauri::command]
pub async fn master_custom_fields(app: AppHandle, input: CustomFieldsQuery) -> Result<Vec<CustomField>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_custom_fields(conn, &input.entity)))
        .await
        .map_err(|e| format!("字段字典读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_custom_field_entities(_app: AppHandle) -> Result<Vec<CustomFieldEntityDto>, String> {
    Ok(CUSTOM_FIELD_ENTITIES
        .iter()
        .map(|e| CustomFieldEntityDto {
            code: e.code.to_string(),
            label: e.label.to_string(),
            scope_hint: e.scope_hint.to_string(),
            enabled: e.enabled,
        })
        .collect())
}

/// 对象清单出参。`enabled` 决定界面上是可点还是灰显「暂未开放」。
#[derive(Debug, Clone, Serialize)]
pub struct CustomFieldEntityDto {
    pub code: String,
    pub label: String,
    pub scope_hint: String,
    pub enabled: bool,
}

#[tauri::command]
pub async fn master_save_custom_field(app: AppHandle, input: CustomFieldInput) -> Result<CustomField, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_custom_field(conn, &actor, input)))
        .await
        .map_err(|e| format!("字段保存任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_delete_custom_field(
    app: AppHandle,
    input: DeleteCustomFieldInput,
) -> Result<CustomField, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| delete_custom_field(conn, &actor, input.id)))
        .await
        .map_err(|e| format!("字段删除任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_custom_field_value_rows(app: AppHandle, input: CustomFieldsQuery) -> Result<Vec<CustomFieldValueRow>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_custom_field_value_rows(conn, &input.entity)))
        .await
        .map_err(|e| format!("字段值读取任务失败：{e}"))?
}

// ============================================================ §9.33 开户银行字典
//
// 农户档案的「开户行」从自由文本升级成两级级联字典（迁移 0046）：
// `parent_id IS NULL` 是总行，非空是其下属网点——只此两级，分理处那一层对付款与迎检
// 没有意义，不做。与品种分类同一套软字典纪律：
//   · `party.bank_name` 存的仍是选中那一行的名字文本本身，不引用本表行 id——
//     删字典行不动历史，付款导出与票面永不因字典改动断链；
//   · 老档案手录过的行外值照常显示与保存（下拉认不中时前端回落成手录框），
//     字典不回填——本地没有对应行是常态而不是脏数据。

/// 一条银行。DTO 字段与 `src/mock/types.ts::Bank` 逐字一致。
#[derive(Debug, Clone, Serialize)]
pub struct Bank {
    pub id: i64,
    pub parent_id: Option<i64>,
    pub name: String,
    pub sort_order: i64,
    pub is_active: i64,
}

const BANK_COLS: &str = "id, parent_id, name, sort_order, is_active";

fn map_bank(r: &rusqlite::Row<'_>) -> rusqlite::Result<Bank> {
    Ok(Bank {
        id: r.get(0)?,
        parent_id: r.get(1)?,
        name: r.get(2)?,
        sort_order: r.get(3)?,
        is_active: r.get(4)?,
    })
}

/// 银行整表（含停用行，档案维护页要看得到；表单侧下拉由前端按 is_active 过滤）。
/// 总行在前、按 sort_order，网点跟在各自总行后面。
pub fn list_banks(conn: &Connection) -> Result<Vec<Bank>, String> {
    let sql = format!(
        "SELECT {BANK_COLS} FROM bank
         ORDER BY COALESCE(parent_id, id), parent_id IS NULL DESC, sort_order, name"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取银行字典失败：{e}"))?;
    let rows = stmt
        .query_map([], map_bank)
        .map_err(|e| format!("读取银行字典失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取银行字典失败：{e}"))?;
    Ok(rows)
}

#[derive(Debug, Deserialize)]
pub struct BankInput {
    pub id: Option<i64>,
    /// None＝总行；Some＝该总行下的网点。只允许挂到总行下（压平第三级）
    #[serde(default)]
    pub parent_id: Option<i64>,
    pub name: String,
    /// 0＝没给排序号，保存时自动排到本层末尾
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default = "enabled")]
    pub is_active: i64,
}

#[derive(Debug, Deserialize)]
pub struct DeleteBankInput {
    pub id: i64,
    /// 前端透传，后端以会话为准忽略
    #[serde(default)]
    pub operator_id: i64,
}

fn bank_by_id(conn: &Connection, id: i64) -> Result<Bank, String> {
    conn.query_row(
        &format!("SELECT {BANK_COLS} FROM bank WHERE id = ?1"),
        params![id],
        map_bank,
    )
    .map_err(|e| format!("银行保存后读取失败：{e}"))
}

/// 校验入参的 parent_id：非空时必须指向一个真实存在的**总行**（级联只两级）。
fn check_bank_parent(conn: &Connection, parent_id: Option<i64>) -> Result<(), String> {
    let Some(pid) = parent_id else { return Ok(()) };
    let (name, grand): (String, Option<i64>) = conn
        .query_row(
            "SELECT name, parent_id FROM bank WHERE id = ?1",
            params![pid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| format!("上级银行（id={pid}）不存在，请重新选择"))?;
    if grand.is_some() {
        return Err(format!("「{name}」本身已是网点，网点下面不再挂网点（级联只两级）"));
    }
    Ok(())
}

/// 新增 / 修改一条银行。同级不重名（网点撞 `uk_bank_child`，总行由 COALESCE 条件兜）；
/// 落库是自由文本，`party.bank_name` 存的就是这串文本本身。与分类字典同一套软字典纪律。
pub fn save_bank(conn: &Connection, actor: &AuthProfile, input: BankInput) -> Result<Bank, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err(if input.parent_id.is_some() { "网点名称必填" } else { "银行名称必填" }.into());
    }
    check_bank_parent(conn, input.parent_id)?;
    // 编辑总行时不许把自己挂到自己下面，也不许把带着网点的总行降级成网点（会压出第三级）
    if let (Some(id), Some(pid)) = (input.id, input.parent_id) {
        if id == pid {
            return Err("不能把银行挂到自己下面".into());
        }
        let kids: i64 = conn
            .query_row("SELECT COUNT(*) FROM bank WHERE parent_id = ?1", params![id], |r| r.get(0))
            .map_err(|e| format!("检查下属网点失败：{e}"))?;
        if kids > 0 {
            return Err("该行下面已有网点，不能改成网点；请先清空下属网点".into());
        }
    }
    let sort_order = if input.sort_order > 0 {
        input.sort_order
    } else {
        conn.query_row(
            "SELECT COALESCE(MAX(sort_order), 0) + 10 FROM bank WHERE parent_id IS ?1",
            params![input.parent_id],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(10)
    };
    if let Some(id) = input.id {
        bank_by_id(conn, id)?; // 编辑不存在的行要立刻说"不存在"，而不是默默 UPDATE 0 行
    }
    // 同级不重名：新建查全部，编辑排除自己（`IS NOT ?3` 对 NULL id 恒真，等价于不排除）
    let dup: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM bank WHERE COALESCE(parent_id, 0) = ?1 AND name = ?2 AND id IS NOT ?3",
            params![input.parent_id.unwrap_or(0), name, input.id],
            |r| r.get(0),
        )
        .map_err(|e| format!("检查银行重名失败：{e}"))?;
    if dup > 0 {
        return Err(format!("已有同名银行「{name}」，换一个"));
    }

    match input.id {
        Some(id) => {
            conn.execute(
                "UPDATE bank SET parent_id = ?1, name = ?2, sort_order = ?3, is_active = ?4 WHERE id = ?5",
                params![input.parent_id, name, sort_order, input.is_active, id],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("已有同名银行「{name}」，换一个")
                } else {
                    format!("银行保存失败：{e}")
                }
            })?;
            let row = bank_by_id(conn, id)?;
            audit(conn, actor, "bank.update", "bank", &name, None);
            Ok(row)
        }
        None => {
            conn.execute(
                "INSERT INTO bank (parent_id, name, sort_order, is_active, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![input.parent_id, name, sort_order, input.is_active, now_iso()],
            )
            .map_err(|e| {
                if is_unique_conflict(&e) {
                    format!("已有同名银行「{name}」，换一个")
                } else {
                    format!("银行保存失败：{e}")
                }
            })?;
            let row = bank_by_id(conn, conn.last_insert_rowid())?;
            audit(conn, actor, "bank.create", "bank", &name, None);
            Ok(row)
        }
    }
}

/// 删除一条银行（物理删，与分类字典同口径）。档案 bank_name 存的是文本本身、
/// 不引用本表行，删了不动历史；删总行连带其网点（外键 ON DELETE CASCADE）。
pub fn delete_bank(conn: &Connection, actor: &AuthProfile, id: i64) -> Result<Bank, String> {
    let row = bank_by_id(conn, id)?;
    conn.execute("DELETE FROM bank WHERE id = ?1", params![id])
        .map_err(|e| format!("银行删除失败：{e}"))?;
    audit(conn, actor, "bank.delete", "bank", &row.name, None);
    Ok(row)
}

#[tauri::command]
pub async fn master_banks(app: AppHandle) -> Result<Vec<Bank>, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| list_banks(conn)))
        .await
        .map_err(|e| format!("银行字典读取任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_save_bank(app: AppHandle, input: BankInput) -> Result<Bank, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| save_bank(conn, &actor, input)))
        .await
        .map_err(|e| format!("银行保存任务失败：{e}"))?
}

#[tauri::command]
pub async fn master_delete_bank(app: AppHandle, input: DeleteBankInput) -> Result<Bank, String> {
    let pool = pool_of(&app)?;
    let actor = operator(&app, "setting.write", "修改基础档案或系统设置")?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |conn| delete_bank(conn, &actor, input.id)))
        .await
        .map_err(|e| format!("银行删除任务失败：{e}"))?
}
