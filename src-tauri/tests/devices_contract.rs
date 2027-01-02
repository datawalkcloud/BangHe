//! 设备台账的行为守卫（03 §9.20 `device_config`、02 §M9；页面 `src/pages/DevicesPage.tsx`）
//!
//! 守的是"接上 SQLite 才会犯、纸面 review 看不出来"的六件事：
//!  1. **自检不许假装成功**：`probe_plan` 只放行本机真有通道的五类——ESC/POS 小票机、
//!     队列打印机（A4 激光 / 241 针式，探的是那条 Windows 假脱机队列的状态位）、
//!     精伦读卡器、地磅（读数流 / 一次性试读）、内网摄像机（与过磅抓拍、工作台预览同一条
//!     HTTP 抓图通道），队列名还得与打印时用的口径逐字一致（`rawQueue` → 台账名 → 默认队列），
//!     台账里标成 Mock 或已停用的磅/摄像机/打印机绝不许去开口，本机 USB 摄像头
//!     更是留给 WebView2 探测（服务端压根没有那条通道）；
//!     VID/PID 还得从 `"0x0483"` 这种手写十六进制里解析出来——解析错了就是拿另一台机器的应答糊弄。
//!  2. **默认设备互斥**：`uk_dev_default` 是部分唯一索引，登记第二台默认机时
//!     不在同事务里降级就撞 UNIQUE；降级只能同 `kind`，跨类不能误伤。
//!  3. **编码重复要留痕**：拒绝文案是 mock 那一句，且审计必须活着进库（`CreateOutcome`
//!     随事务提交），否则台账页只会看到"失败了"而查不到是谁撞的。
//!  4. **探测回写的四字段口径**：online 清错、offline/error 计次、`unknown` 不计次，
//!     且**一律不碰 config_json**。
//!  5. **门禁**：`mode:"device"` 未通过时拒绝保存并原样带上原因；`mode:"none"`
//!     允许保存但状态停在未检测、原因进 last_error、审计后缀"（未经真机验证）"。
//!  6. **开关**：停用 ⇒ 灯落 offline、启用 ⇒ 未检测；切 Mock **不动**灯；两者都留审计。
//!
//! 全部走内存库 + 真实迁移脚本（`MIGRATIONS` 含 0002 的种子），表结构一旦漂移这里先红。

use rusqlite::{params, Connection};

use banghe_lib::auth::AuthProfile;
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::devices::{
    create_device, delete_device, list_devices, probe_plan, report_device_probe, scale_verdict_from_probe,
    scale_verdict_from_stream, set_current_scale, set_device_enabled, set_device_mock, update_device,
    update_device_config, CreateDeviceInput, DeviceConfig, ProbePlan, ProbeResult, PrintVerify, UpdateDeviceConfigInput,
    UpdateDeviceInput,
};

fn db() -> Connection {
    in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本")
}

/// 审计的 `actor_id` 挂着 `user_account` 外键，所以必须真插一个人，不能凭空给 id。
fn master(conn: &Connection) -> AuthProfile {
    let id: i64 = conn
        .query_row("SELECT id FROM user_account WHERE role = 'station_master' ORDER BY id LIMIT 1", [], |r| r.get(0))
        .unwrap_or_else(|_| {
            conn.execute(
                "INSERT INTO user_account (username, display_name, password_hash, role, is_active, created_at)
                 VALUES ('dev_master', '测试站长', '!x', 'station_master', 1, '2026-01-01T00:00:00.000+08:00')",
                [],
            )
            .unwrap();
            conn.last_insert_rowid()
        });
    AuthProfile { id, username: "dev_master".into(), display_name: "测试站长".into(), role: "station_master".into(), must_change_pwd: false }
}

fn insert_device(conn: &Connection, code: &str, kind: &str, driver: &str, config_json: &str) -> i64 {
    conn.execute(
        "INSERT INTO device_config (code, name, kind, driver, config_json, is_enabled, is_mock, is_default, last_status, err_count, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 1, 0, 0, 'unknown', 0, '2026-01-01T00:00:00.000+08:00')",
        params![code, format!("台账{code}"), kind, driver, config_json],
    )
    .expect("插入台账行");
    conn.last_insert_rowid()
}

fn device(conn: &Connection, code: &str) -> DeviceConfig {
    list_devices(conn)
        .unwrap()
        .into_iter()
        .find(|d| d.code == code)
        .unwrap_or_else(|| panic!("台账里应有 {code}"))
}

fn raw(conn: &Connection, code: &str, col: &str) -> String {
    conn.query_row(&format!("SELECT COALESCE({col}, '<NULL>') FROM device_config WHERE code = ?1"), params![code], |r| r.get(0))
        .unwrap()
}

fn audit_reason(conn: &Connection, action: &str, entity_no: &str) -> String {
    conn.query_row(
        "SELECT COALESCE(reason, '') FROM audit_log WHERE action = ?1 AND entity_no = ?2 ORDER BY id DESC LIMIT 1",
        params![action, entity_no],
        |r| r.get(0),
    )
    .unwrap_or_else(|_| panic!("应有一条 {action} / {entity_no} 审计"))
}

fn audit_count(conn: &Connection, action: &str, entity_no: &str) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM audit_log WHERE action = ?1 AND entity_no = ?2", params![action, entity_no], |r| r.get(0))
        .unwrap()
}

fn device_count(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM device_config", [], |r| r.get(0)).unwrap()
}

fn create_input(code: &str, kind: &str, driver: &str, is_default: bool) -> CreateDeviceInput {
    let mut config = std::collections::HashMap::new();
    config.insert("paper".to_string(), serde_json::json!("thermal80"));
    CreateDeviceInput {
        code: code.into(),
        name: format!("  现场{code}  "),
        kind: kind.into(),
        driver: driver.into(),
        config,
        is_default,
        is_mock: false,
        operator_id: Some(999), // 一律忽略，以会话为准
    }
}

fn verify(mode: &str, ok: bool, message: &str) -> PrintVerify {
    PrintVerify { mode: mode.into(), ok, at: "2026-09-12 08:00:00".into(), message: message.into() }
}

fn update_input(code: &str, verify: PrintVerify) -> UpdateDeviceConfigInput {
    let mut config = std::collections::HashMap::new();
    config.insert("vid".to_string(), serde_json::json!("0x0483"));
    UpdateDeviceConfigInput { code: code.into(), config, operator_id: Some(999), verify }
}

// ------------------------------------------------------------- 自检：只探真通道

