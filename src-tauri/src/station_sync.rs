//! 全站数据无损导出 / 导入（数从 ↔ 磅禾 迁移契约 v2）。
//!
//! 设计口径（见 `数从导出-磅禾导入-全站数据方案-20261218.md`）：
//! - **通用列级全量转储**：对每张业务/档案表 `SELECT *`，按列声明类型保真序列化，
//!   **保留整型主键 / 外键 id 原值**。空白库按拓扑序原样插回 → 得到与源库**逐值一致**的副本。
//! - 数值保真：`INTEGER` 亲和列原样存整数（大值转 `i64`，杜绝 f64 尾数丢位）；`REAL` 亲和列
//!   用 `{"$":n}` 标记（serde_json 不序列化 float 尾零，标记后往返无损）；`BLOB` 用
//!   `{"$b64":"…"}`；`NULL` 存 `null`。
//! - **全 41 表都带走**：除 35 张业务/档案表外，`app_meta` / `app_setting` / `audit_log` /
//!   `device_config` / `schema_migration` / `seq_counter` 也纳入快照。此前把它们排除，
//!   闭环 A/B 在这些表上留下 2653 行差异（真实库审计日志 2535 行），是有损缺口。
//!   `attachment` 仅带行（二进制图片文件随磅禾本地留存，跨系统无法供给），文件缺失属已知口径。
//! - TEXT 主键表（app_meta / app_setting / schema_migration / seq_counter）的 rowid 与
//!   AUTOINCREMENT 计数器在 `rowids` / `sqlite_sequence` 段单独保真，避免"内容同但 rowid 漂移"。
//! - 导入用 `PRAGMA foreign_keys=OFF` + 拓扑序 + 显式 id，最后 `foreign_key_check` 兜底。
//! - 幂等：导入前按拓扑逆序清空目标表再灌，反复导入收敛到同一状态（对空白目标即"精确复刻源库"）。

use rusqlite::types::ValueRef;
use rusqlite::{params_from_iter, Connection, ToSql};
use serde_json::{json, Map, Value};

/// 迁移契约格式名，沿用既有 `banghe-migration`，靠 `direction` 区分入站/出站。
pub const FORMAT: &str = "banghe-migration";
/// 全量列级快照的版本号（v1 = 磅禾→云 7 段有损；v2 = 双向全量无损）。
pub const VERSION: i64 = 2;
/// 入站（数从→磅禾）。
pub const DIRECTION_TO_BANGHE: &str = "datawalk-to-banghe";
/// 出站（磅禾→数从）。
pub const DIRECTION_FROM_BANGHE: &str = "banghe-to-datawalk";

/// 外键安全的拓扑序：先父后子。导入按此序插、清空按此序逆序删。
pub const SYNC_TABLES: &[&str] = &[
    "user_account",
    "role_permission",
    "station",
    "bank",
    "bag_type",
    "warehouse",
    "storage_slot",
    "variety_category",
    "grain_variety",
    "product_purchase_profile",
    "product_sale_profile",
    "variety_grade",
    "payment_method_def",
    "fund_account",
    "party",
    "party_bank_account",
    "party_contact",
    "disbursement_org",
    "party_disbursement_contract",
    "custom_field",
    "quick_option",
    "card",
    "price_list",
    "weigh_order",
    "weigh_record",
    "outbound_order",
    "qc_report",
    "qc_indicator",
    "settlement",
    "settlement_order",
    "payment_record",
    "stock_transfer",
    "stock_count",
    "stock_loss",
    // 加工三表（0065）按父子顺序置于 stock_movement 之前：流水上的 processing_id 外键指主表
    "processing_order",
    "processing_input",
    "processing_output",
    "stock_movement",
    "print_log",
    "attachment",
    "custom_field_value",
    "user_preference",
];

