//! 磅单 Excel 批量导入（`docs/templates/磅禾-磅单导入模板.xlsx`）。
//!
//! 列契约固定为 10 列，按表头名定位（不是按列序，站长换列顺序也不至于错位）：
//!   业务日期 | 售粮人姓名 | 身份证号 | 手机号 | 品种 | 毛重(kg) | 皮重(kg) | 单价(元/公斤) | 车牌号 | 备注
//!
//! 业务口径：
//!  - 身份证号与手机号至少填一项；按指纹/号码匹配现有农户，无则自动建 farmer 档案；
//!  - 只有净重、没有毛重/皮重的历史数据，按「毛重列填净重、皮重填 0」导入（与模板填写说明一致）；
//!  - 净重 = 毛重 − 皮重、结算重量 = 净重、货款 = 结算重量 × 单价、应付 = 货款，均由本模块一次算清；
//!  - 导入的磅单为 `to_settle`（已称重已定价、待结算），单号走 `orders::next_no("BD")`，
//!    称重来源 `manual`，并补两条 `weigh_record` 轨迹，详情页与台账都能完整显示。
//!
//! 全量校验、整批成败：先校验全部数据行（不写库），只要有一行不合法就整批拒绝、
//! 一条都不写；全部通过后再在一个保存点内写入，写入中途任何失败也整体回滚。
//! 不允许出现「部分成功、部分失败」。
//!
//! 防重复导入（双层，均为整行拒绝，预览即暴露）：
//!  - 库内重复：库中已存在「同业务日期 + 同一农户 + 同品种 + 同毛重 + 同皮重」的有效磅单
//!    （不比较单价，改过价也算同一车；已作废/红冲/驳回的单不拦），按身份（证号/手机号/姓名）匹配农户；
//!  - 表内重复：同一个 Excel 里两行关键字段完全相同，后面的行提示与第 N 行重复。
//! 不按 Excel 文件哈希拦截：WPS 另存会改字节，且删掉误导入的单后应允许重导。

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use chrono::{Duration, NaiveDate};
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use zip::ZipArchive;

use crate::auth::AuthProfile;
use crate::orders::{self, write_tx, FLOOR_ROLES};

const MAX_XLSX_BYTES: u64 = 10 * 1024 * 1024;
/// 模板列头，缺一列就拒收，避免靠猜列序把重量导进单价
const HEADERS: [&str; 10] = [
    "业务日期", "售粮人姓名", "身份证号", "手机号", "品种", "毛重(kg)", "皮重(kg)", "单价(元/公斤)", "车牌号", "备注",
];

/// 最小导入模板随二进制内嵌：站长在「磅单中心 → 下载模板」一键另存，不用去仓库或安装目录翻文件。
/// 改动模板后需重新编译才会生效（与迁移一样编进 exe）。
const TEMPLATE_BYTES: &[u8] = include_bytes!("../../docs/templates/磅禾-磅单导入模板.xlsx");

#[derive(Debug, Deserialize)]
pub struct OrderExcelImportInput {
    pub path: String,
}

/// 把内嵌的最小导入模板另存到站长选定的位置（保存对话框由前端打开）。
/// 只写文件、不碰库，所以不需要事务与岗位闸门。
#[tauri::command]
pub async fn order_import_template_save(path: String) -> Result<String, String> {
    save_template_to(&path)
}

fn save_template_to(path: &str) -> Result<String, String> {
    let mut target = PathBuf::from(path.trim());
    if !target.is_absolute() {
        return Err("保存位置无效，请重新选择".into());
    }
    if target.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("xlsx")) != Some(true) {
        target.set_extension("xlsx");
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败（{}）：{e}", parent.display()))?;
    }
    std::fs::write(&target, TEMPLATE_BYTES).map_err(|e| format!("写入模板失败（{}）：{e}", target.display()))?;
    Ok(target.display().to_string())
}

