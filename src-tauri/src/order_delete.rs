//! 磅单物理删除（站长专属、不可逆）。
//!
//! 与 [`crate::orders::void_order`] 的关系：作废是留痕式的"这笔不算了"，单据行仍在库里；
//! 本模块是真正把 `weigh_order` 行连同它的下游投影从库里抹掉，用于清掉导错的整批磅单、
//! 重复录入或者测试/历史脏数据。因为不可逆，闸门比作废重三档：
//!  - 权限只给 `station_master`（前端能力点 `order.delete`）；
//!  - 强制填写删除原因（普通 ≥6 字；已付款 ≥12 字且必须显式勾选 `confirm_paid`）；
//!  - 删除前把整张磅单行、关联结算单、付款流水、打印与附件摘要写进 `audit_log.before_json`，
//!    账目允许被抹除，但"当初有过什么、谁删的、为什么删"必须留得下来。
//!
//! 级联清理按外键依赖自底向上，覆盖 0001–0055 全部迁移里指向磅单的表：
//!   weigh_record / qc_indicator / qc_report / attachment（含磁盘文件）/ custom_field_value /
//!   stock_movement / settlement_order / settlement / payment_record /
//!   print_log / card.current_order_id / weigh_order 自引用（红冲链）。
//! 一张磅单若与别的单共用合并结算单，则只撤掉本单明细并重算结算单汇总，不牵连同批其它单。

use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::auth::AuthProfile;
use crate::orders::write_tx;

fn now_iso() -> String {
    crate::db::migrate::now_iso()
}