/// 全站快照表（48 张，外键拓扑序：先父后子）。
/// 在 `SYNC_TABLES`（44 张业务/档案表）基础上补上 app_meta/schema_migration/app_setting/audit_log/device_config/seq_counter 六张此前被排除的表：
/// - `app_meta` / `schema_migration`：无外键，放最前；
/// - `app_setting`（updated_by → user_account）、`audit_log`（actor_id/authorized_by → user_account）：放 user_account 之后；
/// - `device_config`：被 attachment / weigh_record 引用，放在两者之前；
/// - `seq_counter`：无外键，放末尾。
pub const SNAPSHOT_TABLES: &[&str] = &[
    "app_meta",
    "schema_migration",
    "user_account",
    "role_permission",
    "app_setting",
    "station",
    "bank",
    "bag_type",
    "warehouse",
    "storage_slot",
    "variety_category",
    "grain_variety",
    "product_purchase_profile",
    "product_sale_profile",
    "variety_grade",
    "payment_method_def",
    "fund_account",
    "party",
    "party_bank_account",
    "party_contact",
    "disbursement_org",
    "party_disbursement_contract",
    "custom_field",
    "quick_option",
    "device_config",
    "card",
    "price_list",
    "weigh_order",
    "weigh_record",
    "outbound_order",
    "qc_report",
    "qc_indicator",
    "settlement",
    "settlement_order",
    "payment_record",
    "stock_transfer",
    "stock_count",
    "stock_loss",
    // 加工三表（0065）：与 SYNC_TABLES 同位，先父后子、置于 stock_movement 之前
    "processing_order",
    "processing_input",
    "processing_output",
    "stock_movement",
    "print_log",
    "attachment",
    "custom_field_value",
    "user_preference",
    "seq_counter",
    "audit_log",
];

/// 表列名 + 声明类型（小写亲和判定用）。
fn table_columns(conn: &Connection, table: &str) -> Result<Vec<(String, String)>, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| format!("读取 {table} 列信息失败：{e}"))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?.unwrap_or_default())))
        .map_err(|e| format!("读取 {table} 列信息失败：{e}"))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("读取 {table} 列信息失败：{e}"))?);
    }
    if out.is_empty() {
        return Err(format!("表 {table} 不存在或无列"));
    }
    Ok(out)
}

/// 该表是否以某个 INTEGER PRIMARY KEY 列作为 rowid 别名。
/// 别名表插入时只需写 id（= rowid）；TEXT 主键表必须显式写 rowid 才能逐行对齐。
fn has_rowid_alias(conn: &Connection, table: &str) -> Result<bool, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| format!("读取 {table} 列信息失败：{e}"))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(2)?, r.get::<_, i64>(5)?)))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (dtype, pk) = row.map_err(|e| e.to_string())?;
        if pk > 0 && dtype.trim().eq_ignore_ascii_case("INTEGER") {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 读取 SQLite 自增计数器（internal table `sqlite_sequence`）。老库可能没有这行，返回空 map。
fn sqlite_sequences(conn: &Connection) -> Map<String, Value> {
    let mut out = Map::new();
    let Ok(mut stmt) = conn.prepare("SELECT name, seq FROM sqlite_sequence") else { return out };
    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
        for row in rows.flatten() {
            out.insert(row.0, json!(row.1));
        }
    }
    out
}

/// SQLite 内部表白名单：自增计数器 + ANALYZE 统计。它们不是业务数据，
/// 但 A/B 要"逐单元格完全一致"就必须连 rowid 一起带走。
const INTERNAL_TABLES: &[&str] = &["sqlite_sequence", "sqlite_stat1", "sqlite_stat4"];