#[test]
fn probe_plan_routes_only_drivers_with_a_real_channel() {
    let conn = db();
    insert_device(&conn, "prn_ticket", "printer", "escpos_usbprint", r#"{"vid":"0x0483","pid":"0x5720","paper":"thermal80"}"#);
    insert_device(&conn, "prn_main", "printer", "preview", r#"{"paper":"A4","rawQueue":"HP LaserJet 1020"}"#);
    insert_device(&conn, "prn_dot", "printer", "raw_escp", r#"{"paper":"dot241","rawQueue":"EPSON LQ-630K"}"#);
    insert_device(&conn, "idcard1", "idcard", "routon_sdtapi", r#"{"dll":"resources/sdtapi/Sdtapi.dll"}"#);
    insert_device(&conn, "scale1", "scale", "yaohua_xk3190", r#"{"port":"COM3","baud":9600}"#);

    assert_eq!(probe_plan(&conn, "prn_ticket").unwrap(), ProbePlan::Printer { vid: Some(0x0483), pid: Some(0x5720) });
    assert_eq!(probe_plan(&conn, "idcard1").unwrap(), ProbePlan::IdCard);
    // 队列机（A4 激光 / 241 针式）的本机通道是那条 Windows 假脱机队列，探它不再等于"拿别的机器的应答糊弄"；
    // 纸型尺寸一起带上（0.1mm），联机测试才能做选纸预检
    assert_eq!(probe_plan(&conn, "prn_main").unwrap(), ProbePlan::PrinterQueue { queue: Some("HP LaserJet 1020".into()), paper_tenth: Some((2100, 2970)) });
    assert_eq!(probe_plan(&conn, "prn_dot").unwrap(), ProbePlan::PrinterQueue { queue: Some("EPSON LQ-630K".into()), paper_tenth: Some((2410, 1397)) });
    assert_eq!(probe_plan(&conn, "nope").unwrap(), ProbePlan::Missing);

    // 既不是直连也不是队列的驱动名（历史脏数据 / 将来新增但后端还没接）仍不许凭空派发
    insert_device(&conn, "prn_odd", "printer", "smb_cifs", r#"{"paper":"A4"}"#);
    let plan = probe_plan(&conn, "prn_odd").unwrap();
    let ProbePlan::NotWired { message } = plan else { panic!("不认识的打印机驱动不该被派发到任何真通道：{plan:?}") };
    assert!(message.starts_with("该驱动（") && message.contains("暂未接入本机探测通道"), "{message}");
}

/// 队列名的口径必须与**打印时**用的那一条（`src/components/print/receipt/silent.ts` 的
/// `resolveDirectTarget`）逐字一致，否则测的是 A 队列、打的是 B 队列，绿灯就成了假证据：
/// `rawQueue`（扫队列机回填的真名）优先 → 台账名 → 都没有才由探测退到本机默认队列。
#[test]
fn probe_plan_names_the_queue_the_way_printing_does() {
    let conn = db();
    insert_device(&conn, "prn_note", "printer", "preview", r#"{"paper":"A4"}"#);
    insert_device(&conn, "prn_blank", "printer", "preview", r#"{"rawQueue":"   ","paper":"A4"}"#);
    insert_device(&conn, "prn_both", "printer", "preview", r#"{"rawQueue":"Real Queue","paper":"A4"}"#);

    assert_eq!(probe_plan(&conn, "prn_note").unwrap(), ProbePlan::PrinterQueue { queue: Some("台账prn_note".into()), paper_tenth: Some((2100, 2970)) });
    assert_eq!(probe_plan(&conn, "prn_blank").unwrap(), ProbePlan::PrinterQueue { queue: Some("台账prn_blank".into()), paper_tenth: Some((2100, 2970)) });
    assert_eq!(probe_plan(&conn, "prn_both").unwrap(), ProbePlan::PrinterQueue { queue: Some("Real Queue".into()), paper_tenth: Some((2100, 2970)) });

    // 名字与 rawQueue 都空白 = 台账没这台机的队列线索，交给探测按默认队列处理（不能凭空编一个名字）
    conn.execute("UPDATE device_config SET name = '  ' WHERE code = 'prn_blank'", []).unwrap();
    conn.execute("UPDATE device_config SET config_json = '{}' WHERE code = 'prn_blank'", []).unwrap();
    assert_eq!(probe_plan(&conn, "prn_blank").unwrap(), ProbePlan::PrinterQueue { queue: None, paper_tenth: None });
}

/// 预检用的纸型尺寸与前端 `effectivePaperSpec` 同一口径：A4/A5 查表、dot241 随站点等分参数、
/// `custom:WxH` 从 id 自解释地读出来（登记表丢了也能测）；热敏卷纸与不认识的脏值 → None，
/// 没有定长可核对就不做选纸预检，而不是拿一个猜的尺寸把绿标染红。
#[test]
fn probe_plan_reads_the_ledger_paper_the_way_printing_computes_it() {
    let conn = db();
    insert_device(&conn, "prn_a5", "printer", "preview", r#"{"paper":"A5","rawQueue":"Canon LBP"}"#);
    insert_device(&conn, "prn_dot", "printer", "raw_escp", r#"{"paper":"dot241","rawQueue":"EPSON LQ-630K"}"#);
    insert_device(&conn, "prn_c210", "printer", "raw_escp", r#"{"paper":"custom:210x140","rawQueue":"EPSON LQ-730K"}"#);
    insert_device(&conn, "prn_cfrac", "printer", "preview", r#"{"paper":"custom:100.5x150","rawQueue":"Brother"}"#);
    insert_device(&conn, "prn_junk", "printer", "preview", r#"{"paper":"thermal80","rawQueue":"HP"}"#);
    insert_device(&conn, "prn_nopaper", "printer", "preview", r#"{"rawQueue":"HP"}"#);

    assert_eq!(probe_plan(&conn, "prn_a5").unwrap(), ProbePlan::PrinterQueue { queue: Some("Canon LBP".into()), paper_tenth: Some((1480, 2100)) });
    assert_eq!(probe_plan(&conn, "prn_dot").unwrap(), ProbePlan::PrinterQueue { queue: Some("EPSON LQ-630K".into()), paper_tenth: Some((2410, 1397)) });
    assert_eq!(probe_plan(&conn, "prn_c210").unwrap(), ProbePlan::PrinterQueue { queue: Some("EPSON LQ-730K".into()), paper_tenth: Some((2100, 1400)) });
    assert_eq!(probe_plan(&conn, "prn_cfrac").unwrap(), ProbePlan::PrinterQueue { queue: Some("Brother".into()), paper_tenth: Some((1005, 1500)) });
    assert_eq!(probe_plan(&conn, "prn_junk").unwrap(), ProbePlan::PrinterQueue { queue: Some("HP".into()), paper_tenth: None });
    assert_eq!(probe_plan(&conn, "prn_nopaper").unwrap(), ProbePlan::PrinterQueue { queue: Some("HP".into()), paper_tenth: None });

    // 241 装三等分还是整张是站点参数：改了设置，预检的纸高跟着变，台账一行都不用动
    conn.execute("UPDATE app_setting SET value_json = '\"third\"' WHERE key = 'print_dot241_division'", []).unwrap();
    assert_eq!(probe_plan(&conn, "prn_dot").unwrap(), ProbePlan::PrinterQueue { queue: Some("EPSON LQ-630K".into()), paper_tenth: Some((2410, 931)) });
    conn.execute("UPDATE app_setting SET value_json = '\"full\"' WHERE key = 'print_dot241_division'", []).unwrap();
    assert_eq!(probe_plan(&conn, "prn_dot").unwrap(), ProbePlan::PrinterQueue { queue: Some("EPSON LQ-630K".into()), paper_tenth: Some((2410, 2794)) });
}

/// Mock 与已停用的队列机一律不开口枚举：Mock 行背后没有能收作业的队列，
/// 停用那台要先在设备中心启用——与地磅、摄像机同一条纪律（02 §M9）。
#[test]
fn probe_plan_refuses_to_probe_mock_or_disabled_queue_printers() {
    let conn = db();
    insert_device(&conn, "prn_mock", "printer", "preview", r#"{"rawQueue":"HP LaserJet 1020"}"#);
    conn.execute("UPDATE device_config SET is_mock = 1 WHERE code = 'prn_mock'", []).unwrap();
    insert_device(&conn, "prn_off", "printer", "raw_escp", r#"{"rawQueue":"EPSON LQ-630K"}"#);
    conn.execute("UPDATE device_config SET is_enabled = 0 WHERE code = 'prn_off'", []).unwrap();

    for (code, expect) in [("prn_mock", "Mock"), ("prn_off", "已停用")] {
        let plan = probe_plan(&conn, code).unwrap();
        let ProbePlan::NotWired { message } = plan else { panic!("{code} 不该被派发到打印队列：{plan:?}") };
        assert!(message.contains(expect), "{code} 的拒绝原因要说清「{expect}」：{message}");
    }
}

/// 地磅的本机通道就是那条串口：启用的真机磅必须派发到 `Scale`（否则设备中心永远"未检测"，
/// 现场明明在收数却看不到绿灯）。
#[test]
fn probe_plan_routes_a_real_scale_to_the_serial_stream() {
    let conn = db();
    // 驱动名不认识也要照探：磅探的是端口，不是某个型号的私有握手
    insert_device(&conn, "scale_any", "scale", "tolodo_dl901", r#"{"port":"COM4","baud":1200}"#);
    insert_device(&conn, "scale1", "scale", "yaohua_xk3190", r#"{"port":"COM3","baud":9600}"#);
    assert_eq!(probe_plan(&conn, "scale1").unwrap(), ProbePlan::Scale);
    assert_eq!(probe_plan(&conn, "scale_any").unwrap(), ProbePlan::Scale);
}

/// 但 Mock 与停用这两台**绝不能去开口**：`resolve_template` 就是这么挡读线程的，自检绕过去
/// 占一次 COM 口，等于让演示磅把真磅的端口吃掉。
#[test]
fn probe_plan_refuses_to_open_a_port_for_mock_or_disabled_scale() {
    let conn = db();
    insert_device(&conn, "scale_mock", "scale", "mock", r#"{"port":"COM3"}"#);
    conn.execute("UPDATE device_config SET is_mock = 1 WHERE code = 'scale_mock'", []).unwrap();
    insert_device(&conn, "scale_off", "scale", "yaohua_xk3190", r#"{"port":"COM5"}"#);
    conn.execute("UPDATE device_config SET is_enabled = 0 WHERE code = 'scale_off'", []).unwrap();

    for (code, expect) in [("scale_mock", "Mock"), ("scale_off", "已停用")] {
        let plan = probe_plan(&conn, code).unwrap();
        let ProbePlan::NotWired { message } = plan else { panic!("{code} 不该被派发到串口：{plan:?}") };
        assert!(message.contains(expect), "{code} 的拒绝原因要说清「{expect}」：{message}");
    }
}

/// 摄像机的本机通道是**两条**：过磅抓图的 HTTP 与工作台画面的 RTSP。配全了地址的必须派发到
/// `Camera`，且 `snapshot` 要原样带上 host/port/path/口令与认证方式——自检抓不到图却报绿标，
/// 比"未接入探测通道"更坏（02 §M9：配置必须验过才存）。
#[test]
fn probe_plan_routes_a_network_camera_to_both_channels() {
    use banghe_lib::camera::AuthKind;

    let conn = db();
    insert_device(
        &conn,
        "cam_hik",
        "camera",
        "hikvision_isapi",
        r#"{"host":"192.168.10.199","port":80,"path":"/ISAPI/Streaming/channels/101/picture","user":"admin","auth":"digest"}"#,
    );
    conn.execute("UPDATE device_config SET secret_json = ?1 WHERE code = 'cam_hik'", params![r#"{"password":"p@ss-word"}"#]).unwrap();

    let plan = probe_plan(&conn, "cam_hik").unwrap();
    let ProbePlan::Camera { snapshot, snapshot_note, stream, stream_note, max_bytes } = plan else {
        panic!("配全了地址的网络摄像机该走两条通道，不该落到「未接入探测」：{plan:?}")
    };
    let target = snapshot.expect("配了抓图路径就该有抓图端点");
    assert_eq!(target.host, "192.168.10.199");
    assert_eq!(target.port, 80);
    assert_eq!(target.path, "/ISAPI/Streaming/channels/101/picture");
    assert_eq!(target.user.as_deref(), Some("admin"));
    assert_eq!(target.password.as_deref(), Some("p@ss-word"), "口令得从 secret_json 取回来，否则 Digest 永远算不对");
    assert_eq!(target.auth, AuthKind::Digest);
    assert_eq!(snapshot_note, None, "建得起来就不该有拒绝文案");
    assert!((64 * 1024..=32 * 1024 * 1024).contains(&max_bytes), "帧大小上限该在合理量级：{max_bytes}");

    // 海康的 RTSP 地址零配置从抓图路径的通道号推出来
    let rtsp = stream.expect("海康没填 rtspUrl 也要推出拉流地址，否则实时画面永远起不来");
    assert_eq!((rtsp.host.as_str(), rtsp.port, rtsp.path.as_str()), ("192.168.10.199", 554, "/Streaming/Channels/101"));
    assert_eq!(rtsp.password.as_deref(), Some("p@ss-word"));
    assert_eq!(stream_note, None);

    // Mock / 停用 / 本机 USB / 少填地址：一律不许去开 HTTP
    insert_device(&conn, "cam_mock", "camera", "mock", r#"{"host":"10.0.0.9","path":"/snap"}"#);
    conn.execute("UPDATE device_config SET is_mock = 1 WHERE code = 'cam_mock'", []).unwrap();
    insert_device(&conn, "cam_off", "camera", "hikvision_isapi", r#"{"host":"10.0.0.8","path":"/snap"}"#);
    conn.execute("UPDATE device_config SET is_enabled = 0 WHERE code = 'cam_off'", []).unwrap();
    insert_device(&conn, "cam_uvc", "camera", "local_uvc", r#"{"transport":"local","deviceId":"video0"}"#);
    insert_device(&conn, "cam_half", "camera", "hikvision_isapi", r#"{"path":"/ISAPI/Streaming/channels/101/picture"}"#);

    for (code, expect) in [("cam_mock", "Mock"), ("cam_off", "已停用"), ("cam_uvc", "本机"), ("cam_half", "地址")] {
        let plan = probe_plan(&conn, code).unwrap();
        let ProbePlan::NotWired { message } = plan else { panic!("{code} 不该被派发到抓图通道：{plan:?}") };
        assert!(message.contains(expect), "{code} 的拒绝原因要说清「{expect}」：{message}");
        assert!(!message.contains("p@ss-word"), "拒绝文案里不许带出口令：{message}");
    }
}

/// TP-LINK 那台现场机：ONVIF 通、RTSP 通，但设备根本没有 HTTP 抓图端点。
/// 旧写法在这里直接 `NotWired`（"未配置抓图路径"）并把整机判死，实时画面跟着一起关灯。
/// 现在必须照常派发，抓图那条只留一句说明。
#[test]
fn probe_plan_keeps_a_snapshot_less_camera_on_the_rtsp_channel() {
    let conn = db();
    insert_device(
        &conn,
        "cam_tplink",
        "camera",
        "onvif",
        r#"{"host":"192.168.1.60","port":80,"auth":"digest","user":"admin","rtspUrl":"/stream2","rtspPort":554}"#,
    );
    conn.execute("UPDATE device_config SET secret_json = ?1 WHERE code = 'cam_tplink'", params![r#"{"password":"p@ss-word"}"#]).unwrap();

    let plan = probe_plan(&conn, "cam_tplink").unwrap();
    let ProbePlan::Camera { snapshot, snapshot_note, stream, stream_note, .. } = plan else {
        panic!("只有 RTSP 的相机不能被判成「未接入探测通道」：{plan:?}")
    };
    assert!(snapshot.is_none());
    assert!(
        snapshot_note.as_deref().is_some_and(|s| s.contains("未配置抓图路径")),
        "抓图那条要给出台账原话，现场才知道这个框是空的：{snapshot_note:?}"
    );
    let rtsp = stream.expect("rtspUrl 填了就必须有拉流端点");
    assert_eq!((rtsp.host.as_str(), rtsp.port, rtsp.path.as_str()), ("192.168.1.60", 554, "/stream2"));
    assert_eq!(stream_note, None);
    assert!(!snapshot_note.unwrap().contains("p@ss-word"), "说明文案里不许带出口令");
}

/// 地磅的"绿灯判据"：读数流正在收数（`LiveStatus::connected`）才算在线，
/// 且回的那句话要带上端口、帧数与读数——现场据此判断"软件看到的是哪条链路"。
#[test]
fn scale_verdict_turns_green_only_while_the_stream_is_parsing_frames() {
    let mut s = banghe_lib::scale::LiveStatus {
        running: true,
        connected: true,
        code: "scale1".into(),
        port: "COM3".into(),
        frame_count: 128,
        last_frame_at: Some("2026-09-12 23:16:43".into()),
        last: Some(banghe_lib::scale::ScaleEvent { weight_01kg: 620, ..Default::default() }),
        ..Default::default()
    };
    let (ok, msg) = scale_verdict_from_stream(&s);
    assert!(ok, "正在收数就该报在线：{msg}");
    for want in ["COM3", "128", "62.0"] {
        assert!(msg.contains(want), "回话里要能看到 {want}：{msg}");
    }

    // 端口还开着但 5 秒没帧：不能继续挂绿标，且要把读数流那句原因原样递给人
    s.connected = false;
    s.error = Some("串口 COM3 已 5 秒没有收到读数帧：仪表未上电、波特率不符或 COM 口被别的程序占着".into());
    let (ok, msg) = scale_verdict_from_stream(&s);
    assert!(!ok, "收不到数就不是在线");
    assert!(msg.contains("5 秒没有收到读数帧"), "要照抄读数流的原因：{msg}");
}

/// 没在流时的一次性试读：读到帧才算通，一帧没读到要把"打不开端口"和"读不到数"分开说。
#[test]
fn scale_verdict_from_probe_separates_open_port_from_reading_frames() {
    let out = banghe_lib::scale::ProbeOutcome {
        good_frames: 3,
        weight_01kg: Some(640),
        first_good_ms: Some(240),
        bad_frames: 1,
        error: None,
    };
    let (ok, msg) = scale_verdict_from_probe("COM3", &out);
    assert!(ok, "试读到 3 帧就是通了");
    assert!(msg.contains("64.0") && msg.contains("240 ms") && msg.contains("1 帧校验不过"), "{msg}");

    let (ok, msg) = scale_verdict_from_probe("COM3", &banghe_lib::scale::ProbeOutcome::default());
    assert!(!ok, "一帧都没读到不能报绿");
    assert!(msg.contains("一帧可解析读数都没读到"), "要给出下一步可查的原因：{msg}");

    let busy = banghe_lib::scale::ProbeOutcome { error: Some("端口不存在或已被占用（确认 COM 号与波特率）".into()), ..Default::default() };
    let (ok, msg) = scale_verdict_from_probe("COM3", &busy);
    assert!(!ok && msg.contains("已被占用"), "端口打不开要说打不开，不能混成「读不到数」：{msg}");
}

#[test]
fn probe_plan_survives_broken_config_json() {
    let conn = db();
    // 坏 JSON 既不能让自检崩，也不能凭空造出 vid；照样派发到真通道，由驱动取枚举第一台
    insert_device(&conn, "prn_x", "printer", "raw_escpos", "not-json");
    assert_eq!(probe_plan(&conn, "prn_x").unwrap(), ProbePlan::Printer { vid: None, pid: None });
    assert_eq!(device(&conn, "prn_x").config.len(), 0, "解析不出来按空配置读，整张台账不能打不开");
}

// ------------------------------------------------------------------ 登记与主键

#[test]
fn create_device_demotes_previous_default_of_same_kind_only() {
    let conn = db();
    let a = master(&conn);
    insert_device(&conn, "scale1", "scale", "yaohua_xk3190", "{}");
    conn.execute("UPDATE device_config SET is_default = 1 WHERE code = 'scale1'", []).unwrap();

    create_device(&conn, &a, create_input("prn_ticket", "printer", "escpos_usbprint", true))
        .unwrap()
        .into_result()
        .expect("首次登记默认小票机应成功");
    // 同类第二台设默认：旧的必须降级，且不能顺手把地磅的默认位也摘掉
    create_device(&conn, &a, create_input("prn_ticket2", "printer", "raw_escpos", true))
        .unwrap()
        .into_result()
        .expect("同类换默认机应成功");

    assert_eq!(device(&conn, "prn_ticket").is_default, 0);
    assert_eq!(device(&conn, "prn_ticket2").is_default, 1);
    assert_eq!(device(&conn, "scale1").is_default, 1, "跨类不得误伤");
    let bad: i64 = conn
        .query_row("SELECT COUNT(*) FROM (SELECT kind FROM device_config WHERE is_default = 1 GROUP BY kind HAVING COUNT(*) > 1)", [], |r| r.get(0))
        .unwrap();
    assert_eq!(bad, 0, "每类至多一台默认机（uk_dev_default）");

    let d = device(&conn, "prn_ticket2");
    assert_eq!(d.name, "现场prn_ticket2", "名称入库前去掉两端空白");
    assert_eq!(d.last_status, "unknown", "登记 ≠ 联机验证");
    assert_eq!(d.is_enabled, 1);
    assert_eq!(raw(&conn, "prn_ticket2", "secret_json"), "<NULL>", "当前无口令类字段");
    assert_eq!(raw(&conn, "prn_ticket2", "config_json"), r#"{"paper":"thermal80"}"#);
    let reason = audit_reason(&conn, "device.create", "prn_ticket2");
    assert!(reason.contains("驱动 raw_escpos") && reason.contains("状态未检测待联机测试"), "{reason}");
}

#[test]
fn duplicate_code_is_refused_with_mock_wording_and_leaves_a_trace() {
    let conn = db();
    let a = master(&conn);
    create_device(&conn, &a, create_input("prn1", "printer", "escpos_usbprint", false)).unwrap().into_result().unwrap();

    let out = create_device(&conn, &a, create_input("prn1", "printer", "escpos_usbprint", false))
        .expect("拒绝也要随事务提交，否则留痕会被回滚卷掉");
    assert_eq!(out.into_result().err(), Some("编码 prn1 已存在：编码是台账主键，不能重复".to_string()));
    assert_eq!(device_count(&conn), 1, "重复编码不得插入第二行");
    assert_eq!(audit_count(&conn, "device.create", "prn1"), 2, "成功一条 + 拒绝一条");
    assert_eq!(audit_reason(&conn, "device.create", "prn1"), "编码重复，已拒绝");
}

#[test]
fn blank_code_is_numbered_by_kind_and_out_of_range_inputs_are_refused() {
    let conn = db();
    let a = master(&conn);
    // 编码留空＝交给台账补号。前缀必须和前端 DEVICE_SPEC 一致（printer → prn，不是 printer1），
    // 否则建议号和补号在台账里长成两副样子。
    let first = create_device(&conn, &a, create_input("   ", "printer", "mock", false))
        .expect("补号登记应成功")
        .into_result()
        .expect("首次补号不该撞号");
    assert_eq!(first.code, "prn1");
    let second = create_device(&conn, &a, create_input("", "printer", "mock", false))
        .unwrap()
        .into_result()
        .unwrap();
    assert_eq!(second.code, "prn2", "同类型继续往后号");

    assert_eq!(
        create_device(&conn, &a, create_input("lif1", "forklift", "mock", false)).err().unwrap(),
        "设备类型「forklift」不在值域内"
    );
    assert_eq!(create_device(&conn, &a, create_input("lif1", "printer", "  ", false)).err().unwrap(), "驱动协议必填");
    assert_eq!(device_count(&conn), 2, "被拒的两次都不该落行");
}

// ------------------------------------------------------------------ 探测回写

fn report(conn: &Connection, code: &str, status: &str, error: Option<&str>, at: &str) -> DeviceConfig {
    let a = master(conn);
    report_device_probe(
        conn,
        &a,
        code,
        ProbeResult { status: status.into(), error: error.map(str::to_string), at: at.into() },
    )
    .expect("回写应成功")
}

#[test]
fn probe_report_online_clears_error_and_offline_counts_it() {
    let conn = db();
    insert_device(&conn, "prn1", "printer", "escpos_usbprint", r#"{"vid":"0x0483"}"#);
    conn.execute("UPDATE device_config SET last_status='error', last_error='纸将尽', err_count=3 WHERE code='prn1'", []).unwrap();

    let d = report(&conn, "prn1", "online", Some("残留文案"), "2026-09-12 09:00:00");
    assert_eq!(d.last_status, "online");
    assert_eq!(d.last_ok_at.as_deref(), Some("2026-09-12 09:00:00"));
    assert_eq!(d.last_error, None, "绿标旁边不许挂着红字");
    assert_eq!(d.err_count, 0);
    assert_eq!(raw(&conn, "prn1", "config_json"), r#"{"vid":"0x0483"}"#, "回写只动状态四字段");

    report(&conn, "prn1", "offline", Some("串口未连接"), "2026-09-12 09:05:00");
    let d = device(&conn, "prn1");
    assert_eq!(d.last_status, "offline");
    assert_eq!(d.last_error.as_deref(), Some("串口未连接"));
    assert_eq!(d.err_count, 1, "online 之后重新从 1 计");
    assert_eq!(raw(&conn, "prn1", "last_err_at"), "2026-09-12 09:05:00");
    assert_eq!(d.last_ok_at.as_deref(), Some("2026-09-12 09:00:00"), "上次成功时刻要留着");

    report(&conn, "prn1", "error", Some("缺纸"), "2026-09-12 09:06:00");
    assert_eq!(device(&conn, "prn1").err_count, 2);

    assert!(report_device_probe(&conn, &master(&conn), "prn1", ProbeResult { status: "broken".into(), error: None, at: String::new() }).is_err());
    assert!(report_device_probe(&conn, &master(&conn), "nope", ProbeResult { status: "online".into(), error: None, at: String::new() })
        .unwrap_err()
        .contains("设备不存在"));
}

#[test]
fn probe_report_unknown_is_not_counted_as_a_fault() {
    let conn = db();
    insert_device(&conn, "prn1", "printer", "escpos_usbprint", "{}");
    report(&conn, "prn1", "error", Some("缺纸"), "2026-09-12 09:00:00");
    let before = device(&conn, "prn1");
    let before_err_at = raw(&conn, "prn1", "last_err_at");

    // 浏览器预览问不到可信状态，多问几次也不该把设备刷成"故障 N 次"
    report(&conn, "prn1", "unknown", None, "");
    report(&conn, "prn1", "unknown", None, "");
    let d = device(&conn, "prn1");
    assert_eq!(d.last_status, "unknown");
    assert_eq!(d.err_count, before.err_count, "未检测不计入错误次数");
    assert_eq!(d.last_ok_at, before.last_ok_at);
    assert_eq!(raw(&conn, "prn1", "last_err_at"), before_err_at, "未检测不推进报错时刻");
    assert_eq!(d.last_error, None);
    assert!(audit_reason(&conn, "device.probe", "prn1").starts_with("联机回写 unknown"), "回写也要留痕");
}

// -------------------------------------------------------------------- 配置门禁

#[test]
fn unverified_config_saves_as_yellow_light_with_a_marked_audit() {
    let conn = db();
    let a = master(&conn);
    insert_device(&conn, "prn1", "printer", "escpos_usbprint", r#"{"cols":48,"vid":"0x0416"}"#);

    let saved = update_device_config(&conn, &a, update_input("prn1", verify("none", false, "浏览器预览没有原生通道，本次配置未经真机验证")))
        .expect("浏览器预览要改得动配置，否则开发期什么都改不动");
    assert_eq!(saved.config.get("cols").unwrap().as_i64().unwrap(), 48, "未提交的键保持原样");
    assert_eq!(saved.config.get("vid").unwrap().as_str().unwrap(), "0x0483", "提交的键覆盖旧值");
    assert_eq!(saved.last_status, "unknown");
    assert_eq!(saved.last_error.as_deref().unwrap(), "浏览器预览没有原生通道，本次配置未经真机验证");
    assert_eq!(raw(&conn, "prn1", "last_ok_at"), "<NULL>");
    let reason = audit_reason(&conn, "device.update", "prn1");
    assert!(reason.contains(" → ") && reason.ends_with("（未经真机验证）"), "{reason}");
    assert_eq!(reason, r#"{"cols":48,"vid":"0x0416"} → {"cols":48,"vid":"0x0483"}（未经真机验证）"#, "审计里的旧→新要能逐字比对");
}

#[test]
fn device_verified_config_flips_the_light_and_clears_counters() {
    let conn = db();
    let a = master(&conn);
    insert_device(&conn, "prn1", "printer", "escpos_usbprint", "{}");
    conn.execute("UPDATE device_config SET last_status='error', last_error='缺纸', err_count=5 WHERE code='prn1'", []).unwrap();

    let saved = update_device_config(&conn, &a, update_input("prn1", verify("device", true, "设备已应答（状态字节 0x18）")))
        .expect("真机验过就该存");
    assert_eq!(saved.last_status, "online");
    assert_eq!(saved.err_count, 0);
    assert_eq!(saved.last_error, None);
    assert!(saved.last_ok_at.is_some());
    assert!(!audit_reason(&conn, "device.update", "prn1").contains("未经真机验证"));
}

#[test]
fn failed_device_test_blocks_the_save_and_keeps_old_config() {
    let conn = db();
    let a = master(&conn);
    insert_device(&conn, "prn1", "printer", "escpos_usbprint", r#"{"vid":"0x0416"}"#);

    let e = update_device_config(&conn, &a, update_input("prn1", verify("device", false, "设备未应答状态查询（none）"))).unwrap_err();
    assert_eq!(e, "联机测试未通过，配置未保存：设备未应答状态查询（none）");
    assert_eq!(raw(&conn, "prn1", "config_json"), r#"{"vid":"0x0416"}"#);
    assert_eq!(audit_count(&conn, "device.update", "prn1"), 0, "没存成就不该有一条改配置的审计");

    // mode 缺了就是"没交验证结果"，不能当成浏览器预览默默放过
    assert_eq!(update_device_config(&conn, &a, update_input("prn1", verify("", false, ""))).unwrap_err(), "联机验证结果不完整，配置未保存");
    assert!(update_device_config(&conn, &a, update_input("nope", verify("none", false, "x"))).unwrap_err().contains("设备不存在"));
}

// ------------------------------------------------------------------ 两个开关

#[test]
fn enable_toggle_moves_the_light_and_mock_toggle_does_not() {
    let conn = db();
    let a = master(&conn);
    insert_device(&conn, "led1", "led", "mock", "{}");
    conn.execute("UPDATE device_config SET last_status='online' WHERE code='led1'", []).unwrap();

    let all = set_device_enabled(&conn, &a, "led1", false).unwrap();
    assert_eq!(all.len(), 1, "开关返回整张台账（与 mock 同签名）");
    assert_eq!(device(&conn, "led1").last_status, "offline", "停用就是关掉了，比未检测更贴近事实");
    assert_eq!(device(&conn, "led1").is_enabled, 0);
    assert!(audit_reason(&conn, "device.update", "led1").contains("停用"));

    set_device_enabled(&conn, &a, "led1", true).unwrap();
    assert_eq!(device(&conn, "led1").last_status, "unknown", "重新启用要等一次真机测试");

    set_device_mock(&conn, &a, "led1", true).unwrap();
    let d = device(&conn, "led1");
    assert_eq!(d.is_mock, 1);
    assert_eq!(d.last_status, "unknown", "切的是数据来源，不是通不通");
    assert!(audit_reason(&conn, "device.update", "led1").contains("真实设备 → Mock 模拟"));

    // 反向再切一次：新旧标签写反了这里就红
    set_device_mock(&conn, &a, "led1", false).unwrap();
    assert!(audit_reason(&conn, "device.update", "led1").contains("Mock 模拟 → 真实设备"));
    assert_eq!(device(&conn, "led1").is_mock, 0);

    assert_eq!(set_device_enabled(&conn, &a, "nope", true).unwrap_err(), "设备不存在");
    assert_eq!(set_device_mock(&conn, &a, "nope", true).unwrap_err(), "设备不存在");
}

// -------------------------------------------------- 口令：库里留真值，留痕必须掩码

/// 海康 / 大华的抓图口令就落在 `config_json.password`（`camera.rs::target_from_config` 的读取主路径），
/// 库里那份不能掩码——动了摄像机就抓不到图。但 `audit_log` 全岗位可筛看，两条写配置的
/// 留痕路径都必须把口令换成 `***`，否则一次改机等于把摄像机口令广播给全站。
#[test]
fn camera_password_stays_real_in_config_and_masked_in_audit() {
    let conn = db();
    let a = master(&conn);
    insert_device(&conn, "cam1", "camera", "hikvision_isapi", r#"{"host":"192.168.10.199","password":"old-pass"}"#);

    let mut cfg = std::collections::HashMap::new();
    cfg.insert("password".to_string(), serde_json::json!("new-pass"));
    let saved = update_device(
        &conn,
        &a,
        UpdateDeviceInput {
            code: "cam1".into(),
            name: "磅区相机".into(),
            kind: "camera".into(),
            driver: "hikvision_isapi".into(),
            config: cfg,
            is_default: false,
            operator_id: Some(999),
        },
    )
    .expect("编辑已登记的相机要存得动");
    assert_eq!(saved.config.get("password").unwrap().as_str().unwrap(), "new-pass", "抓图要用的真口令不能被掩码写进库");

    let reason = audit_reason(&conn, "device.update", "cam1");
    assert!(!reason.contains("old-pass") && !reason.contains("new-pass"), "审计里不许出现明文口令：{reason}");
    assert!(reason.contains(r#""password":"***""#), "口令键要留名换值，否则看不出改的是哪一栏：{reason}");
    assert!(reason.contains("192.168.10.199"), "非口令键照旧逐字可比对：{reason}");

    // 联机验证那条路同理：不掩码的话一次"保存配置"就把口令抄进审计
    let mut again = std::collections::HashMap::new();
    again.insert("password".to_string(), serde_json::json!("third-pass"));
    update_device_config(&conn, &a, UpdateDeviceConfigInput {
        code: "cam1".into(),
        config: again,
        operator_id: None,
        verify: verify("none", false, "浏览器预览没有原生通道，本次配置未经真机验证"),
    })
    .expect("浏览器预览该存得动配置");
    let reason = audit_reason(&conn, "device.update", "cam1");
    assert!(!reason.contains("new-pass") && !reason.contains("third-pass"), "改配置的留痕同样不许带口令：{reason}");
    assert_eq!(device(&conn, "cam1").config.get("password").unwrap().as_str().unwrap(), "third-pass");
}

/// 现场把本机 USB 摄像头改成 ONVIF 网络机：保存走合并语义，旧 `transport=local` /
/// `deviceName` / `deviceId` 会被带回，而本机判定只认 `transport=local`——结果驱动是网络机、
/// 实时画面却还是旧 USB 摄像头。切驱动必须清掉对侧键，存量混合配置也要按网络机处理。
#[test]
fn switching_from_local_uvc_to_onvif_drops_local_identity_keys() {
    let conn = db();
    let a = master(&conn);
    insert_device(
        &conn,
        "cam2",
        "camera",
        "local_uvc",
        r#"{"transport":"local","deviceName":"c922 Pro Stream Webcam","deviceId":"\\\\?\\usb#vid_046d&pid_085c","captureOnWeigh":true}"#,
    );
    assert!(banghe_lib::camera::is_local_camera(&raw(&conn, "cam2", "config_json")));

    let mut cfg = std::collections::HashMap::new();
    cfg.insert("host".to_string(), serde_json::json!("192.168.1.60"));
    cfg.insert("rtspPort".to_string(), serde_json::json!("554"));
    cfg.insert("user".to_string(), serde_json::json!("admin"));
    cfg.insert("password".to_string(), serde_json::json!("qwer1234"));
    let saved = update_device(
        &conn,
        &a,
        UpdateDeviceInput {
            code: "cam2".into(),
            name: "枪球联动".into(),
            kind: "camera".into(),
            driver: "onvif".into(),
            config: cfg,
            is_default: false,
            operator_id: Some(999),
        },
    )
    .expect("改驱动要存得动");

    for key in ["transport", "deviceName", "deviceId"] {
        assert!(!saved.config.contains_key(key), "旧本机键残留：{key} → {:?}", saved.config);
    }
    assert_eq!(saved.config.get("host").unwrap().as_str().unwrap(), "192.168.1.60");
    assert_eq!(saved.config.get("captureOnWeigh").unwrap().as_bool().unwrap(), true);
    assert!(!banghe_lib::camera::is_local_camera(&raw(&conn, "cam2", "config_json")));

    // 存量混合配置（台账已改成网络机、但库里还留着 transport=local）也不能再走 USB 通道
    let legacy = r#"{"transport":"local","deviceName":"c922","host":"192.168.1.60","rtspPort":"554"}"#;
    assert!(!banghe_lib::camera::is_local_camera(legacy));
}

/// 打印机在「ESC/POS 直连」与「Windows 打印队列」之间切换时同样有对侧寻址键残留：
/// 统一按 kind + driver 清，而不是给相机另写一份特例。
#[test]
fn switching_printer_driver_drops_opposite_addressing_keys() {
    let conn = db();
    let a = master(&conn);
    insert_device(
        &conn,
        "prn1",
        "printer",
        "escpos_usbprint",
        r#"{"paper":"thermal80","cols":48,"vid":"0x0483","pid":"0x0001","transport":"usbprint.sys"}"#,
    );

    let mut cfg = std::collections::HashMap::new();
    cfg.insert("rawQueue".to_string(), serde_json::json!("HP LaserJet M403d"));
    let saved = update_device(
        &conn,
        &a,
        UpdateDeviceInput {
            code: "prn1".into(),
            name: "激光打印机".into(),
            kind: "printer".into(),
            driver: "preview".into(),
            config: cfg,
            is_default: false,
            operator_id: Some(999),
        },
    )
    .expect("直连切队列要存得动");
    for key in ["vid", "pid", "transport"] {
        assert!(!saved.config.contains_key(key), "旧直连键残留：{key} → {:?}", saved.config);
    }
    assert_eq!(saved.config.get("rawQueue").unwrap().as_str().unwrap(), "HP LaserJet M403d");
    assert_eq!(saved.config.get("paper").unwrap().as_str().unwrap(), "thermal80");

    let mut cfg2 = std::collections::HashMap::new();
    cfg2.insert("vid".to_string(), serde_json::json!("0x0483"));
    cfg2.insert("pid".to_string(), serde_json::json!("0x0001"));
    cfg2.insert("transport".to_string(), serde_json::json!("usbprint.sys"));
    let back = update_device(
        &conn,
        &a,
        UpdateDeviceInput {
            code: "prn1".into(),
            name: "小票机".into(),
            kind: "printer".into(),
            driver: "escpos_usbprint".into(),
            config: cfg2,
            is_default: false,
            operator_id: Some(999),
        },
    )
    .expect("队列切直连要存得动");
    assert!(!back.config.contains_key("rawQueue"), "旧队列键残留：{:?}", back.config);
    assert_eq!(back.config.get("vid").unwrap().as_str().unwrap(), "0x0483");
}

// ------------------------------------------------- 工作台切换当前磅（多磅现场）

/// 现场两台地磅：车开上哪台就在哪台称。工作台那个切换改的是 `device_config.is_default`
/// （`kind='scale'` 内唯一），它同时是 `orders::default_scale_id` 与 `scale::capture_align`
/// 认磅的那一列——所以这里守的就是"屏幕上换成哪台，落库归属与整量化就跟着换哪台"的前半截。
#[test]
fn scale_select_moves_the_current_scale_and_only_touches_scales() {
    let conn = db();
    let a = master(&conn);
    let s1 = insert_device(&conn, "scale1", "scale", "keli_d2008", r#"{"port":"COM5","baud":9600}"#);
    insert_device(&conn, "scale2", "scale", "dingsong_ds822", r#"{"port":"COM6","baud":9600}"#);
    let prn = insert_device(&conn, "prn1", "printer", "escpos_usbprint", r#"{"vid":"0x0483","pid":"0x5720"}"#);
    conn.execute("UPDATE device_config SET is_default = 1 WHERE id IN (?1, ?2)", params![s1, prn]).unwrap();

    let list = set_current_scale(&conn, &a, "scale2").expect("切到 2 号磅应成功");
    let by_code = |code: &str| list.iter().find(|d| d.code == code).cloned().expect("台账里应有这台");
    assert_eq!(by_code("scale2").is_default, 1, "切过去的那台要是当前磅");
    assert_eq!(by_code("scale1").is_default, 0, "旧当前磅必须让位（uk_dev_default 每类只容一台）");
    assert_eq!(by_code("prn1").is_default, 1, "别的类别的默认设备不许跟着被降级");
    assert_eq!(device(&conn, "scale2").is_default, 1, "落库那一行要真的是它");

    // 迎检要能对回"这车为什么记在 2 号磅"：审计写清从哪台切到哪台、端口是哪条
    let reason = audit_reason(&conn, "device.update", "scale2");
    assert!(reason.contains("当前磅") && reason.contains("COM6"), "审计要说清切去了哪台、哪条串口：{reason}");

    // 幂等：已经指向它就不再写第二条审计（磅员连点两下不该刷出两条动作）
    let before = audit_count(&conn, "device.update", "scale2");
    set_current_scale(&conn, &a, "scale2").expect("重复切同一台应成功");
    assert_eq!(audit_count(&conn, "device.update", "scale2"), before, "重复切换不留空转审计");

    // 切回去：1 号重新成为当前磅，2 号让位（来回切是现场常态）
    set_current_scale(&conn, &a, "scale1").expect("切回 1 号磅应成功");
    assert_eq!(device(&conn, "scale1").is_default, 1);
    assert_eq!(device(&conn, "scale2").is_default, 0);
    let dup: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM (SELECT kind FROM device_config WHERE is_default = 1 GROUP BY kind HAVING COUNT(*) > 1)",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(dup, 0, "任何一类都不许出现两台默认");
}

#[test]
fn scale_select_rejects_non_scale_disabled_and_mock_without_touching_the_ledger() {
    let conn = db();
    let a = master(&conn);
    let s1 = insert_device(&conn, "scale1", "scale", "keli_d2008", r#"{"port":"COM5","baud":9600}"#);
    let s2 = insert_device(&conn, "scale2", "scale", "dingsong_ds822", r#"{"port":"COM6","baud":9600}"#);
    conn.execute("UPDATE device_config SET is_default = 1 WHERE id = ?1", params![s1]).unwrap();
    conn.execute("UPDATE device_config SET is_enabled = 0 WHERE id = ?1", params![s2]).unwrap();
    insert_device(&conn, "prn1", "printer", "escpos_usbprint", r#"{"vid":"0x0483","pid":"0x5720"}"#);
    let mock_scale = insert_device(&conn, "scale_mock", "scale", "mock", r#"{"port":"COM9"}"#);
    conn.execute("UPDATE device_config SET is_mock = 1 WHERE id = ?1", params![mock_scale]).unwrap();

    let e = set_current_scale(&conn, &a, "prn1").expect_err("打印机不是地磅");
    assert!(e.contains("不是地磅"), "{e}");
    let e = set_current_scale(&conn, &a, "scale2").expect_err("停用的磅不能当当前磅");
    assert!(e.contains("已停用"), "{e}");
    let e = set_current_scale(&conn, &a, "scale_mock").expect_err("Mock 磅不能当当前磅");
    assert!(e.contains("Mock"), "{e}");
    let e = set_current_scale(&conn, &a, "scale_missing").expect_err("不存在的编码");
    assert!(e.contains("设备不存在"), "{e}");

    assert_eq!(device(&conn, "scale1").is_default, 1, "被拒之后当前磅不许动");
    assert_eq!(device(&conn, "scale2").is_default, 0);
    assert_eq!(device(&conn, "prn1").is_default, 0, "被拒的跨类切换不许留下任何改动");
}

// ------------------------------------------------- 删除设备（错录清理）

#[test]
fn delete_device_removes_unreferenced_and_keeps_audit() {
    let conn = db();
    let a = master(&conn);
    insert_device(&conn, "cam_a", "camera", "onvif", r#"{"host":"192.168.1.60"}"#);
    insert_device(&conn, "cam_b", "camera", "onvif", r#"{"host":"192.168.1.61"}"#);

    let left = delete_device(&conn, &a, "cam_a").expect("无业务历史的设备应能删");
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].code, "cam_b");
    assert!(
        conn.query_row("SELECT COUNT(*) FROM device_config WHERE code = 'cam_a'", [], |r| r.get::<_, i64>(0))
            .unwrap()
            == 0
    );
    assert!(audit_reason(&conn, "device.delete", "cam_a").contains("置空 0 条、抓拍附件出处置空 0 条"));
    assert!(delete_device(&conn, &a, "cam_a").is_err(), "删不存在的编码应报错");
}

#[test]
fn delete_device_nulls_references_but_keeps_records_and_photos() {
    let conn = db();
    let a = master(&conn);
    let scale_id = insert_device(&conn, "scale_used", "scale", "yaohua_xk3190", r#"{"port":"COM3"}"#);
    let cam_id = insert_device(&conn, "cam_used", "camera", "onvif", r#"{"host":"192.168.1.60"}"#);

    conn.execute(
        "INSERT INTO party (name, party_type, created_at, created_by) VALUES ('测试农户', 'farmer', '2026-01-01T00:00:00.000+08:00', 1)",
        [],
    )
    .unwrap();
    let party = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO weigh_order (order_no, station_id, business_date, status, party_id, variety_id,
                                  weight_source, registered_by, registered_at, created_at, created_by)
         VALUES ('BD0120261225000001', 1, '2026-12-25', 'gross_weighed', ?1, 1, 'scale', 1,
                 '2026-12-25T09:00:00.000+08:00', '2026-12-25T09:00:00.000+08:00', 1)",
        params![party],
    )
    .unwrap();
    let order_id = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO weigh_record (order_id, seq, weigh_type, weight_01kg, aligned_weight_01kg,
                                   source, device_id, captured_at, operator_id)
         VALUES (?1, 1, 'gross', 300000, 300000, 'scale', ?2, '2026-12-25T09:00:00.000+08:00', 1)",
        params![order_id, scale_id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO attachment (biz_type, biz_id, order_id, file_path, file_size, sha256, captured_at,
                                 source_device_id, created_at, created_by)
         VALUES ('scale_capture', ?1, ?1, 'x.jpg', 1, 'sha-del-1', '2026-12-25T09:00:00.000+08:00',
                 ?2, '2026-12-25T09:00:00.000+08:00', 1)",
        params![order_id, cam_id],
    )
    .unwrap();

    let left = delete_device(&conn, &a, "scale_used").expect("被磅单引用的地磅也应能删");
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].code, "cam_used");
    // 称重记录原样保留，只是出处置空
    let (rec, dev_null): (i64, Option<i64>) = conn
        .query_row("SELECT COUNT(*), MAX(device_id) FROM weigh_record WHERE order_id = ?1", params![order_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(rec, 1, "称重读数不许丢");
    assert_eq!(dev_null, None, "设备出处置 NULL");

    // 删相机：附件（照片行）原样保留，出处置空
    let _ = delete_device(&conn, &a, "cam_used").expect("被抓拍引用的相机也应能删");
    let (att, src_null, path): (i64, Option<i64>, String) = conn
        .query_row(
            "SELECT COUNT(*), MAX(source_device_id), MIN(file_path) FROM attachment WHERE order_id = ?1",
            params![order_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(att, 1, "照片行不许丢");
    assert_eq!(src_null, None, "照片设备出处置 NULL");
    assert_eq!(path, "x.jpg", "照片文件路径原样保留");

    let reason = audit_reason(&conn, "device.delete", "cam_used");
    assert!(reason.contains("置空 0 条、抓拍附件出处置空 1 条"), "{reason}");
    assert!(reason.contains("原样保留"), "{reason}");
}
