// 一次性现场探针（跑完即删，不入库）：拿台账里那台 TP-LINK 的真实配置走一遍新链路——
// rtsp_target_for 拼地址 → probe_rtsp 只发 DESCRIBE → capture_frame 解一帧 JPEG。
// 台账里 auth 填的是 digest，而设备只回 Basic 质询，这条能跑通就同时证明 Basic 应答生效。
// 口令从环境变量读：CAM_HOST / CAM_PORT / CAM_USER / CAM_PASS / CAM_PATH。
use banghe_lib::camera_stream;

#[test]
#[ignore = "需要现场相机在网，CI 上跑不了"]
fn live_tplink_frames_over_rtsp_basic() {
    let host = std::env::var("CAM_HOST").unwrap();
    let port: u16 = std::env::var("CAM_PORT")
        .unwrap_or_else(|_| "554".into())
        .parse()
        .unwrap();
    let user = std::env::var("CAM_USER").unwrap_or_default();
    let pass = std::env::var("CAM_PASS").unwrap_or_default();
    let path = std::env::var("CAM_PATH").unwrap_or_else(|_| "/stream2".into());

    let cfg = format!(
        r#"{{"host":"{host}","rtspUrl":"{path}","rtspPort":{port},"user":"{user}","auth":"digest"}}"#
    );
    let secret = format!(r#"{{"password":"{pass}"}}"#);
    let target =
        camera_stream::rtsp_target_for("cam2-live-probe", &cfg, Some(&secret)).expect("拼端点");
    println!("端点 {}", target.uri());

    let (ok, msg) = camera_stream::probe_rtsp(&target);
    println!("DESCRIBE -> ok={ok} · {msg}");
    assert!(ok, "联机测试的拉流半边就该在这台机上回绿：{msg}");

    let started = std::time::Instant::now();
    let jpeg = camera_stream::capture_frame(&target, std::time::Duration::from_secs(12))
        .expect("12 秒内该解出一帧（码流 GOP 50 ≈ 5 秒）");
    println!(
        "取帧 -> {} KB / {} ms · 头四字节 {:02X?}",
        jpeg.len() / 1024,
        started.elapsed().as_millis(),
        &jpeg[..4]
    );
    assert_eq!(&jpeg[..2], &[0xFF, 0xD8], "回来的不是 JPEG");
}

/// 「自动检测参数」这句结论到底是不是量出来的：现场跑一次 onvif::detect，把回给界面的
/// 原文与回填的键整份打出来（口令仍走环境变量，不进断言也不落盘）。
#[test]
#[ignore = "需要现场相机在网，CI 上跑不了"]
fn live_onvif_detect_message_is_measured_not_assumed() {
    let host = std::env::var("CAM_HOST").unwrap();
    let port: u16 = std::env::var("CAM_PORT").unwrap_or_else(|_| "80".into()).parse().unwrap();
    let user = std::env::var("CAM_USER").unwrap_or_default();
    let pass = std::env::var("CAM_PASS").unwrap_or_default();
    let onvif_path = std::env::var("CAM_ONVIF_PATH").ok();

    match banghe_lib::onvif::detect(&host, Some(port), Some(&user), Some(&pass), onvif_path.as_deref()) {
        Ok(got) => {
            println!("结论 {}", got.message);
            for (k, v) in &got.config {
                println!("  {k} = {}", if k == "password" { "***" } else { v });
            }
        }
        Err(e) => println!("红框（检测未通过）：{}", e.msg()),
    }
}