/// 导出内部表（含 rowid），结构为 { columns, rows, rowids }。
fn export_internal_tables(conn: &Connection) -> Map<String, Value> {
    let mut out = Map::new();
    for table in INTERNAL_TABLES {
        let exists: bool = conn
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
                [table],
                |_| Ok(true),
            )
            .unwrap_or(false);
        if !exists {
            continue;
        }
        let Ok(cols) = table_columns(conn, table) else { continue };
        if cols.is_empty() {
            continue;
        }
        let list = cols.iter().map(|(n, _)| quote_ident(n)).collect::<Vec<_>>().join(", ");
        let Ok(mut stmt) = conn.prepare(&format!("SELECT rowid, {list} FROM {table} ORDER BY rowid")) else {
            continue;
        };
        let mut rows = Vec::new();
        let mut rowids = Vec::new();
        if let Ok(iter) = stmt.query_map([], |r| {
            let rid: i64 = r.get(0)?;
            let mut obj = Map::new();
            for (i, (name, dtype)) in cols.iter().enumerate() {
                obj.insert(name.clone(), value_to_json_ref(&r.get_ref(i + 1)?, dtype));
            }
            Ok((rid, Value::Object(obj)))
        }) {
            for row in iter.flatten() {
                rowids.push(json!(row.0));
                rows.push(row.1);
            }
        }
        if rows.is_empty() {
            continue;
        }
        out.insert(
            (*table).to_string(),
            json!({
                "columns": cols.iter().map(|(n, _)| n).collect::<Vec<_>>(),
                "rows": rows,
                "rowids": rowids,
            }),
        );
    }
    out
}

/// 导入内部表：先建表（stat 表只能由 ANALYZE 创建，不能直接 CREATE），再按 rowid 原样灌回。
fn import_internal_tables(tx: &rusqlite::Transaction, internal: &Map<String, Value>) -> Result<(), String> {
    let exists = |table: &str| -> bool {
        tx.query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
            [table],
            |_| Ok(true),
        )
        .unwrap_or(false)
    };
    // sqlite_stat1/4 是保留名，只能由 ANALYZE 建表结构。先建好，再统一清空——
    // 否则 ANALYZE 会顺带填出源库没有的 stat4 行（A 库 stat4 为空时尤其明显）。
    if internal.keys().any(|k| k.starts_with("sqlite_stat")) && !exists("sqlite_stat1") {
        tx.execute_batch("ANALYZE;")
            .map_err(|e| format!("ANALYZE 建统计表失败：{e}"))?;
    }
    for table in INTERNAL_TABLES {
        if exists(table) {
            tx.execute(&format!("DELETE FROM {table}"), [])
                .map_err(|e| format!("清空 {table} 失败：{e}"))?;
        }
    }
    for (table, v) in internal {
        if !INTERNAL_TABLES.contains(&table.as_str()) {
            continue;
        }
        let Some(rows) = v.get("rows").and_then(|x| x.as_array()) else { continue };
        let Some(rowids) = v.get("rowids").and_then(|x| x.as_array()) else { continue };
        if !exists(table) {
            continue;
        }
        let cols: Vec<String> = v
            .get("columns")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        let mut col_names = vec!["rowid".to_string()];
        col_names.extend(cols.iter().map(|c| quote_ident(c)));
        let placeholders: Vec<&str> = col_names.iter().map(|_| "?").collect();
        let sql = format!(
            "INSERT INTO {table} ({}) VALUES ({})",
            col_names.join(", "),
            placeholders.join(", ")
        );
        for (idx, row) in rows.iter().enumerate() {
            let obj = row.as_object().ok_or_else(|| format!("{table} 行不是对象"))?;
            let mut vals: Vec<Box<dyn ToSql + 'static>> = Vec::new();
            vals.push(Box::new(rowids[idx].as_i64().unwrap_or(0)));
            for c in &cols {
                vals.push(json_to_sql(&obj.get(c).cloned().unwrap_or(Value::Null))?);
            }
            let refs: Vec<&dyn ToSql> = vals.iter().map(|b| b.as_ref()).collect();
            tx.execute(&sql, params_from_iter(refs.iter().copied()))
                .map_err(|e| format!("插入 {table} 失败：{e}"))?;
        }
    }
    Ok(())
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(data: &[u8]) -> String {
    let mut s = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        s.push(B64[((n >> 18) & 63) as usize] as char);
        s.push(B64[((n >> 12) & 63) as usize] as char);
        s.push(if chunk.len() > 1 { B64[((n >> 6) & 63) as usize] as char } else { '=' });
        s.push(if chunk.len() > 2 { B64[(n & 63) as usize] as char } else { '=' });
    }
    s
}