#[derive(Debug, Clone, Serialize)]
pub struct OrderImportRow {
    pub row: usize,
    pub order_no: Option<String>,
    pub party_name: String,
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct OrderImportReport {
    pub total: usize,
    pub imported: usize,
    pub failed: usize,
    pub rows: Vec<OrderImportRow>,
}

/// 预览结果：与导入用同一套逐行校验，只读不写库。
/// 前端据此展示全部列与逐行状态；只要 invalid > 0 就不允许确认导入。
#[derive(Debug, Clone, Serialize)]
pub struct OrderImportPreviewRow {
    pub row: usize,
    /// 与模板 10 列一一对应的原始单元格文本（已去首尾空白）
    pub cells: Vec<String>,
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct OrderImportPreview {
    pub total: usize,
    pub valid: usize,
    pub invalid: usize,
    pub headers: Vec<String>,
    pub rows: Vec<OrderImportPreviewRow>,
}

/// 导入前预览：解析文件并逐行校验，不写库、不取号、不建档。
#[tauri::command]
pub async fn order_import_preview(app: AppHandle, input: OrderExcelImportInput) -> Result<OrderImportPreview, String> {
    let path = checked_import_path(&input.path)?;
    let table = read_xlsx_first_sheet(&path)?;
    // 预览内含一次「演练写入 → 整体回滚」，借事务持锁保证演练期间不受并发写入干扰
    write_tx(&app, move |conn, actor| preview_rows(conn, actor, &table), FLOOR_ROLES, "预览磅单 Excel").await
}

fn checked_import_path(raw: &str) -> Result<std::path::PathBuf, String> {
    let path = std::path::PathBuf::from(raw);
    if !path.is_absolute() {
        return Err("只能导入绝对路径的 Excel 文件".into());
    }
    if path.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("xlsx")) != Some(true) {
        return Err("只支持 .xlsx 格式的磅单导入模板".into());
    }
    let meta = std::fs::metadata(&path).map_err(|e| format!("打不开要导入的文件：{e}"))?;
    if meta.len() > MAX_XLSX_BYTES {
        return Err("Excel 文件超过 10 MB，请拆分后再导入".into());
    }
    Ok(path)
}

#[tauri::command]
pub async fn order_import_excel(app: AppHandle, input: OrderExcelImportInput) -> Result<OrderImportReport, String> {
    let path = checked_import_path(&input.path)?;
    // 解析放在写入事务之前：文件坏了根本不碰库、不取号
    let table = read_xlsx_first_sheet(&path)?;
    write_tx(&app, move |conn, actor| import_rows(conn, actor, &table), FLOOR_ROLES, "导入磅单 Excel").await
}

/* ------------------------------------------------------------------ xlsx 解析 */

/// 取第一张工作表为二维文本表；共享字符串、inlineStr、数字、Excel 日期序列都折成字符串。
pub fn read_xlsx_first_sheet(path: &Path) -> Result<Vec<Vec<String>>, String> {
    let file = File::open(path).map_err(|e| format!("打不开 Excel 文件：{e}"))?;
    let mut zip = ZipArchive::new(file).map_err(|e| format!("Excel 文件不是有效的 xlsx 压缩包：{e}"))?;
    let shared = read_shared_strings(&mut zip)?;
    let sheet_path = first_sheet_path(&mut zip)?;
    let mut xml = Vec::new();
    zip.by_name(&sheet_path)
        .map_err(|e| format!("找不到工作表 {sheet_path}：{e}"))?
        .read_to_end(&mut xml)
        .map_err(|e| format!("读取工作表失败：{e}"))?;
    read_sheet_xml(&xml, &shared)
}

fn read_shared_strings(zip: &mut ZipArchive<File>) -> Result<Vec<String>, String> {
    let Ok(mut entry) = zip.by_name("xl/sharedStrings.xml") else {
        return Ok(Vec::new());
    };
    let mut xml = Vec::new();
    entry.read_to_end(&mut xml).map_err(|e| format!("读取共享字符串失败：{e}"))?;
    let mut reader = Reader::from_reader(xml.as_slice());
    reader.config_mut().trim_text(true);
    let mut out = Vec::new();
    let mut in_si = false;
    let mut cur = String::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) if e.name().as_ref() == "si" => {
                in_si = true;
                cur.clear();
            }
            Ok(Event::End(e)) if e.name().as_ref() == "si" => {
                out.push(std::mem::take(&mut cur));
                in_si = false;
            }
            Ok(Event::Text(e)) if in_si => cur.push_str(e.as_ref()),
            Ok(Event::CData(e)) if in_si => cur.push_str(e.as_ref()),
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("解析共享字符串失败：{e}")),
            _ => {}
        }
    }
    Ok(out)
}

/// 从 workbook.xml + rels 找第一张工作表的包内路径（不信写死的 sheet1.xml）
fn first_sheet_path(zip: &mut ZipArchive<File>) -> Result<String, String> {
    let mut wb = Vec::new();
    zip.by_name("xl/workbook.xml")
        .map_err(|e| format!("找不到工作簿定义：{e}"))?
        .read_to_end(&mut wb)
        .map_err(|e| format!("读取工作簿定义失败：{e}"))?;
    let mut rid = String::new();
    {
        let mut reader = Reader::from_reader(wb.as_slice());
        reader.config_mut().trim_text(true);
        loop {
            match reader.read_event() {
                Ok(Event::Empty(e)) | Ok(Event::Start(e)) if e.name().as_ref() == "sheet" => {
                    if let Some(v) = attr(&e, "r:id") {
                        rid = v;
                        break;
                    }
                }
                Ok(Event::Eof) => break,
                Err(e) => return Err(format!("解析工作簿失败：{e}")),
                _ => {}
            }
        }
    }
    if rid.is_empty() {
        return Err("工作簿里没有工作表".into());
    }
    let mut rels = Vec::new();
    zip.by_name("xl/_rels/workbook.xml.rels")
        .map_err(|e| format!("找不到工作表关系表：{e}"))?
        .read_to_end(&mut rels)
        .map_err(|e| format!("读取工作表关系表失败：{e}"))?;
    let mut target = String::new();
    let mut reader = Reader::from_reader(rels.as_slice());
    reader.config_mut().trim_text(true);
    loop {
        match reader.read_event() {
            Ok(Event::Empty(e)) | Ok(Event::Start(e)) if e.name().as_ref() == "Relationship" => {
                if attr(&e, "Id").as_deref() == Some(rid.as_str()) {
                    target = attr(&e, "Target").unwrap_or_default();
                    break;
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("解析工作表关系表失败：{e}")),
            _ => {}
        }
    }
    if target.is_empty() {
        return Err(format!("找不到工作表 {rid} 对应的文件"));
    }
    let target = target.trim_start_matches('/');
    let base = if target.starts_with("xl/") { "" } else { "xl/" };
    let joined = format!("{base}{target}");
    let mut parts: Vec<&str> = Vec::new();
    for seg in joined.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop().ok_or_else(|| "工作表路径非法".to_string())?;
            }
            other => parts.push(other),
        }
    }
    Ok(parts.join("/"))
}