#[derive(Debug, Deserialize)]
pub struct OrderDeleteInput {
    pub order_no: String,
    pub reason: String,
    /// 已付款磅单必须由站长显式确认"已核对付款流水"才允许删
    #[serde(default)]
    pub confirm_paid: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct OrderDeleteReport {
    pub order_no: String,
    pub paid_amount_fen: i64,
    pub deleted_weigh_records: usize,
    pub deleted_qc_reports: usize,
    pub deleted_settlements: Vec<String>,
    pub deleted_payments: usize,
    pub deleted_print_logs: usize,
    pub deleted_attachments: usize,
}

#[tauri::command]
pub async fn order_delete(app: AppHandle, input: OrderDeleteInput) -> Result<Option<OrderDeleteReport>, String> {
    let app_dir = app.path().app_data_dir().ok();
    write_tx(
        &app,
        move |conn, actor| delete_order(conn, app_dir.as_deref(), actor, input),
        "order.delete",
        "物理删除磅单",
    )
    .await
}

/// 审计与级联清理的核心逻辑。测试可直接拿内存库调用，不依赖 AppHandle。
pub fn delete_order(
    conn: &Connection,
    app_dir: Option<&Path>,
    actor: &AuthProfile,
    input: OrderDeleteInput,
) -> Result<Option<OrderDeleteReport>, String> {
    let reason = input.reason.trim().to_string();
    let order_no = input.order_no.trim().to_string();
    let Some((id, status, payment_status, paid_amount_fen)): Option<(i64, String, String, i64)> = conn
        .query_row(
            "SELECT id, status, payment_status, paid_amount_fen FROM weigh_order WHERE order_no = ?1",
            params![order_no],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| format!("读取磅单失败：{e}"))?
    else {
        return Ok(None);
    };

    // 关联结算单（一单一结时至多一张；多单合并结算时可能多张）
    let linked_settlements: Vec<(i64, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT s.id, s.settle_no FROM settlement s
                 JOIN settlement_order so ON so.settlement_id = s.id
                 WHERE so.order_id = ?1 ORDER BY s.id",
            )
            .map_err(|e| format!("读取关联结算单失败：{e}"))?;
        let rows = stmt
            .query_map(params![id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| format!("读取关联结算单失败：{e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取关联结算单失败：{e}"))?
    };

    // 已付款判据不能只看 weigh_order.paid_amount_fen：付款流水、代收批次明细都可能比冗余列更真。
    let active_payments: Vec<(i64, String, i64)> = {
        let mut sql = String::from(
            "SELECT p.id, p.pay_no, p.amount_fen FROM payment_record p
             WHERE p.reversed = 0 AND (p.order_id = ?1",
        );
        for _ in &linked_settlements {
            sql.push_str(" OR p.settlement_id = ?");
        }
        sql.push(')');
        let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取付款流水失败：{e}"))?;
        let mut vals: Vec<rusqlite::types::Value> = vec![id.into()];
        for (sid, _) in &linked_settlements {
            vals.push((*sid).into());
        }
        let rows = stmt
            .query_map(rusqlite::params_from_iter(vals), |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
            })
            .map_err(|e| format!("读取付款流水失败：{e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取付款流水失败：{e}"))?
    };
    let is_paid = matches!(payment_status.as_str(), "paid" | "partial")
        || paid_amount_fen > 0
        || !active_payments.is_empty();

    if is_paid && !input.confirm_paid {
        return Err(format!(
            "该磅单已有付款流水（已付 {:.2} 元），物理删除会一并抹掉付款记录；请勾选「我已核对付款流水」并填写不少于 12 字的删除原因",
            paid_amount_fen as f64 / 100.0
        ));
    }
    let min_len = if is_paid { 12 } else { 6 };
    if reason.chars().count() < min_len {
        return Err(format!(
            "删除原因不得少于 {min_len} 个字（物理删除不可逆，迎检要看得懂为什么删）"
        ));
    }

    // 费用记录（原卸货记录，0064 统一模型）：一单可挂多条，仅 pending 且无任何付款历史
    // （含已撤销付款）可随原单在事务内先留审计再删；已确认/免收/作废与有付款历史的
    // 记录一律禁止物理删除，保证费用账可追溯。
    let fee_infos: Vec<(i64, String, i64)> = {
        let mut stmt = conn
            .prepare(
                "SELECT r.id, r.status,
                        (SELECT COUNT(*) FROM fee_payment_detail d WHERE d.fee_record_id = r.id)
                 FROM fee_record r WHERE r.doc_kind = 'inbound' AND r.doc_id = ?1",
            )
            .map_err(|e| format!("读取费用记录失败：{e}"))?;
        stmt.query_map(params![id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .and_then(|m| m.collect::<Result<Vec<_>, _>>())
            .map_err(|e| format!("读取费用记录失败：{e}"))?
    };
    for (_, status, pay_cnt) in &fee_infos {
        if *status != "pending" || *pay_cnt > 0 {
            return Err(format!(
                "磅单 {order_no} 已关联不可物理删除的费用记录（状态 {status}，付款核销 {pay_cnt} 笔）；请保留该单或先由站长核对处理费用账"
            ));
        }
    }

    // -------------------------------------------------------------- 审计快照
    // 整行 + 关联摘要先落审计，再动手删行：哪怕后面任何一步失败回滚，也不会留下"删了却没记"的空洞。
    let before_order: Value = {
        let mut stmt = conn
            .prepare("SELECT * FROM weigh_order WHERE id = ?1")
            .map_err(|e| format!("读取磅单快照失败：{e}"))?;
        let cols = column_names(&stmt);
        stmt.query_row(params![id], |r| row_to_json(&cols, r))
            .map_err(|e| format!("读取磅单快照失败：{e}"))?
    };
    let before_related: Vec<Value> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, doc_kind, order_id, seq, weigh_type, weight_01kg, aligned_weight_01kg, captured_at
                 FROM weigh_record WHERE doc_kind = 'weigh_order' AND order_id = ?1 ORDER BY seq",
            )
            .map_err(|e| format!("读取称重轨迹失败：{e}"))?;
        let cols = column_names(&stmt);
        let rows = stmt
            .query_map(params![id], |r| row_to_json(&cols, r))
            .map_err(|e| format!("读取称重轨迹失败：{e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取称重轨迹失败：{e}"))?
    };
    let snapshot = json!({
        "order": before_order,
        "weigh_records": before_related,
        "settlements": linked_settlements.iter().map(|(_, no)| no).collect::<Vec<_>>(),
        "payments": active_payments.iter().map(|(_, no, fen)| json!({ "pay_no": no, "amount_fen": fen })).collect::<Vec<_>>(),
        "fee_records": fee_infos.iter().map(|(rid, st, _)| json!({ "id": rid, "status": st })).collect::<Vec<_>>(),
    });
    let audit_reason = format!(
        "{reason}｜状态 {status}，付款 {payment_status}，已付 {:.2} 元，含结算单 {}、付款流水 {} 笔",
        paid_amount_fen as f64 / 100.0,
        if linked_settlements.is_empty() { "无".to_string() } else { linked_settlements.iter().map(|(_, no)| no.as_str()).collect::<Vec<_>>().join("/") },
        active_payments.len(),
    );
    write_delete_audit(conn, actor, &order_no, &audit_reason, &snapshot)?;

    // -------------------------------------------------------------- 级联清理
    let mut report = OrderDeleteReport {
        order_no: order_no.clone(),
        paid_amount_fen,
        deleted_weigh_records: 0,
        deleted_qc_reports: 0,
        deleted_settlements: Vec::new(),
        deleted_payments: 0,
        deleted_print_logs: 0,
        deleted_attachments: 0,
    };

    // 1) 先断所有外键指针：红冲自引用、化验依据、流转卡、库存冲销自引用
    conn.execute(
        "UPDATE weigh_order SET reversed_order_id = NULL, reverse_of_id = NULL
         WHERE reversed_order_id = ?1 OR reverse_of_id = ?1",
        params![id],
    )
    .map_err(|e| format!("解除红冲关联失败：{e}"))?;
    conn.execute(
        "UPDATE weigh_order SET qc_report_id = NULL
         WHERE qc_report_id IN (SELECT id FROM qc_report WHERE order_id = ?1)",
        params![id],
    )
    .map_err(|e| format!("解除化验单引用失败：{e}"))?;
    conn.execute(
        "UPDATE card SET status = 'in_pool', current_order_id = NULL, updated_at = ?2
         WHERE current_order_id = ?1",
        params![id, now_iso()],
    )
    .map_err(|e| format!("释放流转卡失败：{e}"))?;
    conn.execute(
        "UPDATE stock_movement SET reversal_of_id = NULL
         WHERE reversal_of_id IN (SELECT id FROM stock_movement WHERE order_id = ?1)",
        params![id],
    )
    .map_err(|e| format!("解除库存冲销关联失败：{e}"))?;
    conn.execute(
        "UPDATE qc_report SET first_report_id = NULL
         WHERE first_report_id IN (SELECT id FROM qc_report WHERE order_id = ?1)",
        params![id],
    )
    .map_err(|e| format!("解除复检关联失败：{e}"))?;

    // 2) 收集要一并清掉的附件 id（含称重抓拍、化验照片、结算签字）
    let mut attachment_ids: Vec<i64> = {
        let mut stmt = conn
            .prepare("SELECT id FROM attachment WHERE order_id = ?1")
            .map_err(|e| format!("读取磅单附件失败：{e}"))?;
        let rows = stmt
            .query_map(params![id], |r| r.get::<_, i64>(0))
            .map_err(|e| format!("读取磅单附件失败：{e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取磅单附件失败：{e}"))?
    };
    for sql in [
        "SELECT photo_attachment_id FROM weigh_record WHERE doc_kind = 'weigh_order' AND order_id = ?1 AND photo_attachment_id IS NOT NULL",
        "SELECT photo_attachment_id FROM qc_report WHERE order_id = ?1 AND photo_attachment_id IS NOT NULL",
    ] {
        let mut stmt = conn.prepare(sql).map_err(|e| format!("读取照片引用失败：{e}"))?;
        let rows = stmt
            .query_map(params![id], |r| r.get::<_, i64>(0))
            .map_err(|e| format!("读取照片引用失败：{e}"))?;
        attachment_ids.extend(rows.collect::<Result<Vec<_>, _>>().map_err(|e| format!("读取照片引用失败：{e}"))?);
    }
    // 3) 自定义字段值与库存投影（in 腿由磅单派生，直接删；out 腿不碰）
    conn.execute(
        "DELETE FROM custom_field_value WHERE entity = 'weigh_order' AND entity_id = ?1",
        params![id],
    )
    .map_err(|e| format!("清理磅单自定义字段失败：{e}"))?;
    conn.execute("DELETE FROM stock_movement WHERE order_id = ?1", params![id])
        .map_err(|e| format!("清理库存投影失败：{e}"))?;

    // 4) 称重轨迹（weigh_record 自 0029 起无 FK，但按 doc_kind 归属本单）
    report.deleted_weigh_records = conn
        .execute(
            "DELETE FROM weigh_record WHERE doc_kind = 'weigh_order' AND order_id = ?1",
            params![id],
        )
        .map_err(|e| format!("清理称重轨迹失败：{e}"))?;
    // 5) 化验单与指标（qc_indicator 有 ON DELETE CASCADE，仍显式删一遍保证干净）
    report.deleted_qc_reports = conn
        .execute("DELETE FROM qc_report WHERE order_id = ?1", params![id])
        .map_err(|e| format!("清理化验单失败：{e}"))?;

    // 6) 结算：先摘本单明细；结算单若再无明细就整单连同付款/代收明细删掉，否则重算汇总
    conn.execute("DELETE FROM settlement_order WHERE order_id = ?1", params![id])
        .map_err(|e| format!("清理结算明细失败：{e}"))?;
    for (sid, settle_no) in &linked_settlements {
        let remain: i64 = conn
            .query_row("SELECT COUNT(*) FROM settlement_order WHERE settlement_id = ?1", params![sid], |r| r.get(0))
            .map_err(|e| format!("核对结算明细失败：{e}"))?;
        if remain == 0 {
            if let Some(sig) = conn
                .query_row(
                    "SELECT signature_attachment_id FROM settlement WHERE id = ?1",
                    params![sid],
                    |r| r.get::<_, Option<i64>>(0),
                )
                .optional()
                .map_err(|e| format!("读取结算签字附件失败：{e}"))?
                .flatten()
            {
                attachment_ids.push(sig);
            }
            report.deleted_payments += conn
                .execute("DELETE FROM payment_record WHERE settlement_id = ?1", params![sid])
                .map_err(|e| format!("清理结算付款流水失败：{e}"))?;
            report.deleted_print_logs += conn
                .execute(
                    "DELETE FROM print_log WHERE (doc_type = 'settlement_voucher' AND doc_id = ?1)
                        OR (doc_type = 'settlement_voucher' AND doc_no = ?2)",
                    params![sid, settle_no],
                )
                .map_err(|e| format!("清理结算打印日志失败：{e}"))?;
            conn.execute("DELETE FROM settlement WHERE id = ?1", params![sid])
                .map_err(|e| format!("清理结算单失败：{e}"))?;
            report.deleted_settlements.push(settle_no.clone());
        } else {
            recompute_settlement(conn, *sid)?;
        }
    }
    // 按单直接挂的付款流水（不经过结算单）
    report.deleted_payments += conn
        .execute("DELETE FROM payment_record WHERE order_id = ?1", params![id])
        .map_err(|e| format!("清理直付流水失败：{e}"))?;

    // 7) 打印留痕（doc_id 或 doc_no 两条都兜，历史数据可能挂零）
    report.deleted_print_logs += conn
        .execute(
            "DELETE FROM print_log WHERE doc_type = 'weigh_order' AND (doc_id = ?1 OR doc_no = ?2)",
            params![id, order_no],
        )
        .map_err(|e| format!("清理打印留痕失败：{e}"))?;

    // 8) 附件记录与磁盘文件。删文件失败只告警（与 attachment::delete_image 同口径），不回滚数据库。
    attachment_ids.sort_unstable();
    attachment_ids.dedup();
    for aid in attachment_ids {
        if let Some(dir) = app_dir {
            crate::attachment::delete_image(conn, dir, aid)?;
        } else {
            conn.execute("DELETE FROM attachment WHERE id = ?1", params![aid])
                .map_err(|e| format!("清理附件记录失败：{e}"))?;
        }
        report.deleted_attachments += 1;
    }

    // 9) 仅 pending 且无付款历史的费用记录随原单同事务清理（审计快照已在上面落库）
    for (rid, _, _) in &fee_infos {
        conn.execute("DELETE FROM fee_record WHERE id = ?1", params![rid])
            .map_err(|e| format!("清理费用记录失败：{e}"))?;
    }

    // 10) 最后删磅单行
    conn.execute("DELETE FROM weigh_order WHERE id = ?1", params![id])
        .map_err(|e| format!("删除磅单失败：{e}"))?;
    Ok(Some(report))
}

/// 多单合并结算时，删掉其中一张单后按剩余明细重算汇总，避免结算单与磅单台账对不上。
fn recompute_settlement(conn: &Connection, sid: i64) -> Result<(), String> {
    let sums: (i64, i64, i64, i64, i64, i64, i64, i64) = conn
        .query_row(
            "SELECT COUNT(*),
                    COALESCE(SUM(o.net_weight_01kg), 0),
                    COALESCE(SUM(o.deduct_total_01kg), 0),
                    COALESCE(SUM(so.settlement_weight_01kg), 0),
                    COALESCE(SUM(so.goods_amount_fen), 0),
                    COALESCE(SUM(o.deduction_fee_fen), 0),
                    COALESCE(SUM(o.advance_fee_fen), 0),
                    COALESCE(SUM(o.subsidy_fen), 0)
             FROM settlement_order so JOIN weigh_order o ON o.id = so.order_id
             WHERE so.settlement_id = ?1",
            params![sid],
            |r| {
                Ok((
                    r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?,
                    r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?,
                ))
            },
        )
        .map_err(|e| format!("重算结算单汇总失败：{e}"))?;
    let (count, net, deduct, settle, goods, fee, advance, subsidy) = sums;
    let payable = goods - fee + advance + subsidy;
    let paid: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(amount_fen), 0) FROM payment_record WHERE settlement_id = ?1 AND reversed = 0",
            params![sid],
            |r| r.get(0),
        )
        .map_err(|e| format!("重算结算单已付失败：{e}"))?;
    let pay_status = if paid >= payable && payable > 0 {
        "paid"
    } else if paid > 0 {
        "partial"
    } else {
        "unpaid"
    };
    conn.execute(
        "UPDATE settlement SET order_count = ?2, total_net_01kg = ?3, total_deduct_01kg = ?4,
                total_settle_01kg = ?5, total_goods_fen = ?6, total_deduction_fen = ?7,
                total_advance_fen = ?8, payable_fen = ?9, paid_fen = ?10, payment_status = ?11,
                updated_at = ?12
         WHERE id = ?1",
        params![sid, count, net, deduct, settle, goods, fee, advance, payable, paid, pay_status, now_iso()],
    )
    .map_err(|e| format!("回写结算单汇总失败：{e}"))?;
    Ok(())
}