const B64VALS: [i16; 256] = build_b64_table();

const fn build_b64_table() -> [i16; 256] {
    let mut t = [-1i16; 256];
    let mut i = 0;
    while i < 64 {
        t[B64[i] as usize] = i as i16;
        i += 1;
    }
    t
}

fn b64_decode(s: &str) -> Result<Vec<u8>, String> {
    let bytes = s.as_bytes();
    if bytes.len() % 4 != 0 {
        return Err("base64 长度非法".into());
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for c in bytes.chunks(4) {
        let mut acc = 0u32;
        let mut bits = 0;
        let mut pad = 0;
        for &b in c {
            if b == b'=' {
                pad += 1;
                acc <<= 6;
                bits += 6;
            } else {
                let v = B64VALS[b as usize];
                if v < 0 {
                    return Err("base64 含非法字符".into());
                }
                acc = (acc << 6) | v as u32;
                bits += 6;
            }
        }
        bits -= pad * 6;
        let total = (bits / 8) as usize;
        for i in 0..total {
            out.push(((acc >> (16 - i as u32 * 8)) & 0xff) as u8);
        }
    }
    Ok(out)
}

fn quote_ident(name: &str) -> String {
    format!("\"{name}\"")
}
fn export_table_rows(conn: &Connection, table: &str) -> Result<(Value, Vec<i64>), String> {
    let cols = table_columns(conn, table)?;
    let rowid_alias = has_rowid_alias(conn, table)?;
    let list = cols.iter().map(|(n, _)| quote_ident(n)).collect::<Vec<_>>().join(", ");
    // 显式 ORDER BY rowid：保证 JSON 行序稳定，且 TEXT 主键表的 rowid 可按下标对齐还原。
    let sql = format!("SELECT rowid, {list} FROM {table} ORDER BY rowid");
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("导出 {table} 查询失败：{e}"))?;
    let mut out: Vec<Value> = Vec::new();
    let mut rowids: Vec<i64> = Vec::new();
    let mut rows_iter = stmt
        .query_map([], |row| {
            let mut obj = Map::new();
            for (i, (name, dtype)) in cols.iter().enumerate() {
                let vr = row.get_ref(i + 1)?;
                obj.insert(name.clone(), value_to_json_ref(&vr, dtype));
            }
            Ok((row.get::<_, i64>(0)?, Value::Object(obj)))
        })
        .map_err(|e| format!("导出 {table} 读取失败：{e}"))?;
    while let Some(r) = rows_iter.next() {
        let (rowid, obj) = r.map_err(|e| format!("导出 {table} 逐行失败：{e}"))?;
        if !rowid_alias {
            rowids.push(rowid);
        }
        out.push(obj);
    }
    Ok((Value::Array(out), rowids))
}

fn value_to_json_ref(value: &ValueRef, decl_type: &str) -> Value {
    let t = decl_type.to_ascii_uppercase();
    let real_affinity = t.contains("REAL") || t.contains("FLOA") || t.contains("DOUB");
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Blob(b) => json!({ "$b64": b64_encode(b) }),
        ValueRef::Integer(i) => {
            if real_affinity {
                json!({ "$": *i as f64 })
            } else {
                json!(*i)
            }
        }
        ValueRef::Real(f) => json!({ "$": *f }),
        ValueRef::Text(s) => Value::String(String::from_utf8_lossy(s).into_owned()),
    }
}