fn attr(e: &BytesStart<'_>, key: &str) -> Option<String> {
    e.attributes()
        .flatten()
        .find(|a| a.key.as_ref() == key)
        .map(|a| a.value.to_string())
}

fn col_index(cell_ref: &str) -> Option<usize> {
    let mut n = 0usize;
    let mut any = false;
    for c in cell_ref.chars() {
        match c.to_ascii_uppercase() {
            'A'..='Z' => {
                n = n * 26 + (c.to_ascii_uppercase() as u8 - b'A' + 1) as usize;
                any = true;
            }
            _ if any => break,
            _ => {}
        }
    }
    any.then_some(n.saturating_sub(1))
}

fn read_sheet_xml(xml: &[u8], shared: &[String]) -> Result<Vec<Vec<String>>, String> {
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().trim_text(true);
    let mut rows = Vec::new();
    let mut cur_row: Vec<String> = Vec::new();
    let mut in_row = false;
    let mut in_c = false;
    let mut in_v = false;
    let mut in_is = false;
    let mut cell_type = String::new();
    let mut cell_ref = String::new();
    let mut value = String::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => match e.name().as_ref() {
                "row" => {
                    in_row = true;
                    cur_row.clear();
                }
                "c" if in_row => {
                    in_c = true;
                    cell_type = attr(&e, "t").unwrap_or_default();
                    cell_ref = attr(&e, "r").unwrap_or_default();
                    value.clear();
                }
                "v" if in_c => in_v = true,
                "is" if in_c => in_is = true,
                _ => {}
            },
            Ok(Event::Empty(e)) if e.name().as_ref() == "c" && in_row => {
                // 空单元格：<c r="C3" />，补齐占位保证列位不错
                let idx = col_index(&attr(&e, "r").unwrap_or_default()).unwrap_or(cur_row.len());
                while cur_row.len() <= idx {
                    cur_row.push(String::new());
                }
            }
            Ok(Event::Text(e)) if in_v || in_is => value.push_str(e.as_ref()),
            Ok(Event::CData(e)) if in_v || in_is => value.push_str(e.as_ref()),
            Ok(Event::End(e)) => match e.name().as_ref() {
                "v" => in_v = false,
                "is" => in_is = false,
                "c" if in_c => {
                    let idx = col_index(&cell_ref).unwrap_or(cur_row.len());
                    while cur_row.len() <= idx {
                        cur_row.push(String::new());
                    }
                    let text = if cell_type == "s" {
                        value
                            .trim()
                            .parse::<usize>()
                            .ok()
                            .and_then(|i| shared.get(i).cloned())
                            .unwrap_or_default()
                    } else {
                        value.clone()
                    };
                    cur_row[idx] = text;
                    in_c = false;
                }
                "row" if in_row => {
                    rows.push(std::mem::take(&mut cur_row));
                    in_row = false;
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("解析工作表失败：{e}")),
            _ => {}
        }
    }
    Ok(rows)
}

/* ------------------------------------------------------------------ 逐行导入 */

fn cell<'a>(row: &'a [String], idx: &HashMap<&str, usize>, key: &str) -> &'a str {
    row.get(*idx.get(key).unwrap_or(&usize::MAX))
        .map(|s| s.trim())
        .unwrap_or("")
}

fn parse_decimal(raw: &str, label: &str) -> Result<f64, String> {
    let clean: String = raw.chars().filter(|c| !c.is_whitespace() && *c != ',' && *c != '，').collect();
    if clean.is_empty() {
        return Err(format!("{label}不能为空"));
    }
    let v: f64 = clean.parse().map_err(|_| format!("{label}「{raw}」不是数字"))?;
    if !v.is_finite() {
        return Err(format!("{label}「{raw}」不是有效数字"));
    }
    Ok(v)
}

fn parse_date(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("业务日期不能为空".into());
    }
    let normalized = s.replace(['/', '.'], "-");
    if let Ok(d) = NaiveDate::parse_from_str(&normalized, "%Y-%m-%d") {
        return Ok(d.format("%Y-%m-%d").to_string());
    }
    // Excel/WPS 把日期存成 1900 系统序列号（单元格格式被改坏时会出现）
    if let Ok(serial) = normalized.parse::<i64>() {
        if (1..=80_000).contains(&serial) {
            let epoch = NaiveDate::from_ymd_opt(1899, 12, 30).unwrap();
            if let Some(d) = epoch.checked_add_signed(Duration::days(serial)) {
                return Ok(d.format("%Y-%m-%d").to_string());
            }
        }
    }
    Err(format!("业务日期「{s}」格式不对，要 YYYY-MM-DD"))
}

/// 18 位居民身份证号：前 17 位数字 + 末位校验码（GB 11643，校验位可为 X 或 x）。
fn valid_id_card(no: &str) -> bool {
    let b = no.as_bytes();
    if b.len() != 18 || !b[..17].iter().all(|c| c.is_ascii_digit()) {
        return false;
    }
    let last = b[17].to_ascii_uppercase();
    if !(last.is_ascii_digit() || last == b'X') {
        return false;
    }
    const WEIGHTS: [u32; 17] = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    const CHECK_CODES: &[u8] = b"10X98765432";
    let sum: u32 = b[..17]
        .iter()
        .enumerate()
        .map(|(i, c)| ((c - b'0') as u32) * WEIGHTS[i])
        .sum();
    last == CHECK_CODES[(sum % 11) as usize]
}

