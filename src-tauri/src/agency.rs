//! 代收付（自定义支付方式）。候选按结算单选择，批内固化磅单、农户银行资料。只有逐单流水计入支出。
//! 一批＝同一条「代收方式」（payment_method_def，kind='agency'）+ 同一粮站的未付结算单。
//! 所有命令经 write_tx 共用同一会话、角色校验与事务，包括含账号的导出读取。
use crate::{
    auth::AuthProfile,
    db::migrate::now_iso,
    orders::{next_no_daily, write_tx, SETTLE_ROLES},
    settlements::apply_ticket_payment,
};
use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use tauri::AppHandle;

fn db(e: rusqlite::Error) -> String {
    format!("代收付数据读写失败：{e}")
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct Ticket {
    order_no: String,
    business_date: String,
    variety: String,
    weight: i64,
    price: i64,
    goods: i64,
}
#[derive(Serialize)]
pub struct Item {
    pub settlement_id: i64,
    settle_no: String,
    party_id: i64,
    party_name: String,
    bank_account_name: String,
    bank_name: String,
    pub account: String,
    pub amount_fen: i64,
    pub orders: Vec<Ticket>,
}
#[derive(Serialize)]
pub struct Candidate {
    #[serde(flatten)]
    pub item: Item,
    /// 代收方式稳定码 + 显示名 + 代收主体名
    method_code: String,
    method_name: String,
    payee_name: String,
    business_date: String,
    ready: bool,
    #[serde(skip)]
    station: i64,
}
#[derive(Serialize)]
pub struct Head {
    pub id: i64,
    pub agency_no: String,
    method_code: String,
    payee_name: String,
    bank_account_name: String,
    bank_name: String,
    account: String,
    pub total_fen: i64,
    farmer_count: i64,
    settlement_count: i64,
    order_count: i64,
    pub status: String,
    has_receipt: bool,
    trade_no: String,
    paid_at: String,
    created_at: String,
    cancel_reason: String,
}
#[derive(Serialize)]
pub struct Detail {
    pub head: Head,
    pub items: Vec<Item>,
}
#[derive(Serialize)]
pub struct AgencyList {
    pub candidates: Vec<Candidate>,
    pub batches: Vec<Head>,
}
/// 已交付清册必须与磅单一致。作废或冲销整批后才允许改单。
pub(crate) fn ensure_unlocked(c: &Connection, order: i64) -> Result<(), String> {
    let locked: bool = c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM settlement_order so
           JOIN agency_payment_item i ON i.settlement_id=so.settlement_id
           WHERE so.order_id=?1 AND i.is_active=1)",
            [order],
            |r| r.get(0),
        )
        .map_err(db)?;
    if locked {
        return Err("磅单已归入代收付批次，不能改单或作废。请先核对并处理该批次".into());
    }
    Ok(())
}