fn column_names(stmt: &rusqlite::Statement<'_>) -> Vec<String> {
    stmt.column_names().iter().map(|s| (*s).to_string()).collect()
}

fn row_to_json(cols: &[String], r: &Row<'_>) -> rusqlite::Result<Value> {
    let mut map = serde_json::Map::new();
    for (i, name) in cols.iter().enumerate() {
        let v = match r.get_ref(i)? {
            rusqlite::types::ValueRef::Null => Value::Null,
            rusqlite::types::ValueRef::Integer(n) => Value::from(n),
            rusqlite::types::ValueRef::Real(n) => json!(n),
            rusqlite::types::ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).to_string()),
            rusqlite::types::ValueRef::Blob(b) => Value::from(format!("<blob {} bytes>", b.len())),
        };
        map.insert(name.clone(), v);
    }
    Ok(Value::Object(map))
}

fn write_delete_audit(
    conn: &Connection,
    actor: &AuthProfile,
    order_no: &str,
    reason: &str,
    snapshot: &Value,
) -> Result<(), String> {
    let client_info = format!(
        "{} / banghe {}",
        std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| "未知机器".into()),
        env!("CARGO_PKG_VERSION")
    );
    conn.execute(
        "INSERT INTO audit_log (at, actor_id, actor_name, action, entity, entity_no, before_json, reason, result, client_info)
         VALUES (?1, ?2, ?3, 'order.delete', 'weigh_order', ?4, ?5, ?6, 'ok', ?7)",
        params![
            now_iso(),
            actor.id,
            actor.display_name,
            order_no,
            snapshot.to_string(),
            reason,
            client_info,
        ],
    )
    .map_err(|e| format!("写入删除审计失败：{e}"))?;
    Ok(())
}