fn valid_phone(no: &str) -> bool {
    let b = no.as_bytes();
    b.len() == 11 && b[0] == b'1' && b.iter().all(|c| c.is_ascii_digit())
}

/// 匹配现有农户；没有则按档案侧同一套 PII 口径现场建档（证号哈希、电话密文、户号、审计）。
/// 返回 `(party_id, 提示)`：手机号被别的档案占用而未能写进农户时给出提示。
fn resolve_party(
    conn: &Connection,
    actor: &AuthProfile,
    name: &str,
    id_card: &str,
    phone: &str,
    now: &str,
) -> Result<(i64, Option<String>), String> {
    let fp = orders::id_card_fp(id_card);
    let phone_opt = Some(phone.to_string());
    let ph = orders::phone_key(phone_opt.as_ref());
    let by_fp: Option<(i64, String)> = match &fp {
        Some(f) => conn
            .query_row(
                "SELECT id, name FROM party WHERE id_card_no_fp = ?1 AND deleted_at IS NULL",
                params![f],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("查询农户档案失败：{e}"))?,
        None => None,
    };
    let by_phone: Option<(i64, String)> = match &ph {
        Some(p) => conn
            .query_row(
                "SELECT id, name FROM party WHERE phone_enc = ?1 AND deleted_at IS NULL",
                params![p],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("查询农户档案失败：{e}"))?,
        None => None,
    };
    if let (Some(a), Some(b)) = (&by_fp, &by_phone) {
        if a.0 != b.0 {
            return Err(format!("身份证号命中档案「{}」、手机号命中「{}」，请先在档案里核对合并", a.1, b.1));
        }
    }
    // 匹配优先级：身份证号是强身份；手机号只在「没填证号」或「证号也命中同一人」时参与匹配。
    // 填了证号却没命中任何档案（说明手机号撞到了别人的档案，如村集体共用号码）→ 不合并、不拦下，
    // 改按证号建档；该手机号因唯一索引已被占用，不再写入农户档案。
    let matched = match (&by_fp, &by_phone) {
        (Some(a), _) => Some((a.clone(), true)),
        (None, Some(b)) => {
            if fp.is_some() && b.1 != name {
                None
            } else {
                Some((b.clone(), false))
            }
        }
        (None, None) => None,
    };
    if let Some(((id, existing), by_id_card)) = matched {
        if existing != name {
            return if by_id_card {
                Err(format!("身份证号命中档案「{existing}」，与表内姓名「{name}」不一致"))
            } else {
                Err(format!(
                    "手机号「{phone}」已被档案「{existing}」占用，与表内姓名「{name}」不一致；请补齐身份证号，或先在档案里核对"
                ))
            };
        }
        // 同一个农户，但手机号可能被别的档案占着：只补证号，不碰被占用的手机号
        let phone_note = if by_id_card && by_phone.is_some() && by_phone.as_ref().map(|b| b.0) != Some(id) {
            Some(format!("手机号「{phone}」已被档案「{}」占用，未写入农户档案", by_phone.as_ref().unwrap().1))
        } else {
            None
        };
        return Ok((id, phone_note));
    }
    let idc = id_card.trim().to_uppercase();
    // 同一人这次只填手机号、下次只填身份证号（模板允许二选一）：按姓名归并，并补齐缺的那一项。
    // 只在「同名档案恰好一份、且要补的那列本来为空」时才补，绝不覆盖已有 PII，也不猜重名。
    let same_name: Vec<(i64, Option<String>, Option<String>)> = conn
        .prepare("SELECT id, id_card_no_fp, phone_enc FROM party WHERE name = ?1 AND deleted_at IS NULL")
        .map_err(|e| format!("查询同名档案失败：{e}"))?
        .query_map(params![name], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|e| format!("查询同名档案失败：{e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("查询同名档案失败：{e}"))?;
    if !same_name.is_empty() {
        if same_name.len() > 1 {
            return Err(format!("档案里有多位「{name}」，请补齐身份证号或手机号以便区分"));
        }
        let (id, cur_fp, cur_phone) = &same_name[0];
        let fp_conflict = fp.is_some() && cur_fp.is_some() && cur_fp.as_deref() != fp.as_deref();
        let phone_conflict = ph.is_some() && cur_phone.is_some() && cur_phone.as_deref() != ph.as_deref();
        if fp_conflict || phone_conflict {
            return Err(format!("档案「{name}」已有身份证号或手机号，与表内信息不一致，请先核对档案"));
        }
        // 手机号被别的档案占用时不写，避免撞唯一索引
        let phone_other = by_phone.as_ref().filter(|(pid, _)| pid != id);
        let ph_write = if phone_other.is_some() { None } else { ph.clone() };
        let phone_note = phone_other.map(|(_, other)| {
            format!("手机号「{phone}」已被档案「{other}」占用，未写入农户档案")
        });
        if fp.is_some() || ph_write.is_some() {
            conn.execute(
                "UPDATE party SET id_card_no_enc = COALESCE(id_card_no_enc, ?1),
                        id_card_no_fp = COALESCE(id_card_no_fp, ?2),
                        phone_enc = COALESCE(phone_enc, ?3), updated_at = ?4, updated_by = ?5
                 WHERE id = ?6",
                params![
                    if idc.is_empty() { None } else { Some(idc.as_str()) },
                    fp,
                    ph_write,
                    now,
                    actor.id,
                    id,
                ],
            )
            .map_err(|e| format!("补齐档案身份信息失败：{e}"))?;
        }
        return Ok((*id, phone_note));
    }
    // 自动建档：与 orders::save_party 完全一致的最小列集；手机号被占用则留空（不撞唯一索引）
    let phone_other = by_phone.as_ref();
    let phone_note = phone_other.map(|(_, other)| {
        format!("手机号「{phone}」已被档案「{other}」占用，未写入农户档案")
    });
    let ph_write = if phone_other.is_some() { None } else { ph };
    conn.execute(
        "INSERT INTO party (name, party_type, id_card_no_enc, id_card_no_fp, id_card_verified,
                phone_enc, status, created_at, created_by)
         VALUES (?1, 'farmer', ?2, ?3, 0, ?4, 'active', ?5, ?6)",
        params![
            name,
            if idc.is_empty() { None } else { Some(idc.as_str()) },
            fp,
            ph_write,
            now,
            actor.id,
        ],
    )
    .map_err(|e| format!("自动建档失败：{e}"))?;
    let id = conn.last_insert_rowid();
    conn.execute(
        "UPDATE party SET code = 'P' || printf('%04d', ?1) WHERE id = ?1 AND code IS NULL",
        params![id],
    )
    .map_err(|e| format!("生成户号失败：{e}"))?;
    orders::audit(
        conn,
        actor,
        "party.create",
        "party",
        &format!("P{id:04}"),
        Some("磅单 Excel 导入自动建档"),
        None,
    );
    Ok((id, phone_note))
}

/// 校验通过的一行：只在内存里，尚未写库。
struct PreparedRow {
    excel_row: usize,
    business_date: String,
    name: String,
    id_card: String,
    phone: String,
    vehicle_no: String,
    remark: String,
    variety_id: i64,
    gross_01kg: i64,
    tare_01kg: i64,
    net_01kg: i64,
    price_kg: f64,
    price_fen_per_ton: i64,
    goods_fen: i64,
}

/// 表内查重键：业务日期、售粮人、品种、毛重、皮重完全一致即视为同一车。
/// 不含单价（改价后重导仍是同一车）、不含车牌/备注（同车换写法也不能重导）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DupKey {
    business_date: String,
    name: String,
    variety_id: i64,
    gross_01kg: i64,
    tare_01kg: i64,
}