/// 导出全站为 v2 出站 JSON（信封 + 逐表行）。
pub fn export_station_json(conn: &Connection) -> Result<Value, String> {
    let mut payload = Map::new();
    let mut rowids = Map::new();
    for table in SNAPSHOT_TABLES {
        let (rows, ids) = export_table_rows(conn, table)?;
        payload.insert((*table).to_string(), rows);
        if !ids.is_empty() {
            rowids.insert((*table).to_string(), json!(ids));
        }
    }
    let exported_at = crate::db::migrate::now_iso();
    Ok(json!({
        "format": FORMAT,
        "version": VERSION,
        "direction": DIRECTION_FROM_BANGHE,
        "exportedAt": exported_at,
        "tables": payload,
        "rowids": rowids,
        "sqlite_sequence": sqlite_sequences(conn),
        "internalTables": export_internal_tables(conn),
    }))
}

fn json_to_sql(v: &Value) -> Result<Box<dyn ToSql + 'static>, String> {
    match v {
        Value::Null => Ok(Box::new(None::<Vec<u8>>)),
        Value::Bool(b) => Ok(Box::new(*b as i64)),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(Box::new(i))
            } else if let Some(u) = n.as_u64() {
                Ok(Box::new(u as i64))
            } else if let Some(f) = n.as_f64() {
                Ok(Box::new(f))
            } else {
                Err("无法识别的数字".into())
            }
        }
        Value::String(s) => Ok(Box::new(s.clone())),
        Value::Object(o) => {
            if let Some(b) = o.get("$b64").and_then(|x| x.as_str()) {
                Ok(Box::new(b64_decode(b)?))
            } else if let Some(real) = o.get("$") {
                Ok(Box::new(real.as_f64().unwrap_or(0.0)))
            } else {
                Err("对象值只支持 {$b64} / {$}".into())
            }
        }
        Value::Array(_) => Err("数组值不支持直接落库".into()),
    }
}

/// 校验信封是本契约支持的 v2 入站/出站全量包。
fn check_envelope(json: &Value) -> Result<&Map<String, Value>, String> {
    if json.get("format").and_then(|v| v.as_str()) != Some(FORMAT) {
        return Err(format!("format 不是 {FORMAT}"));
    }
    let version = json.get("version").and_then(|v| v.as_i64()).ok_or("缺 version")?;
    if version != VERSION {
        return Err(format!("version={version} 非本导入器支持的 {VERSION}"));
    }
    json.get("tables").and_then(|v| v.as_object()).ok_or("缺 tables 段".to_string())
}

/// 每张表导入统计。
#[derive(Debug, Clone, serde::Serialize)]
pub struct TableStat {
    pub table: String,
    pub inserted: i64,
}

/// 导入结果。
#[derive(Debug, Clone, serde::Serialize)]
pub struct SyncReport {
    pub per_table: Vec<TableStat>,
    pub total: i64,
    pub fk_problems: Vec<String>,
}