fn masked(s: &str) -> String {
    let n = s.chars().count();
    if n == 0 {
        return String::new();
    }
    if n <= 4 {
        return "****".into();
    }
    format!("**** {}", s.chars().skip(n - 4).collect::<String>())
}
fn tickets(c: &Connection, id: i64) -> Result<Vec<Ticket>, String> {
    let mut st=c.prepare_cached("SELECT o.order_no,o.business_date,coalesce(v.name,''),so.settlement_weight_01kg,so.price_fen_per_ton,so.goods_amount_fen
        FROM settlement_order so JOIN weigh_order o ON o.id=so.order_id LEFT JOIN grain_variety v ON v.id=o.variety_id
        WHERE so.settlement_id=?1 AND o.status NOT IN ('reversed','rejected','voided') ORDER BY so.seq,so.id").map_err(db)?;
    let rows = st
        .query_map([id], |r| {
            Ok(Ticket {
                order_no: r.get(0)?,
                business_date: r.get(1)?,
                variety: r.get(2)?,
                weight: r.get(3)?,
                price: r.get(4)?,
                goods: r.get(5)?,
            })
        })
        .map_err(db)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db)
}
fn item(r: &Row) -> rusqlite::Result<Item> {
    Ok(Item {
        settlement_id: r.get(0)?,
        settle_no: r.get(1)?,
        party_id: r.get(2)?,
        party_name: r.get(3)?,
        bank_account_name: r.get(4)?,
        bank_name: r.get(5)?,
        account: r.get(6)?,
        amount_fen: r.get(7)?,
        orders: vec![],
    })
}
fn candidates(c: &Connection, ids: Option<&HashSet<i64>>) -> Result<Vec<Candidate>, String> {
    let mut st=c.prepare("SELECT s.id,s.settle_no,p.id,p.name,coalesce(nullif(trim(p.bank_account_name),''),p.name),
        coalesce(trim(p.bank_name),''),coalesce(trim(CAST(p.bank_account_enc AS TEXT)),''),s.payable_fen,
        s.agency_method_code,m.name,vp.name,s.business_date,s.station_id,s.order_count
        FROM settlement s JOIN party p ON p.id=s.party_id
        JOIN payment_method_def m ON m.code=s.agency_method_code
        JOIN party vp ON vp.id=m.through_party_id
        WHERE s.status='normal' AND s.agency_method_code IS NOT NULL AND m.kind='agency'
        AND s.paid_fen=0 AND s.payable_fen>0 AND s.payment_status='unpaid'
        AND NOT EXISTS(SELECT 1 FROM agency_payment_item i WHERE i.settlement_id=s.id AND i.is_active=1)
        ORDER BY s.agency_method_code,s.business_date,s.id").map_err(db)?;
    let mut rows = st.query([]).map_err(db)?;
    let mut result = vec![];
    while let Some(r) = rows.next().map_err(db)? {
        let mut i = item(r).map_err(db)?;
        if ids.is_some_and(|set| !set.contains(&i.settlement_id)) {
            continue;
        }
        i.orders = tickets(c, i.settlement_id)?;
        let count: i64 = r.get(13).map_err(db)?;
        if count != i.orders.len() as i64
            || count == 0
            || i.orders.iter().map(|o| o.goods).sum::<i64>() < i.amount_fen
        {
            return Err(format!("结算单 {} 磅单数量或货款异常，请核对", i.settle_no));
        }
        let ready = !i.bank_name.is_empty()
            && !i.account.is_empty()
            && !i.bank_account_name.trim().is_empty();
        if ids.is_none() {
            i.account = masked(&i.account)
        }
        result.push(Candidate {
            item: i,
            ready,
            method_code: r.get(8).map_err(db)?,
            method_name: r.get(9).map_err(db)?,
            payee_name: r.get(10).map_err(db)?,
            business_date: r.get(11).map_err(db)?,
            station: r.get(12).map_err(db)?,
        });
    }
    Ok(result)
}
fn heads(c: &Connection, id: Option<i64>, full: bool) -> Result<Vec<Head>, String> {
    let mut st=c.prepare("SELECT id,agency_no,method_code,payee_name,bank_account_name,bank_name,CAST(bank_account_enc AS TEXT),
        total_fen,farmer_count,settlement_count,order_count,status,coalesce(trade_no,''),coalesce(paid_at,''),created_at,coalesce(cancel_reason,''),receipt_attachment_id IS NOT NULL
        FROM agency_payment WHERE ?1 IS NULL OR id=?1 ORDER BY id DESC").map_err(db)?;
    let it = st
        .query_map([id], |r| {
            let account: String = r.get(6)?;
            Ok(Head {
                id: r.get(0)?,
                agency_no: r.get(1)?,
                method_code: r.get(2)?,
                payee_name: r.get(3)?,
                bank_account_name: r.get(4)?,
                bank_name: r.get(5)?,
                account: if full { account } else { masked(&account) },
                total_fen: r.get(7)?,
                farmer_count: r.get(8)?,
                settlement_count: r.get(9)?,
                order_count: r.get(10)?,
                status: r.get(11)?,
                trade_no: r.get(12)?,
                paid_at: r.get(13)?,
                created_at: r.get(14)?,
                cancel_reason: r.get(15)?,
                has_receipt: r.get(16)?,
            })
        })
        .map_err(db)?;
    it.collect::<Result<Vec<_>, _>>().map_err(db)
}
pub fn list(c: &Connection) -> Result<AgencyList, String> {
    Ok(AgencyList {
        candidates: candidates(c, None)?,
        batches: heads(c, None, false)?,
    })
}
pub fn detail(c: &Connection, id: i64, full: bool) -> Result<Detail, String> {
    let head = heads(c, Some(id), full)?.pop().ok_or("代收付批次不存在")?;
    let mut st=c.prepare("SELECT settlement_id,settle_no,party_id,party_name,bank_account_name,bank_name,
        CAST(bank_account_enc AS TEXT),amount_fen,orders_json FROM agency_payment_item WHERE agency_payment_id=?1 ORDER BY seq").map_err(db)?;
    let mut rows = st.query([id]).map_err(db)?;
    let mut items = vec![];
    while let Some(r) = rows.next().map_err(db)? {
        let mut i = item(r).map_err(db)?;
        if !full {
            i.account = masked(&i.account);
        }
        let json: String = r.get(8).map_err(db)?;
        i.orders = serde_json::from_str(&json).map_err(|_| "代收付磅单快照损坏")?;
        items.push(i)
    }
    if items.len() as i64 != head.settlement_count
        || items.iter().map(|i| i.amount_fen).sum::<i64>() != head.total_fen
        || items.iter().map(|i| i.orders.len() as i64).sum::<i64>() != head.order_count
    {
        return Err("代收付清册与汇总不符，请核对".into());
    }
    Ok(Detail { head, items })
}

pub fn create(
    c: &Connection,
    actor: &AuthProfile,
    method: String,
    lines: Vec<(i64, i64)>,
) -> Result<Detail, String> {
    let method = method.trim().to_string();
    let ids: HashSet<_> = lines.iter().map(|l| l.0).collect();
    if ids.is_empty() || ids.len() != lines.len() {
        return Err("请勾选结算单，不能重复选择".into());
    }
    let mut chosen = candidates(c, Some(&ids))?;
    if chosen.len() != lines.len() {
        return Err("包含已归集、已付款或失效的结算单，请刷新".into());
    }
    let station = chosen[0].station;
    let mut total = 0_i64;
    let mut farmers = HashSet::new();
    let mut count = 0_i64;
    let expected: std::collections::HashMap<_, _> = lines.into_iter().collect();
    for row in &chosen {
        let i = &row.item;
        if !row.ready {
            return Err(format!("请补齐{}的银行资料", i.party_name));
        }
        if row.method_code != method
            || row.station != station
            || expected.get(&i.settlement_id) != Some(&i.amount_fen)
        {
            return Err("同一批只能选择同一粮站、同一代收方式的结算单，且金额不能变动".into());
        }
        total = total.checked_add(i.amount_fen).ok_or("金额超限")?;
        farmers.insert(i.party_id);
        count += i.orders.len() as i64;
    }
    let now = now_iso();
    let no = next_no_daily(c, "DF")?;
    let n=c.execute("INSERT INTO agency_payment(agency_no,station_id,method_code,payee_name,bank_account_name,bank_name,bank_account_enc,total_fen,farmer_count,settlement_count,order_count,created_at,created_by)
        SELECT ?1,?2,m.code,vp.name,coalesce(nullif(trim(m.bank_account_name),''),vp.name),m.bank_name,m.bank_account_enc,?4,?5,?6,?7,?8,?9
        FROM payment_method_def m JOIN party vp ON vp.id=m.through_party_id
        WHERE m.code=?3 AND m.kind='agency' AND m.is_active=1 AND trim(m.bank_name)<>'' AND m.bank_account_enc IS NOT NULL",
        params![no,station,method,total,farmers.len() as i64,chosen.len() as i64,count,now,actor.id]).map_err(db)?;
    if n != 1 {
        return Err("请先补齐该代收方式的开户银行、收款账号并确认已启用".into());
    }
    let id = c.last_insert_rowid();
    for (seq, row) in chosen.drain(..).enumerate() {
        let i = row.item;
        let json = serde_json::to_string(&i.orders).map_err(|e| e.to_string())?;
        c.execute("INSERT INTO agency_payment_item(agency_payment_id,settlement_id,settle_no,party_id,party_name,bank_account_name,bank_name,bank_account_enc,amount_fen,seq,created_at,orders_json)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![id,i.settlement_id,i.settle_no,i.party_id,i.party_name,i.bank_account_name,i.bank_name,i.account.as_bytes(),i.amount_fen,seq as i64+1,now,json]).map_err(db)?;
    }
    crate::system::try_audit(
        c,
        actor,
        "agency.create",
        "agency_payment",
        &no,
        &format!("归集货款 {total} 分"),
    )?;
    detail(c, id, false)
}

pub fn change(
    c: &Connection,
    actor: &AuthProfile,
    id: i64,
    action: &str,
    value: &str,
) -> Result<Detail, String> {
    let value = value.trim();
    let d = detail(c, id, false)?;
    let h = &d.head;
    let now = now_iso();
    if value.is_empty() {
        return Err("请填写银行流水号或操作原因".into());
    }
    match (action, h.status.as_str()) {
        ("pay", "pending") => {
            if c.query_row(
                "SELECT EXISTS(SELECT 1 FROM agency_payment WHERE status='paid' AND trade_no=?1)",
                [value],
                |r| r.get::<_, bool>(0),
            )
            .map_err(db)?
            {
                return Err("此银行流水号已有付款记录".into());
            }
            for i in &d.items {
                let valid:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM settlement s JOIN agency_payment a ON a.id=?2
                    WHERE s.id=?1 AND s.settle_no=?3 AND s.agency_method_code=a.method_code AND s.party_id=?4
                      AND s.station_id=a.station_id AND s.agency_method_code IS NOT NULL AND s.status='normal')",
                    params![i.settlement_id,id,i.settle_no,i.party_id],|r|r.get(0)).map_err(db)?;
                if !valid
                    || tickets(c, i.settlement_id)?
                        .iter()
                        .map(|o| &o.order_no)
                        .ne(i.orders.iter().map(|o| &o.order_no))
                {
                    return Err(format!("{} 已变更，请重新归集", i.settle_no));
                }
                c.execute("UPDATE settlement SET payee_name=?2, payee_account_enc=(SELECT bank_account_enc FROM agency_payment WHERE id=?3) WHERE id=?1",params![i.settlement_id,h.payee_name,id]).map_err(db)?;
                let (_, pay_no) = apply_ticket_payment(
                    c,
                    actor,
                    &i.settle_no,
                    i.amount_fen,
                    &h.method_code,
                    Some(value),
                    Some(&h.agency_no),
                    &now,
                )?;
                let n=c.execute("UPDATE agency_payment_item SET payment_record_id=(SELECT id FROM payment_record WHERE pay_no=?3)
                    WHERE agency_payment_id=?1 AND settlement_id=?2 AND payment_record_id IS NULL AND is_active=1",params![id,i.settlement_id,pay_no]).map_err(db)?;
                if n != 1 {
                    return Err("该笔付款已登记或作废".into());
                }
            }
            c.execute("UPDATE agency_payment SET status='paid',paid_at=?2,paid_by=?3,trade_no=?4 WHERE id=?1",params![id,now,actor.id,value]).map_err(db)?;
        }
        ("cancel", "pending") | ("reverse", "paid") => {
            let status = if action == "reverse" {
                let n=c.execute("UPDATE payment_record SET reversed=1 WHERE reversed=0 AND batch_no=?2 AND id IN
                    (SELECT payment_record_id FROM agency_payment_item WHERE agency_payment_id=?1 AND is_active=1)",params![id,h.agency_no]).map_err(db)?;
                if n != d.items.len() {
                    return Err("原付款流水不完整，不能冲销".into());
                }
                for i in &d.items {
                    let updated=c.execute("UPDATE settlement SET paid_fen=0,payment_status='unpaid',main_method=NULL,updated_at=?2
                        WHERE id=?1 AND status='normal' AND paid_fen=?3 AND agency_method_code IS NOT NULL",params![i.settlement_id,now,i.amount_fen]).map_err(db)?;
                    if updated != 1 {
                        return Err("结算记录已变化，不能冲销".into());
                    }
                    c.execute("UPDATE weigh_order SET paid_amount_fen=0,payment_status='unpaid',payment_method=NULL,paid_at=NULL,updated_at=?2
                        WHERE id IN (SELECT order_id FROM settlement_order WHERE settlement_id=?1)",params![i.settlement_id,now]).map_err(db)?;
                }
                "reversed"
            } else {
                "cancelled"
            };
            c.execute(
                "UPDATE agency_payment_item SET is_active=0 WHERE agency_payment_id=?1",
                [id],
            )
            .map_err(db)?;
            c.execute("UPDATE agency_payment SET status=?2,cancelled_at=?3,cancelled_by=?4,cancel_reason=?5 WHERE id=?1",params![id,status,now,actor.id,value]).map_err(db)?;
        }
        _ => return Err("批次状态已变更，无法执行该操作".into()),
    }
    crate::system::try_audit(
        c,
        actor,
        &format!("agency.{action}"),
        "agency_payment",
        &h.agency_no,
        value,
    )?;
    detail(c, id, false)
}

#[tauri::command]
pub async fn agency_list(app: AppHandle) -> Result<AgencyList, String> {
    write_tx(&app, |c, _| list(c), SETTLE_ROLES, "查看代收付批次").await
}
#[tauri::command]
pub async fn agency_create(
    app: AppHandle,
    method: String,
    lines: Vec<(i64, i64)>,
) -> Result<Detail, String> {
    write_tx(
        &app,
        move |c, a| create(c, a, method, lines),
        SETTLE_ROLES,
        "生成代收付批次",
    )
    .await
}
#[tauri::command]
pub async fn agency_change(
    app: AppHandle,
    id: i64,
    action: String,
    value: String,
) -> Result<Detail, String> {
    write_tx(
        &app,
        move |c, a| change(c, a, id, &action, &value),
        SETTLE_ROLES,
        "处理代收付批次",
    )
    .await
}
#[tauri::command]
pub async fn agency_detail(app: AppHandle, id: i64, full: bool) -> Result<Detail, String> {
    write_tx(
        &app,
        move |c, a| {
            let d = detail(c, id, full)?;
            if full {
                if !matches!(d.head.status.as_str(), "paid" | "pending") {
                    return Err("已作废、已冲销的清单不能用于发放".into());
                }
                crate::system::try_audit(
                    c,
                    a,
                    "pii.read",
                    "agency_payment",
                    &d.head.agency_no,
                    "导出代收付清册，含代收主体及农户完整银行账号",
                )?;
            }
            Ok(d)
        },
        SETTLE_ROLES,
        "查看代收付清册",
    )
    .await
}

#[tauri::command]
pub async fn agency_receipt(
    app: AppHandle,
    id: i64,
    path: Option<String>,
) -> Result<crate::attachment::ImageForDisplay, String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    write_tx(
        &app,
        move |c, actor| {
            let (existing, no, status): (Option<i64>, String, String) = c
                .query_row(
                    "SELECT receipt_attachment_id,agency_no,status FROM agency_payment WHERE id=?1",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .map_err(db)?;
            let att = if let Some(path) = path {
                if existing.is_some() || status != "paid" {
                    return Err("仅已付款且未上传回单的批次可以添加回单".into());
                }
                let (bytes, kind) = crate::attachment::load_image_file(&path)?;
                let att = crate::camera::store_image(
                    c,
                    &dir,
                    &bytes,
                    &crate::camera::ImageMeta {
                        biz_type: "other",
                        biz_id: Some(id),
                        order_id: None,
                        kind,
                        tag: &format!("agency{id}"),
                        source_device_id: None,
                        operator_id: actor.id,
                    },
                )?;
                c.execute(
                    "UPDATE agency_payment SET receipt_attachment_id=?1 WHERE id=?2",
                    params![att, id],
                )
                .map_err(db)?;
                crate::system::try_audit(
                    c,
                    actor,
                    "agency.receipt",
                    "agency_payment",
                    &no,
                    "添加汇款回单",
                )?;
                att
            } else {
                existing.ok_or("未上传回单")?
            };
            crate::system::try_audit(c, actor, "pii.read", "agency_payment", &no, "查看汇款回单")?;
            crate::attachment::read_for_display(c, &dir, att, actor.id)
        },
        SETTLE_ROLES,
        "代收付回单",
    )
    .await
}

#[tauri::command]
pub async fn agency_save_xlsx(
    app: AppHandle,
    id: i64,
    path: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let path = std::path::PathBuf::from(path);
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("xlsx"))
        || !bytes.starts_with(b"PK\x03\x04")
    {
        return Err("请选择 .xlsx 保存位置".into());
    }
    write_tx(&app,move|c,actor|{
        let no:String=c.query_row("SELECT agency_no FROM agency_payment WHERE id=?1 AND status IN ('pending','paid')",[id],|r|r.get(0)).map_err(db)?;
        crate::system::try_audit(c,actor,"agency.export","agency_payment",&no,"保存发放清册及磅单明细")?;
        std::fs::write(path,bytes).map_err(|e|format!("清册写入失败：{e}"))
    },SETTLE_ROLES,"导出代收付清册").await
}