impl PreparedRow {
    fn dup_key(&self) -> DupKey {
        DupKey {
            business_date: self.business_date.clone(),
            name: self.name.clone(),
            variety_id: self.variety_id,
            gross_01kg: self.gross_01kg,
            tare_01kg: self.tare_01kg,
        }
    }
}

fn header_index(table: &[Vec<String>]) -> Result<HashMap<&str, usize>, String> {
    let header = table.first().ok_or_else(|| "Excel 里没有表头，请使用「磅禾-磅单导入模板.xlsx」".to_string())?;
    let mut idx = HashMap::new();
    for (i, h) in header.iter().enumerate() {
        idx.insert(h.trim(), i);
    }
    let missing: Vec<&str> = HEADERS.iter().copied().filter(|h| !idx.contains_key(*h)).collect();
    if !missing.is_empty() {
        return Err(format!("表头与导入模板不符，缺少列：{}", missing.join("、")));
    }
    Ok(idx)
}

/// 逐行校验表：返回每一数据行（跳过全空行）的原始 10 列文本与校验结果。
/// 只读；预览与正式导入共用同一份 review_rows，口径不会分叉。
/// 表内重复在这里一并拦下：先出现的行算有效，后面的行提示与第 N 行重复。
fn review_rows<'a>(
    conn: &Connection,
    idx: &HashMap<&str, usize>,
    table: &'a [Vec<String>],
) -> Vec<(usize, Vec<String>, Result<PreparedRow, String>)> {
    let mut out = Vec::new();
    let mut seen: HashMap<DupKey, usize> = HashMap::new();
    for (i, row) in table.iter().enumerate().skip(1) {
        if row.iter().all(|v| v.trim().is_empty()) {
            continue;
        }
        let excel_row = i + 1;
        let cells: Vec<String> = HEADERS.iter().map(|h| cell(row, idx, h).to_string()).collect();
        let res = validate_row(conn, idx, row, excel_row).and_then(|p| {
            let key = p.dup_key();
            match seen.get(&key) {
                Some(first) => Err(format!(
                    "与第 {first} 行内容完全相同（业务日期、售粮人、品种、毛重、皮重均一致），请删除重复行后重新导入"
                )),
                None => {
                    seen.insert(key, excel_row);
                    Ok(p)
                }
            }
        });
        out.push((excel_row, cells, res));
    }
    out
}