/// 把 v2 JSON 灌进空白目标库：拓扑逆序清空 → 拓扑序原样插入（保留 id）。单事务。
pub fn import_station_json(conn: &Connection, json: &Value) -> Result<SyncReport, String> {
    let tables = check_envelope(json)?;
    conn.execute_batch("PRAGMA foreign_keys=OFF;")
        .map_err(|e| format!("关外键失败：{e}"))?;
    // 老包没有 rowids / sqlite_sequence 段：退化为按数组顺序插入，保持旧契约可用。
    let rowids_map = json.get("rowids").and_then(|v| v.as_object());
    let seq_map = json.get("sqlite_sequence").and_then(|v| v.as_object());
    let result = (|| -> Result<Vec<TableStat>, String> {
        let tx = conn.unchecked_transaction().map_err(|e| format!("开事务失败：{e}"))?;
        for table in SNAPSHOT_TABLES.iter().rev() {
            // 只删本次会重建的表，避免误伤快照之外的运行痕迹表。
            if tables.contains_key(*table) {
                tx.execute(&format!("DELETE FROM {table}"), []).map_err(|e| format!("清空 {table} 失败：{e}"))?;
            }
        }
        let mut per_table = Vec::new();
        for table in SNAPSHOT_TABLES {
            let Some(rows) = tables.get(*table).and_then(|v| v.as_array()) else { continue };
            let cols = table_columns(&tx, table)?;
            let rowid_alias = has_rowid_alias(&tx, table)?;
            let ids: Option<Vec<i64>> = if rowid_alias {
                None
            } else {
                rowids_map.and_then(|m| m.get(*table)).and_then(|v| v.as_array()).map(|a| {
                    a.iter().filter_map(|v| v.as_i64()).collect()
                })
            };
            let with_rowid = ids.as_ref().is_some_and(|v| v.len() == rows.len());
            let mut col_names: Vec<String> = Vec::new();
            if with_rowid {
                col_names.push("rowid".to_string());
            }
            col_names.extend(cols.iter().map(|(n, _)| quote_ident(n)));
            let placeholders: Vec<&str> = col_names.iter().map(|_| "?").collect();
            let sql = format!(
                "INSERT INTO {table} ({}) VALUES ({})",
                col_names.join(", "),
                placeholders.join(", ")
            );
            let mut inserted = 0i64;
            for (idx, row) in rows.iter().enumerate() {
                let obj = row.as_object().ok_or_else(|| format!("{table} 行不是对象"))?;
                // 先收集为 owned Value（借用自 json，但 json_to_sql 返回 owned 'static），再落 SQL 值。
                let mut vals: Vec<Box<dyn ToSql + 'static>> = Vec::new();
                if with_rowid {
                    vals.push(Box::new(ids.as_ref().unwrap()[idx]));
                }
                for (name, _) in &cols {
                    let cell = obj.get(name.as_str()).cloned().unwrap_or(Value::Null);
                    vals.push(json_to_sql(&cell)?);
                }
                let refs: Vec<&dyn ToSql> = vals.iter().map(|b| b.as_ref()).collect();
                tx.execute(&sql, params_from_iter(refs.iter().copied()))
                    .map_err(|e| format!("插入 {table} 失败：{e}"))?;
                inserted += 1;
            }
            per_table.push(TableStat { table: (*table).to_string(), inserted });
        }
        // AUTOINCREMENT 计数器：显式 id 插入后 SQLite 会更新到 max(id)，但源库中「删过更大的号」
        // 的场景会留下更高的 seq；按快照原值覆盖，保证后续新单号不回退。
        if let Some(seq) = seq_map {
            for (name, v) in seq {
                if !SNAPSHOT_TABLES.contains(&name.as_str()) { continue; }
                let Some(n) = v.as_i64() else { continue };
                tx.execute("DELETE FROM sqlite_sequence WHERE name=?1", [name])
                    .map_err(|e| format!("清理 {name} 自增计数器失败：{e}"))?;
                tx.execute("INSERT INTO sqlite_sequence(name,seq) VALUES (?1,?2)", rusqlite::params![name, n])
                    .map_err(|e| format!("恢复 {name} 自增计数器失败：{e}"))?;
            }
        }
        // SQLite 内部表（自增计数器 rowid / ANALYZE 统计）：连 rowid 一起还原，
        // 让 A/B 连内部表都逐单元格一致。必须在业务表之后，避免被显式 id 插入覆盖。
        if let Some(internal) = json.get("internalTables").and_then(|v| v.as_object()) {
            import_internal_tables(&tx, internal)?;
        }
        tx.commit().map_err(|e| format!("提交失败：{e}"))?;
        Ok(per_table)
    })();
    conn.execute_batch("PRAGMA foreign_keys=ON;").ok();
    let per_table = result?;
    // 事务外兜底：外键完整性。
    let mut fk_problems = Vec::new();
    let mut stmt = conn.prepare("PRAGMA foreign_key_check").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        let table: String = r.get(0)?;
        let rowid: i64 = r.get(1)?;
        let parent: String = r.get(2).unwrap_or_default();
        Ok(format!("{table}(rowid {rowid}) → {parent}"))
    });
    for row in rows.map_err(|e| e.to_string())? {
        if let Ok(p) = row {
            fk_problems.push(p);
        }
    }
    let total = per_table.iter().map(|s| s.inserted).sum();
    Ok(SyncReport { per_table, total, fk_problems })
}