pub fn preview_rows(
    conn: &Connection,
    actor: &AuthProfile,
    table: &[Vec<String>],
) -> Result<OrderImportPreview, String> {
    let idx = header_index(table)?;
    let reviewed = review_rows(conn, &idx, table);
    if reviewed.is_empty() {
        return Err("模板里没有可导入的数据行（第 2 行示例请按模板填写，勿只留空表）".into());
    }
    let mut valid = 0usize;
    let mut invalid = 0usize;
    let mut rows = Vec::with_capacity(reviewed.len());
    let mut prepared: Vec<(usize, PreparedRow)> = Vec::new();
    for (excel_row, cells, res) in reviewed {
        match res {
            Ok(p) => {
                valid += 1;
                prepared.push((rows.len(), p));
                rows.push(OrderImportPreviewRow { row: excel_row, cells, ok: true, message: "校验通过".into() });
            }
            Err(msg) => {
                invalid += 1;
                rows.push(OrderImportPreviewRow { row: excel_row, cells, ok: false, message: msg });
            }
        }
    }
    // 字段层面全部合法时，在保存点里演练一遍写阶段（建档/合并/取号），把跨行与档案冲突
    // 也提前到预览里暴露；不论结果如何都整体回滚，不留任何痕迹。
    if invalid == 0
        && conn.execute_batch("SAVEPOINT banghe_order_import_preview").is_ok()
    {
        let now = crate::db::migrate::now_iso();
        let mut first_err: Option<(usize, String)> = None;
        for (ridx, p) in &prepared {
            if let Err(msg) = write_prepared(conn, actor, p, &now) {
                first_err = Some((*ridx, msg));
                break;
            }
        }
        let _ = conn.execute_batch("ROLLBACK TO banghe_order_import_preview; RELEASE banghe_order_import_preview");
        if let Some((ridx, msg)) = first_err {
            rows[ridx].ok = false;
            rows[ridx].message = msg;
            invalid += 1;
            valid -= 1;
        }
    }
    Ok(OrderImportPreview {
        total: rows.len(),
        valid,
        invalid,
        headers: HEADERS.iter().map(|h| h.to_string()).collect(),
        rows,
    })
}

pub fn import_rows(conn: &Connection, actor: &AuthProfile, table: &[Vec<String>]) -> Result<OrderImportReport, String> {
    let idx = header_index(table)?;

    // 第一阶段：全量校验（只读，不改库）。与预览共用 review_rows（含表内查重）。
    // 任何一行不合法或疑似重复都整批拒绝。
    let reviewed = review_rows(conn, &idx, table);
    if reviewed.is_empty() {
        return Err("模板里没有可导入的数据行（第 2 行示例请按模板填写，勿只留空表）".into());
    }
    let total = reviewed.len();
    let mut prepared: Vec<PreparedRow> = Vec::with_capacity(total);
    let mut errors: Vec<String> = Vec::new();
    for (excel_row, _cells, res) in reviewed {
        match res {
            Ok(p) => prepared.push(p),
            Err(msg) => errors.push(format!("第 {excel_row} 行：{msg}")),
        }
    }
    if !errors.is_empty() {
        return Err(format!(
            "导入已取消：共 {total} 行数据，其中 {} 行校验不通过，整个文件未写入任何数据。\n{}",
            errors.len(),
            errors.join("\n")
        ));
    }

    // 第二阶段：全量写入。用保存点包住，任何一行失败（如身份与档案冲突）都整体回滚。
    let now = crate::db::migrate::now_iso();
    conn.execute_batch("SAVEPOINT banghe_order_import")
        .map_err(|e| format!("开启导入事务失败：{e}"))?;
    let mut report = OrderImportReport { total, imported: 0, failed: 0, rows: Vec::new() };
    for p in &prepared {
        match write_prepared(conn, actor, p, &now) {
            Ok((order_no, phone_note)) => {
                report.imported += 1;
                report.rows.push(OrderImportRow {
                    row: p.excel_row,
                    order_no: Some(order_no),
                    party_name: p.name.clone(),
                    ok: true,
                    message: match phone_note {
                        Some(note) => format!("导入成功（{note}）"),
                        None => "导入成功".into(),
                    },
                });
            }
            Err(msg) => {
                let _ = conn.execute_batch("ROLLBACK TO banghe_order_import; RELEASE banghe_order_import");
                return Err(format!(
                    "导入已取消：第 {} 行写入失败（{msg}），本次导入未保存任何数据。",
                    p.excel_row
                ));
            }
        }
    }
    conn.execute_batch("RELEASE banghe_order_import")
        .map_err(|e| format!("提交导入事务失败：{e}"))?;
    Ok(report)
}

/// 单行校验：只读查询，不改库；所有字段问题都在这里一次查清。
fn validate_row(
    conn: &Connection,
    idx: &HashMap<&str, usize>,
    row: &[String],
    excel_row: usize,
) -> Result<PreparedRow, String> {
    let name = cell(row, idx, "售粮人姓名").to_string();
    if name.is_empty() {
        return Err("售粮人姓名不能为空".into());
    }
    let business_date = parse_date(cell(row, idx, "业务日期"))?;
    let id_card = cell(row, idx, "身份证号").to_uppercase();
    let phone = cell(row, idx, "手机号").to_string();
    if id_card.is_empty() && phone.is_empty() {
        return Err("身份证号与手机号至少填一项".into());
    }
    if !id_card.is_empty() && !valid_id_card(&id_card) {
        return Err(format!("身份证号「{id_card}」不合法（须为 18 位且校验位正确）"));
    }
    if !phone.is_empty() && !valid_phone(&phone) {
        return Err(format!("手机号「{phone}」不是 11 位格式"));
    }
    let variety_name = cell(row, idx, "品种");
    if variety_name.is_empty() {
        return Err("品种不能为空".into());
    }
    let variety_id: i64 = conn
        .query_row(
            "SELECT id FROM grain_variety WHERE name = ?1 AND deleted_at IS NULL AND is_active = 1",
            params![variety_name],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("查询品种失败：{e}"))?
        .ok_or_else(|| format!("品种「{variety_name}」不在启用中的品种档案里"))?;

    let gross_kg = parse_decimal(cell(row, idx, "毛重(kg)"), "毛重(kg)")?;
    let tare_kg = parse_decimal(cell(row, idx, "皮重(kg)"), "皮重(kg)")?;
    let price_kg = parse_decimal(cell(row, idx, "单价(元/公斤)"), "单价(元/公斤)")?;
    if gross_kg <= 0.0 || gross_kg > 1_000_000.0 {
        return Err(format!("毛重「{gross_kg}」超出合理范围（须大于 0）"));
    }
    if tare_kg < 0.0 || tare_kg > gross_kg {
        return Err(format!("皮重「{tare_kg}」不能为负或大于毛重"));
    }
    let gross_01kg = (gross_kg * 10.0).round() as i64;
    let tare_01kg = (tare_kg * 10.0).round() as i64;
    let net_01kg = gross_01kg - tare_01kg;
    if net_01kg <= 0 {
        return Err("净重（毛重 − 皮重）必须大于 0".into());
    }
    if price_kg <= 0.0 {
        return Err(format!("单价「{price_kg}」必须大于 0"));
    }
    let price_fen_per_ton = (price_kg * 100_000.0).round() as i64;
    if price_fen_per_ton <= 0 {
        return Err("单价换算后为 0，请检查是否按「元/公斤」填写".into());
    }
    let goods_fen = orders::amount_fen(net_01kg, price_fen_per_ton);
    let vehicle_no = cell(row, idx, "车牌号").to_string();
    let remark = cell(row, idx, "备注").to_string();
    let p = PreparedRow {
        excel_row,
        business_date,
        name,
        id_card,
        phone,
        vehicle_no,
        remark,
        variety_id,
        gross_01kg,
        tare_01kg,
        net_01kg,
        price_kg,
        price_fen_per_ton,
        goods_fen,
    };
    // 库内查重：防止同一份（或改过文件名/单价的）表反复导入，也拦住把已手录的磅单再次导入。
    if let Some(order_no) = find_existing_duplicate(conn, &p)? {
        return Err(format!(
            "与已有磅单「{order_no}」内容相同（业务日期、售粮人、品种、毛重、皮重均一致），疑似重复导入"
        ));
    }
    Ok(p)
}

/// 库中已存在同业务日期、同农户、同品种、同毛重、同皮重的有效磅单时返回其单号。
/// 农户按身份匹配：填了身份证号看证号指纹（兼认同名档案，兼容先手机号建档后补证号），
/// 没填证号看手机号；已作废/红冲/驳回的单不拦，删掉原单（物理删除）后自然允许重导。
fn find_existing_duplicate(conn: &Connection, p: &PreparedRow) -> Result<Option<String>, String> {
    let fp = orders::id_card_fp(&p.id_card);
    let phone = (!p.phone.is_empty()).then(|| p.phone.clone());
    let ph = orders::phone_key(phone.as_ref());
    conn.query_row(
        "SELECT o.order_no
           FROM weigh_order o
           JOIN party p ON p.id = o.party_id
          WHERE o.business_date = ?1
            AND o.variety_id = ?2
            AND o.gross_weight_01kg = ?3
            AND o.tare_weight_01kg = ?4
            AND o.status NOT IN ('voided', 'reversed', 'rejected')
            AND (
                (?5 IS NOT NULL AND (p.id_card_no_fp = ?5 OR p.name = ?7))
                OR (?5 IS NULL AND ?6 IS NOT NULL AND p.phone_enc = ?6)
            )
          ORDER BY o.id
          LIMIT 1",
        params![p.business_date, p.variety_id, p.gross_01kg, p.tare_01kg, fp, ph, p.name],
        |r| r.get(0),
    )
    .optional()
    .map_err(|e| format!("检查重复磅单失败：{e}"))
}