/// 逐表逐列比对两个库，返回差异清单（空 = 无损）。用于测试断言与现场体检。
pub fn diff_databases(a: &Connection, b: &Connection) -> Vec<String> {
    let mut diffs = Vec::new();
    for table in SNAPSHOT_TABLES {
        let a_rows = row_map(a, table);
        let b_rows = row_map(b, table);
        if a_rows.len() != b_rows.len() {
            diffs.push(format!("{table}: 行数 A={} B={}", a_rows.len(), b_rows.len()));
            continue;
        }
        // 按 rowid 对齐（导入保留 id，故两侧 rowid 相同）。
        let mut keys: Vec<i64> = a_rows.keys().copied().collect();
        keys.sort_unstable();
        for id in keys {
            let ar = &a_rows[&id];
            let Some(br) = b_rows.get(&id) else {
                diffs.push(format!("{table}#{id}: B 缺此行"));
                continue;
            };
            for (col, av) in ar {
                let bv = br.get(col).cloned().unwrap_or(Value::Null);
                if *av != bv {
                    diffs.push(format!("{table}#{id}.{col}: A={av} B={bv}"));
                }
            }
        }
    }
    diffs
}

/// 单表逐行逐列比对（任意表，含未纳入迁移的框架表）。返回 (A行数, B行数, 差异明细)。
/// 按 rowid 对齐；rowid 不同但内容同也计差异（框架表时间戳类）。
pub fn table_diff(a: &Connection, b: &Connection, table: &str) -> (i64, i64, Vec<String>) {
    let ar = row_map(a, table);
    let br = row_map(b, table);
    let mut diffs = Vec::new();
    let mut ids: Vec<i64> = ar.keys().chain(br.keys()).copied().collect();
    ids.sort_unstable();
    ids.dedup();
    for id in ids {
        match (ar.get(&id), br.get(&id)) {
            (Some(av), Some(bv)) => {
                let mut cols: Vec<&String> = av.keys().chain(bv.keys()).collect();
                cols.sort();
                cols.dedup();
                for col in cols {
                    let x = av.get(col).cloned().unwrap_or(Value::Null);
                    let y = bv.get(col).cloned().unwrap_or(Value::Null);
                    if x != y {
                        diffs.push(format!("{table}#{id}.{col}: A={x} B={y}"));
                    }
                }
            }
            (Some(_), None) => diffs.push(format!("{table}#{id}: 仅 A 有")),
            (None, Some(_)) => diffs.push(format!("{table}#{id}: 仅 B 有")),
            (None, None) => {}
        }
    }
    (ar.len() as i64, br.len() as i64, diffs)
}

fn row_map(conn: &Connection, table: &str) -> std::collections::HashMap<i64, Map<String, Value>> {
    let mut out = std::collections::HashMap::new();
    let cols = match table_columns(conn, table) {
        Ok(c) => c,
        Err(_) => return out,
    };
    let list = cols.iter().map(|(n, _)| quote_ident(n)).collect::<Vec<_>>().join(", ");
    let sql = format!("SELECT rowid, {list} FROM {table}");
    let Ok(mut stmt) = conn.prepare(&sql) else { return out };
    let Ok(mut iter) = stmt.query_map([], |row| {
        let rowid: i64 = row.get(0)?;
        let mut obj = Map::new();
        for (i, (name, dtype)) in cols.iter().enumerate() {
            let vr = row.get_ref(i + 1)?;
            obj.insert(name.clone(), value_to_json_ref(&vr, dtype));
        }
        Ok((rowid, obj))
    }) else {
        return out;
    };
    while let Some(r) = iter.next() {
        if let Ok((id, obj)) = r {
            out.insert(id, obj);
        }
    }
    out
}