fn write_prepared(
    conn: &Connection,
    actor: &AuthProfile,
    p: &PreparedRow,
    now: &str,
) -> Result<(String, Option<String>), String> {
    let (party_id, phone_note) = resolve_party(conn, actor, &p.name, &p.id_card, &p.phone, now)?;
    let order_no = orders::next_no(conn, "BD")?;
    conn.execute(
        "INSERT INTO weigh_order (
            order_no, station_id, business_date, status, party_id, variety_id,
            vehicle_no, driver_name, remark, weight_source,
            gross_weight_01kg, tare_weight_01kg, net_weight_01kg,
            deduct_total_01kg, settlement_weight_01kg,
            price_fen_per_ton, goods_amount_fen, payable_amount_fen,
            payment_status, registered_by, registered_at, created_at, created_by,
            gross_at, tare_at, weigher_id)
         VALUES (?1, (SELECT id FROM station WHERE is_active = 1 ORDER BY id LIMIT 1), ?2, 'to_settle', ?3, ?4,
            ?5, ?6, ?7, 'manual',
            ?8, ?9, ?10, 0, ?10,
            ?11, ?12, ?12,
            'unpaid', ?13, ?14, ?14, ?13,
            ?14, ?14, ?13)",
        params![
            order_no,
            p.business_date,
            party_id,
            p.variety_id,
            if p.vehicle_no.is_empty() { None } else { Some(p.vehicle_no.to_uppercase()) },
            p.name,
            if p.remark.is_empty() { None } else { Some(p.remark.as_str()) },
            p.gross_01kg,
            p.tare_01kg,
            p.net_01kg,
            p.price_fen_per_ton,
            p.goods_fen,
            actor.id,
            now,
        ],
    )
    .map_err(|e| format!("写入磅单失败：{e}"))?;
    let order_id = conn.last_insert_rowid();
    // 补称重轨迹：详情里的「称重轨迹」才不会空着
    for (seq, (kind, weight_01kg)) in [("gross", p.gross_01kg), ("tare", p.tare_01kg)].into_iter().enumerate() {
        conn.execute(
            "INSERT INTO weigh_record (doc_kind, order_id, seq, weigh_type, weight_01kg, aligned_weight_01kg,
                    is_adopted, source, stable, captured_at, operator_id)
             VALUES ('weigh_order', ?1, ?2, ?3, ?4, ?4, 1, 'manual', 1, ?5, ?6)",
            params![order_id, (seq + 1) as i64, kind, weight_01kg, now, actor.id],
        )
        .map_err(|e| format!("写入称重轨迹失败：{e}"))?;
    }
    let audit_reason = match &phone_note {
        Some(note) => format!(
            "Excel 导入 · {} · 净重 {} kg · 单价 {} 元/公斤（{note}）",
            p.name,
            p.net_01kg as f64 / 10.0,
            p.price_kg
        ),
        None => format!(
            "Excel 导入 · {} · 净重 {} kg · 单价 {} 元/公斤",
            p.name,
            p.net_01kg as f64 / 10.0,
            p.price_kg
        ),
    };
    orders::audit(conn, actor, "order.create", "weigh_order", &order_no, Some(&audit_reason), None);
    Ok((order_no, phone_note))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_real_minimal_template() {
        let path = Path::new("../docs/templates/磅禾-磅单导入模板.xlsx");
        let table = read_xlsx_first_sheet(path).expect("最小模板必须能解析");
        assert_eq!(table.len(), 2, "表头 + 示例行");
        for (i, h) in HEADERS.iter().enumerate() {
            assert_eq!(table[0][i], *h, "第 {} 列表头不符", i + 1);
        }
        let row = &table[1];
        assert_eq!(cell(row, &HEADERS.iter().enumerate().map(|(i, h)| (*h, i)).collect(), "业务日期"), "2026-12-23");
        assert_eq!(cell(row, &HEADERS.iter().enumerate().map(|(i, h)| (*h, i)).collect(), "身份证号"), "341222199001011238");
        assert_eq!(cell(row, &HEADERS.iter().enumerate().map(|(i, h)| (*h, i)).collect(), "手机号"), "13805581234");
        assert_eq!(cell(row, &HEADERS.iter().enumerate().map(|(i, h)| (*h, i)).collect(), "毛重(kg)"), "6123.4");
        assert_eq!(cell(row, &HEADERS.iter().enumerate().map(|(i, h)| (*h, i)).collect(), "皮重(kg)"), "1580.2");
    }

    #[test]
    fn date_and_decimal() {
        assert_eq!(parse_date("2026-12-23").unwrap(), "2026-12-23");
        assert_eq!(parse_date("2026/1/5").unwrap(), "2026-01-05");
        assert_eq!(parse_date("46379").unwrap(), "2026-12-23");
        assert!(parse_date("不是日期").is_err());
        assert_eq!(parse_decimal(" 1,580.2 ", "皮重").unwrap(), 1580.2);
        assert!(parse_decimal("", "毛重").is_err());
    }

    #[test]
    fn identity_format() {
        assert!(valid_id_card("341222199001011238"));
        assert!(valid_id_card("11010519491231002X"));
        assert!(valid_id_card("11010519491231002x"), "小写 x 与后端 to_uppercase 一致也应通过");
        assert!(!valid_id_card("341222199001011234"), "校验位错误须拒绝");
        assert!(!valid_id_card("34122219900101123X"), "校验位错误须拒绝");
        assert!(!valid_id_card("34122219900101123"), "17 位须拒绝");
        assert!(valid_phone("13805581234"));
        assert!(!valid_phone("1380558123"));
        assert!(!valid_phone("23805581234"));
    }

    #[test]
    fn embedded_template_matches_repo_file_and_saves() {
        let on_disk = std::fs::read("../docs/templates/磅禾-磅单导入模板.xlsx").unwrap();
        assert_eq!(TEMPLATE_BYTES, on_disk.as_slice(), "内嵌模板须与仓库模板一致");
        let dir = std::env::temp_dir().join(format!("banghe-tpl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let target = dir.join("给站长用的模板");
        let saved = save_template_to(target.to_string_lossy().as_ref()).expect("另存模板应成功");
        // 没写扩展名时自动补 .xlsx
        assert!(saved.ends_with(".xlsx"), "保存结果应补 .xlsx：{saved}");
        assert_eq!(std::fs::read(&saved).unwrap(), on_disk);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(save_template_to("relative/模板.xlsx").is_err(), "相对路径应拒绝");
    }
}
