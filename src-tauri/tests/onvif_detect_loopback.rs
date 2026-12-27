//! ONVIF 探测的**回环端到端**测试：本机起一条假 ONVIF 摄像机（真 TCP + 真 SOAP + 真
//! HTTP Digest 质询），让 `onvif::detect` 从头走到尾，验它拼出来的台账配置。
//!
//! ## 为什么不止步于 `onvif_contract.rs`
//!
//! 那边钉的是纯函数（摘要、XML、URL 判定）。但这一层真正会出事的地方在**往返的编排**上：
//! 服务定位退到下一档没有、`GetProfiles` 的段名认不认得下来、抓拍口的 401 质询学不学得对、
//! 认证被拒之后有没有立刻收手而不是把端口和路径再撞一遍。这些都只有把字节真发出去才看得见。
//!
//! 所以这里不 mock `detect` 内部的任何一步：它走的是生产同一条 `OnvifSession` →
//! `camera::connect_to` → `parse_http_head` → Digest 应答 → `check_jpeg` 通路。
//! 假摄像机侧**独立验签**（用 `camera::md5_hex` 自己按 RFC 2617 算一遍期望值，与客户端
//! 发来的 `response=` 比），客户端算错就直接 401 回去，`detect` 当场失败——
//! 不是"两边都用同一份代码所以永远自洽"。
//!
//! ## 四条判据
//!
//!  1. **happy path**：台账几把键 + 认证方式全部填对，且回填的 `config` 能被
//!     `camera::target_from_config` 直接吃下（抓拍通道真的读得懂）。
//!  2. **端点只从台账来**：设备把抓拍与拉流地址报成别的 host（`169.254.1.1`，正是借应用
//!     跳内网的形状），配置里留下的 host 必须仍是台账那一台，且结论里要说破这件事。
//!  3. **认证被拒即判死**：口令错时设备只该收到**一次**请求。换端口、换服务路径继续撞
//!     会把海康/大华账号锁死（默认约 7 次锁 30 分钟），这条必须钉住。
//!  4. **匿名不崩**：台账没填口令时不拼 WS-Security 头，设备侧照样把它判成认证失败。

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use banghe_lib::{camera, onvif};

/// 假摄像机认的用户名固定 `admin`（现场默认），口令由每个用例给。
const USER: &str = "admin";
const REALM: &str = "onvif-loopback";
const NONCE: &str = "e1f2a3b4c5d6";
const OPAQUE: &str = "opaque-77";

/// 一张最小 JPEG：`check_jpeg` 只认 `FF D8 FF` 开头与体积上限，这里不掺解码链路。
fn fake_jpeg() -> Vec<u8> {
    let mut v = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01];
    v.extend_from_slice(&[0x11; 64]);
    v.extend_from_slice(&[0xFF, 0xD9]);
    v
}

/// 读到「请求头 + Content-Length 那么多 body」为止。客户端一条请求一次 write_all，
/// 但回环上仍可能分两次到，所以按长度等，不按"读到空"判结束。
fn read_request(stream: &mut TcpStream) -> Option<(String, String, String, Vec<(String, String)>)> {
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        if let Some(h) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..h]).to_string();
            let want = head
                .lines()
                .find(|l| l.to_ascii_lowercase().starts_with("content-length:"))
                .and_then(|l| l.split(':').nth(1))
                .and_then(|v| v.trim().parse::<usize>().ok())
                .unwrap_or(0);
            if buf.len() >= h + 4 + want {
                let mut lines = head.split("\r\n");
                let request_line = lines.next()?;
                let mut it = request_line.split(' ');
                let method = it.next()?.to_string();
                let path = it.next()?.to_string();
                let headers: Vec<(String, String)> = lines
                    .filter_map(|l| l.split_once(':'))
                    .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
                    .collect();
                let body = String::from_utf8_lossy(&buf[h + 4..h + 4 + want]).to_string();
                return Some((method, path, body, headers));
            }
        }
        match stream.read(&mut chunk) {
            Ok(0) => return None,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(_) => return None,
        }
    }
}

/// 假机的 RTSP 应答体：一条 H.264 视频轨（探测现在会真发 DESCRIBE，"已实测拉通"这句得有出处）。
const SDP_H264: &str = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=Session\r\nt=0 0\r\n\
a=control:*\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n\
a=fmtp:96 profile-level-id=42001f;packetization-mode=1;sprop-parameter-sets=Z0IAKwKIQBsA,AMCE9g==\r\n\
a=control:trackID=1\r\n";

/// 现场翻车最多的那台：ONVIF 把主码流报得好好的，里面却是 H.265——预览解不了。
const SDP_H265: &str = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=Session\r\nt=0 0\r\n\
a=control:*\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H265/90000\r\na=control:trackID=1\r\n";

fn write_rtsp(stream: &mut TcpStream, body: &str) {
    let head = format!(
        "RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Type: application/sdp\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body.as_bytes());
    let _ = stream.flush();
}

fn write_response(stream: &mut TcpStream, status: u16, reason: &str, extra: &[(&str, String)], body: &[u8]) {    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in extra {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

/// 按 RFC 2617 独立算一遍 Digest 应答，与客户端发来的 `response=` 比对。
/// 只认 `qop=auth` 那一支（`camera::digest_header` 发的就是它）。
fn digest_ok(authorization: &str, method: &str, uri: &str, password: &str) -> bool {
    let rest = match authorization.strip_prefix("Digest ") {
        Some(r) => r,
        None => return false,
    };
    // 值可以带引号也可以不带：RFC 7616 里 `nc` 与 `qop` 是 token 而不是 quoted-string，
    // `camera::digest_header` 正是不带引号发出去的。只认带引号的写法会把合法应答判成非法。
    let field = |key: &str| -> Option<String> {
        let at = rest.find(&format!("{key}="))? + key.len() + 1;
        let rest = &rest[at..];
        let (body, end) = if let Some(r) = rest.strip_prefix('"') {
            (r, r.find('"')?)
        } else {
            (rest, rest.find(',').unwrap_or(rest.len()))
        };
        Some(body[..end].trim().to_string())
    };
    let nonce = match field("nonce") {
        Some(v) => v,
        None => return false,
    };
    let nc = match field("nc") {
        Some(v) => v,
        None => return false,
    };
    let cnonce = match field("cnonce") {
        Some(v) => v,
        None => return false,
    };
    let qop = match field("qop") {
        Some(v) => v,
        None => return false,
    };
    let sent = match field("response") {
        Some(v) => v,
        None => return false,
    };
    if nonce != NONCE || qop != "auth" {
        return false;
    }
    let ha1 = camera::md5_hex(format!("{USER}:{REALM}:{password}").as_bytes());
    let ha2 = camera::md5_hex(format!("{method}:{uri}").as_bytes());
    let want = camera::md5_hex(format!("{ha1}:{nonce}:{nc}:{cnonce}:{qop}:{ha2}").as_bytes());
    sent == want
}

/// 假摄像机侧检查 SOAP 头里的 WS-Security：用户名对得上，且头里写出去的 Nonce/Created
/// 与摘要用的是**同一份**（摘要算法本身由 `onvif_contract.rs` 对 .NET 的向量钉死，
/// 这里验的是拼装不会自相矛盾）。
fn wsse_ok(body: &str, password: &str) -> bool {
    let user = match onvif::xml_text(body, "Username") {
        Some(v) => v,
        None => return false,
    };
    if user != USER {
        return false;
    }
    let sent = match onvif::xml_text(body, "Password") {
        Some(v) => v,
        None => return false,
    };
    let nonce_b64 = match onvif::xml_text(body, "Nonce") {
        Some(v) => v,
        None => return false,
    };
    let created = match onvif::xml_text(body, "Created") {
        Some(v) => v,
        None => return false,
    };
    let nonce = match camera::base64_decode(&nonce_b64) {
        Some(v) => v,
        None => return false,
    };
    sent == onvif::password_digest(&nonce, &created, password)
}

/// 收到过的请求（`METHOD path`），供"只撞一次"这类判据回看。
fn seen_of(log: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
    log.lock().unwrap().clone()
}

/// 起一台假 ONVIF 摄像机：回环临时口，`snapshot_host` 是它自报端点时用的 host。
/// 返回（台账端口, 请求日志, 请求计数）。线程随进程结束，不留句柄。
fn start_camera(snapshot_host: &str, password: &str) -> (u16, Arc<Mutex<Vec<String>>>, Arc<AtomicUsize>) {
    start_camera_with(snapshot_host, password, true)
}

/// `serve_snapshot_uri = false` 模拟 TP-LINK 枪球联动那类机型：ONVIF 通、码流档也有，
/// 但 GetSnapshotUri 不给抓图地址。
fn start_camera_with(
    snapshot_host: &str,
    password: &str,
    serve_snapshot_uri: bool,
) -> (u16, Arc<Mutex<Vec<String>>>, Arc<AtomicUsize>) {
    start_camera_with_rtsp(snapshot_host, password, serve_snapshot_uri, Some(SDP_H264))
}

/// `rtsp_sdp` 决定这台机对 DESCRIBE 回什么：`None` = 554 那道口根本不理人。
/// 探测现在会实测拉流，这条参数就是用来造"ONVIF 报得出地址、实际拉不通"那台机的。
fn start_camera_with_rtsp(
    snapshot_host: &str,
    password: &str,
    serve_snapshot_uri: bool,
    rtsp_sdp: Option<&'static str>,
) -> (u16, Arc<Mutex<Vec<String>>>, Arc<AtomicUsize>) {
    let listener = Arc::new(TcpListener::bind("127.0.0.1:0").expect("回环监听起不来"));
    let port = listener.local_addr().unwrap().port();
    let log: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let count = Arc::new(AtomicUsize::new(0));
    let (host, pwd) = (snapshot_host.to_string(), password.to_string());
    let (tlog, tcount, tlistener) = (Arc::clone(&log), Arc::clone(&count), Arc::clone(&listener));
    std::thread::spawn(move || loop {
        // accept 回的是 (连接, 对端地址)：对端地址这里用不上（判定只看请求本身）
        let (mut stream, _peer) = match tlistener.accept() {
            Ok(v) => v,
            Err(_) => return,
        };
        let Some((method, path, body, headers)) = read_request(&mut stream) else { continue };
        tcount.fetch_add(1, Ordering::SeqCst);
        tlog.lock().unwrap().push(format!("{method} {path}"));
        serve(
            &mut stream,
            port,
            &host,
            &pwd,
            &method,
            &path,
            &body,
            &headers,
            serve_snapshot_uri,
            rtsp_sdp,
        );
    });
    drop(listener);
    (port, log, count)
}

#[allow(clippy::too_many_arguments)]
fn serve(
    stream: &mut TcpStream,
    port: u16,
    snapshot_host: &str,
    password: &str,
    method: &str,
    path: &str,
    body: &str,
    headers: &[(String, String)],
    serve_snapshot_uri: bool,
    rtsp_sdp: Option<&'static str>,
) {
    // 真机的 SOAP 回包一定带 Envelope/Body 外壳（`is_soap_response` 认的就是它），
    // 夹具少了这层外壳就是在测一个不存在的设备。
    let soap = |stream: &mut TcpStream, inner: String| {
        let text = format!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<s:Envelope xmlns:s=\"http://www.w3.org/2003/05/soap-envelope\" xmlns:tds=\"http://www.onvif.org/ver10/device/wsdl\" xmlns:tt=\"http://www.onvif.org/ver10/schema\"><s:Body>{inner}</s:Body></s:Envelope>"
        );
        write_response(
            stream,
            200,
            "OK",
            &[("Content-Type", "application/soap+xml; charset=utf-8".to_string())],
            text.as_bytes(),
        )
    };
    let fault = |stream: &mut TcpStream, reason: &str| {
        soap(
            stream,
            format!(
                "<s:Fault xmlns:s=\"http://www.w3.org/2003/05/soap-envelope\"><s:Reason><s:Text xml:lang=\"en\">{reason}</s:Text></s:Reason></s:Fault>"
            ),
        )
    };

    // ---- RTSP 口：探测拿回填后的 config 真发了一次 DESCRIBE，这里照夹具回 SDP（或装死）
    if method == "DESCRIBE" {
        if let Some(sdp) = rtsp_sdp {
            return write_rtsp(stream, sdp);
        }
        return;
    }

    // ---- 抓拍口：匿名先吃 401 质询，带正确 Digest 应答才出图（海康的真实形状）
    if path.starts_with("/tmp/snapshot") {
        let auth = headers.iter().find(|(k, _)| k == "authorization").map(|(_, v)| v.clone());
        let ok = match auth {
            Some(a) => digest_ok(&a, method, path, password),
            None => false,
        };
        if !ok {
            return write_response(
                stream,
                401,
                "Unauthorized",
                &[(
                    "WWW-Authenticate",
                    format!("Digest realm=\"{REALM}\", qop=\"auth\", nonce=\"{NONCE}\", opaque=\"{OPAQUE}\""),
                )],
                b"nope",
            );
        }
        return write_response(stream, 200, "OK", &[("Content-Type", "image/jpeg".to_string())], &fake_jpeg());
    }

    if !path.starts_with("/onvif") {
        return write_response(stream, 404, "Not Found", &[], b"gone");
    }

    // ---- SOAP：口令不对一律回 NotMatch，让客户端当场判死
    if !wsse_ok(body, password) {
        return fault(stream, "ter:Action Failed Check Authentication NotMatch");
    }
    let media = format!("http://127.0.0.1:{port}/onvif/media_service");
    if body.contains("GetDeviceInformation") {
        return soap(
            stream,
            format!(
                "<tds:GetDeviceInformationResponse xmlns:tds=\"http://www.onvif.org/ver10/device/wsdl\">\
                 <tds:Manufacturer>Loopback Optics</tds:Manufacturer><tds:Model>LB-4200</tds:Model>\
                 <tds:SerialNumber>SN0001</tds:SerialNumber></tds:GetDeviceInformationResponse>"
            ),
        );
    }
    if body.contains("GetServices") {
        return soap(
            stream,
            format!(
                "<tds:GetServicesResponse xmlns:tds=\"http://www.onvif.org/ver10/device/wsdl\">\
                 <tds:Service><tds:Category>Media</tds:Category><tds:XAddr>{media}</tds:XAddr></tds:Service>\
                 </tds:GetServicesResponse>"
            ),
        );
    }
    if body.contains("GetCapabilities") {
        return soap(
            stream,
            format!(
                "<tds:CapabilitiesResponse xmlns:tds=\"http://www.onvif.org/ver10/device/wsdl\"><tds:Capabilities>\
                 <tds:Media><tds:XAddr>{media}</tds:XAddr></tds:Media></tds:Capabilities></tds:CapabilitiesResponse>"
            ),
        );
    }
    if body.contains("GetProfiles") {
        // 复数段名 + 段内嵌套配置各带一个 Name/Token：真机就是这样回的
        return soap(
            stream,
            "<tdt:GetProfilesResponse xmlns:tdt=\"http://www.onvif.org/ver10/media/wsdl\" xmlns:tt=\"http://www.onvif.org/ver10/schema\">\
             <tdt:Profiles token=\"Profile_1\" fixed=\"true\"><tt:Name>main-stream</tt:Name><tt:Token>Profile_1</tt:Token>\
             <tt:VideoSourceConfiguration><tt:Name>vs-conf</tt:Name><tt:Token>VST</tt:Token></tt:VideoSourceConfiguration></tdt:Profiles>\
             <tdt:Profiles token=\"Profile_2\" fixed=\"true\"><tt:Name>sub-stream</tt:Name><tt:Token>Profile_2</tt:Token></tdt:Profiles>\
             </tdt:GetProfilesResponse>"
                .to_string(),
        );
    }
    if body.contains("GetSnapshotUri") {
        if !serve_snapshot_uri {
            return fault(stream, "ter:Action ActionNotSupported");
        }
        let token = onvif::xml_text(body, "ProfileToken").unwrap_or_default();
        let q = if token == "Profile_2" { "profile=2" } else { "profile=1" };
        return soap(
            stream,
            format!(
                "<tdt:GetSnapshotUriResponse xmlns:tdt=\"http://www.onvif.org/ver10/media/wsdl\"><tdt:Uri>http://{snapshot_host}:{port}/tmp/snapshot.jpg?{q}</tdt:Uri></tdt:GetSnapshotUriResponse>"
            ),
        );
    }
    if body.contains("GetStreamUri") {
        let token = onvif::xml_text(body, "ProfileToken").unwrap_or_default();
        let path = if token == "Profile_2" { "/live/ch02" } else { "/live/ch01" };
        return soap(
            stream,
            format!(
                "<tdt:GetStreamUriResponse xmlns:tdt=\"http://www.onvif.org/ver10/media/wsdl\"><tdt:MediaUri><tt:Uri xmlns:tt=\"http://www.onvif.org/ver10/schema\">rtsp://{snapshot_host}:{port}{path}</tt:Uri></tdt:MediaUri></tdt:GetStreamUriResponse>"
            ),
        );
    }
    fault(stream, "ter:Action ActionNotSupported")
}

/// happy path：一次跑完服务定位 → 档位 → 抓拍口认证学习，台账几把键全部填对。
#[test]
fn detect_fills_the_ledger_keys_a_camera_actively_serves() {
    let (port, log, _count) = start_camera("127.0.0.1", "weigh123");
    let got = onvif::detect("127.0.0.1", Some(port), Some(USER), Some("weigh123"), None)
        .unwrap_or_else(|e| panic!("探测失败：{}", e.msg()));

    let c = &got.config;
    assert_eq!(c.get("host").map(String::as_str), Some("127.0.0.1"));
    assert_eq!(c.get("port").map(String::as_str), Some(port.to_string().as_str()));
    assert_eq!(c.get("snapshotUrl").map(String::as_str), Some("/tmp/snapshot.jpg?profile=1"), "{c:?}");
    assert_eq!(c.get("previewUrl").map(String::as_str), Some("/tmp/snapshot.jpg?profile=2"), "{c:?}");
    assert_eq!(c.get("rtspUrl").map(String::as_str), Some("/live/ch02"), "{c:?}");
    assert_eq!(c.get("rtspMainUrl").map(String::as_str), Some("/live/ch01"), "{c:?}");
    assert_eq!(c.get("rtspPort").map(String::as_str), Some(port.to_string().as_str()));
    // 抓拍口的认证方式是**学来的**（假机只认 Digest，且独立验签），不是照 SOAP 那层猜的
    assert_eq!(c.get("auth").map(String::as_str), Some("digest"), "{c:?}");
    assert_eq!(c.get("user").map(String::as_str), Some(USER));
    assert_eq!(c.get("onvifPath").map(String::as_str), Some("/onvif/device_service"));

    // 结论里带着选中的档名与型号，现场看得见"探的是哪一档"；口令不许出现在结论里
    assert!(got.message.contains("main-stream") && got.message.contains("sub-stream"), "{}", got.message);
    assert!(got.message.contains("LB-4200"), "{}", got.message);
    assert!(got.message.contains("已实测拉通（H.264）"), "拉流这条也得是量出来的：{}", got.message);
    assert!(!got.message.contains("weigh123"), "口令不许出现在结论里：{}", got.message);

    // 回填的键必须能被抓拍与预览通道直接吃下（同一把尺子，不是测试自己造的）
    let json = serde_json::to_string(c).unwrap();
    let target = camera::target_from_config(1, "cam9", &json, None).expect("抓拍端点拼不出来");
    assert_eq!(
        (target.host.as_str(), target.port, target.path.as_str()),
        ("127.0.0.1", port, "/tmp/snapshot.jpg?profile=1")
    );
    assert_eq!(target.auth, camera::AuthKind::Digest);
    let preview = camera::preview_target_from_config(1, "cam9", &json, None).expect("预览端点拼不出来");
    assert_eq!(preview.path, "/tmp/snapshot.jpg?profile=2");
    assert_eq!(
        banghe_lib::camera_stream::rtsp_path_from_url(c.get("rtspUrl").unwrap(), "cam9").unwrap(),
        "/live/ch02"
    );

    // 只走设备自报的两条服务路径，没去撞候选表里那两条兜底
    let seen = seen_of(&log);
    for p in &seen {
        assert!(
            p == "POST /onvif/device_service"
                || p == "POST /onvif/media_service"
                || p.starts_with("GET /tmp/snapshot")
                || p.starts_with("DESCRIBE rtsp://127.0.0.1:"),
            "撞了不该撞的路径：{p}（全部：{seen:?}）"
        );
    }
    assert!(seen.iter().any(|p| p.starts_with("GET /tmp/snapshot")), "没实抓一次：{seen:?}");
    // 「已探到 RTSP 实时流」不许只是转述 GetStreamUri 的回值：这条 DESCRIBE 就是那句结论的出处
    assert!(
        seen.iter().any(|p| p.starts_with("DESCRIBE rtsp://")),
        "没实测拉流就往台账里写实时流地址：{seen:?}"
    );
    // 往返必须是**最小集**：device 两趟（认机器 + 定位服务；`GetServices` 给了 media 就
    // 不再撞 `GetCapabilities`）、media 五趟（档位 + 主档抓拍 + 主档拉流 + 子档抓拍 + 子档拉流）、
    // 抓拍口两趟（匿名拿质询 + 带应答取图）、拉流口一趟（DESCRIBE 验地址）。
    // 多出来的每一趟都是磅房机上真实的等待。
    assert_eq!(seen.len(), 10, "往返次数不是最小集：{seen:?}");
    assert_eq!(
        seen.iter().filter(|p| **p == "POST /onvif/device_service").count(),
        2,
        "服务定位多撞了一趟：{seen:?}"
    );
}

/// TP-LINK 枪球联动这类机型：ONVIF 通、Profile 也有，但 GetSnapshotUri 不给抓图地址。
/// 抓拍与实时画面是两条独立通道：探测必须继续取下 GetStreamUri 让实时画面能用，
/// 并说清抓拍改走 RTSP 取帧；不能整趟报「没能自动检测」，也不能替设备编一个认证方式。
#[test]
fn missing_snapshot_uri_still_brings_rtsp_and_falls_back_to_frame_capture() {
    let (port, _log, _count) = start_camera_with("127.0.0.1", "weigh123", false);
    let got = onvif::detect("127.0.0.1", Some(port), Some(USER), Some("weigh123"), None)
        .unwrap_or_else(|e| panic!("抓图缺席不该让整趟探测失败：{}", e.msg()));

    let c = &got.config;
    assert_eq!(c.get("host").map(String::as_str), Some("127.0.0.1"));
    assert_eq!(c.get("rtspUrl").map(String::as_str), Some("/live/ch02"), "{c:?}");
    assert_eq!(c.get("rtspMainUrl").map(String::as_str), Some("/live/ch01"), "{c:?}");
    assert_eq!(c.get("rtspPort").map(String::as_str), Some(port.to_string().as_str()));
    assert_eq!(c.get("user").map(String::as_str), Some(USER));
    assert!(!c.contains_key("snapshotUrl"), "没探到抓图路径就不该编一个：{c:?}");
    assert!(!c.contains_key("auth"), "这趟没发过任何 HTTP 抓图请求，不该替设备断言认证方式：{c:?}");
    assert!(
        got.message.contains("已实测拉通 RTSP 实时流") && got.message.contains("改从 RTSP 取帧"),
        "结论要说清抓拍这条路的去向，别让现场去手填一个根本不存在的抓图端点：{}",
        got.message
    );
    assert!(!got.message.contains("weigh123"), "口令不许出现在结论里：{}", got.message);

    // 回填的 RTSP 键能被实时画面通道直接吃下
    assert_eq!(
        banghe_lib::camera_stream::rtsp_path_from_url(c.get("rtspUrl").unwrap(), "cam9").unwrap(),
        "/live/ch02"
    );
}

/// ONVIF 报得出地址、实测却拉不通（554 那道口不理人）：
/// **没有抓图可退的那台机不许报检测成功**——绿框写一句"已探到实时流"，现场保存完只得到
/// 一块黑的实时画面；红框带上量出来的原因才是能照着做的下一步。
/// 抓拍通的那台仍是部分成功：绿框说的是抓拍实测，拉流那条以短句附在后面。
#[test]
fn an_unreachable_rtsp_stream_is_reported_not_claimed() {
    let (port, _log, _count) = start_camera_with_rtsp("127.0.0.1", "weigh123", false, None);
    let err = onvif::detect("127.0.0.1", Some(port), Some(USER), Some("weigh123"), None)
        .expect_err("拉不通的实时流不该算检测成功");
    assert!(err.msg().contains("拉不通"), "{}", err.msg());

    let (p2, _log2, _c2) = start_camera_with_rtsp("127.0.0.1", "weigh123", true, None);
    let got = onvif::detect("127.0.0.1", Some(p2), Some(USER), Some("weigh123"), None)
        .unwrap_or_else(|e| panic!("抓拍实测通过了，整趟不该报失败：{}", e.msg()));
    assert!(got.message.contains("已实测出图"), "{}", got.message);
    assert!(got.message.contains("拉不通"), "拉流失败不能瞒着现场：{}", got.message);
}

/// 现场那台 TP-LINK 主码流是 H.265：ONVIF 实测 DESCRIBE 认得出这条轨，结论也该写明编码。
#[test]
fn h265_main_stream_is_detected_and_named() {
    let (port, _log, _count) = start_camera_with_rtsp("127.0.0.1", "weigh123", true, Some(SDP_H265));
    let got = onvif::detect("127.0.0.1", Some(port), Some(USER), Some("weigh123"), None)
        .unwrap_or_else(|e| panic!("H.265 现在也能拉通了：{}", e.msg()));
    assert!(got.message.contains("已实测拉通（H.265）"), "{}", got.message);
    assert_eq!(got.config.get("rtspUrl").map(String::as_str), Some("/live/ch02"));
}

/// 设备把抓拍与拉流地址报成**别的 host**（`169.254.1.1`——借应用跳内网的形状）：
/// 台账里留下的必须仍是用户填的那一台，且结论要说破这件事。
/// 这条同时是 SSRF 的实证：假机只监听回环，若客户端真按自报值去连 169.254.1.1，
/// 连接根本建不起来，探测会以"连不上"结束而不是成功回填。
#[test]
fn a_self_reported_foreign_host_never_reaches_the_ledger() {
    let (port, log, _count) = start_camera("169.254.1.1", "weigh123");
    let got = onvif::detect("127.0.0.1", Some(port), Some(USER), Some("weigh123"), None)
        .unwrap_or_else(|e| panic!("按台账 host 访问应当成功，实际：{}", e.msg()));

    let c = &got.config;
    assert_eq!(c.get("host").map(String::as_str), Some("127.0.0.1"), "{c:?}");
    assert_eq!(c.get("snapshotUrl").map(String::as_str), Some("/tmp/snapshot.jpg?profile=1"));
    assert_eq!(c.get("rtspUrl").map(String::as_str), Some("/live/ch02"));
    // 自报的那个 host 一个字都不许留在配置里
    let joined = c.values().cloned().collect::<Vec<_>>().join("|");
    assert!(!joined.contains("169.254.1.1"), "自报 host 漏进配置：{joined}");
    // 但这件事要对现场说破，不能悄悄换
    assert!(got.message.contains("已按台账地址访问"), "{}", got.message);

    let json = serde_json::to_string(c).unwrap();
    let target = camera::target_from_config(1, "cam9", &json, None).expect("抓拍端点拼不出来");
    assert_eq!(target.host, "127.0.0.1");
    assert!(!seen_of(&log).is_empty(), "假摄像机一条请求都没收到");
}

/// 口令错 → **只撞一次**。继续换端口、换服务路径会把账号锁死（约 7 次锁 30 分钟）。
#[test]
fn a_wrong_password_stops_after_one_request() {
    let (port, log, count) = start_camera("127.0.0.1", "right-password");
    let err = onvif::detect("127.0.0.1", Some(port), Some(USER), Some("wrong-password"), None)
        .expect_err("口令错不该探测成功");
    assert!(err.msg().contains("拒绝登录"), "{}", err.msg());
    let seen = seen_of(&log);
    assert_eq!(seen.len(), 1, "认证被拒之后还在继续撞：{seen:?}");
    assert_eq!(count.load(Ordering::SeqCst), 1);
}

/// 台账没填口令时不拼 WS-Security 头：设备侧判成认证失败，而不是把探测挂住。
#[test]
fn anonymous_probe_is_refused_not_hung() {
    let (port, log, _count) = start_camera("127.0.0.1", "weigh123");
    let err = onvif::detect("127.0.0.1", Some(port), None, None, None).expect_err("这台机必须有口令");
    assert!(err.msg().contains("拒绝登录"), "{}", err.msg());
    assert_eq!(seen_of(&log).len(), 1, "匿名也只许撞一次");
}

// ============================================================ 一键添加：不问协议的兜底链

/// 一台**只支持海康 ISAPI、ONVIF 直接 404** 的假摄像机（现场大量海康没开 ONVIF 就是这个形状）。
/// 回的是 `<Model>` 这种海康 ISAPI 的实际字段名，主码流走 Digest。
fn start_hik_only(password: &str) -> (u16, Arc<Mutex<Vec<String>>>) {
    let listener = Arc::new(TcpListener::bind("127.0.0.1:0").expect("回环监听起不来"));
    let port = listener.local_addr().unwrap().port();
    let log: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let pwd = password.to_string();
    let (tlog, tlistener) = (Arc::clone(&log), Arc::clone(&listener));
    std::thread::spawn(move || loop {
        let (mut stream, _peer) = match tlistener.accept() {
            Ok(v) => v,
            Err(_) => return,
        };
        let Some((method, path, _body, headers)) = read_request(&mut stream) else { continue };
        tlog.lock().unwrap().push(format!("{method} {path}"));
        // ONVIF 没开：任何 /onvif 路径都是 404，且不带认证质询
        if path.starts_with("/onvif") {
            write_response(&mut stream, 404, "Not Found", &[], b"gone");
            continue;
        }
        let want_xml = path == "/ISAPI/System/deviceInfo";
        if !want_xml && !path.starts_with("/ISAPI/Streaming/channels/101/picture") {
            write_response(&mut stream, 404, "Not Found", &[], b"gone");
            continue;
        }
        let auth = headers.iter().find(|(k, _)| k == "authorization").map(|(_, v)| v.clone());
        let ok = match auth {
            Some(a) => digest_ok(&a, &method, &path, &pwd),
            None => false,
        };
        if !ok {
            write_response(
                &mut stream,
                401,
                "Unauthorized",
                &[(
                    "WWW-Authenticate",
                    format!("Digest realm=\"{REALM}\", qop=\"auth\", nonce=\"{NONCE}\", opaque=\"{OPAQUE}\""),
                )],
                b"nope",
            );
            continue;
        }
        if want_xml {
            let xml = "<ISAPIResponse xmlns=\"http://www.isapi.org/ver20/XMLSchema\">\
                       <deviceName>磅房入口</deviceName><model>DS-2CD3T46WD</model>\
                       <serialNumber>HI0001</serialNumber></ISAPIResponse>";
            write_response(
                &mut stream,
                200,
                "OK",
                &[("Content-Type", "application/xml; charset=UTF-8".to_string())],
                xml.as_bytes(),
            );
        } else {
            write_response(&mut stream, 200, "OK", &[("Content-Type", "image/jpeg".to_string())], &fake_jpeg());
        }
    });
    (port, log)
}

/// 现场最常见的情况：海康机没开 ONVIF。一键添加**不该问用户"你要用哪种协议"**，
/// 而是自己退到海康那条私有探测，并把探到的驱动名回给界面写台账。
#[test]
fn the_chain_falls_back_to_hikvision_when_onvif_is_off() {
    let (port, log) = start_hik_only("weigh123");
    let got = camera::detect_any("127.0.0.1", Some(port), Some(USER), Some("weigh123"), None)
        .unwrap_or_else(|e| panic!("该退到海康那条路，实际：{e}"));
    assert_eq!(got.driver, "hikvision_isapi");
    let c = &got.config;
    assert_eq!(c.get("snapshotUrl").map(String::as_str), Some("/ISAPI/Streaming/channels/101/picture"));
    assert_eq!(c.get("auth").map(String::as_str), Some("digest"), "{c:?}");
    // 结论里带着实测出图这件事（"检测通过"不说明任何事，"抓到一张多大的图"才说明）
    assert!(got.message.contains("已实测出图"), "{}", got.message);
    assert!(got.message.contains("DS-2CD3T46WD"), "{}", got.message);
    assert!(!got.message.contains("weigh123"), "口令不许出现在结论里：{}", got.message);
    let seen = seen_of(&log);
    assert!(seen.iter().any(|p| p.starts_with("GET /ISAPI/System/deviceInfo")), "{seen:?}");
    assert!(seen.iter().any(|p| p.starts_with("GET /ISAPI/Streaming/channels/101/picture")), "没实测主码流：{seen:?}");
}

/// 两条都通的时候**必须选 ONVIF**：那是设备自己声明的端点，比按海康固定形状猜更准，
/// 也让同一份配置在大华/宇视这些机型上长得一样。选错的话现场换品牌就又得重配一遍。
#[test]
fn the_chain_prefers_onvif_when_both_work() {
    let (port, _log, _count) = start_camera("127.0.0.1", "weigh123");
    let got = camera::detect_any("127.0.0.1", Some(port), Some(USER), Some("weigh123"), None)
        .unwrap_or_else(|e| panic!("ONVIF 通的时候不该退到别的：{e}"));
    assert_eq!(got.driver, "onvif");
    assert!(got.config.get("snapshotUrl").unwrap().starts_with("/tmp/snapshot"), "{:?}", got.config);
}

/// 两条都不通时，回话里**两句都要留**：只回最后一条会把"没开 ONVIF 且不是海康"
/// 说成"设备坏了"，现场照着换设备，其实只是没开一个开关。
#[test]
fn both_failed_keeps_each_reason() {
    let (port, _log) = start_hik_only("right-password");
    let err = camera::detect_any("127.0.0.1", Some(port), Some(USER), Some("wrong-password"), None)
        .expect_err("两条都不通不该报成功");
    assert!(err.contains("ONVIF"), "{err}");
    assert!(err.contains("海康 ISAPI"), "{err}");
}

// ============================================================ 400 + SOAP Fault 的归类

/// 一台「拒绝请求时回 HTTP 400 + SOAP Envelope Fault」的假机（实测 TP-LINK 这类就这么回，
/// 而不是 401）。`reason` 决定 Fault 文本，`status` 决定状态码（400/415/500 同一条判定分支）。
fn start_onvif_400(reason: &str, status: u16) -> (u16, Arc<Mutex<Vec<String>>>) {
    let listener = Arc::new(TcpListener::bind("127.0.0.1:0").expect("回环监听起不来"));
    let port = listener.local_addr().unwrap().port();
    let log: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let fault = reason.to_string();
    let (tlog, tlistener) = (Arc::clone(&log), Arc::clone(&listener));
    std::thread::spawn(move || loop {
        let (mut stream, _peer) = match tlistener.accept() {
            Ok(v) => v,
            Err(_) => return,
        };
        let Some((method, path, _body, _headers)) = read_request(&mut stream) else { continue };
        tlog.lock().unwrap().push(format!("{method} {path}"));
        // 任何 /onvif 请求都回 400 + 带 onvif 命名空间的 SOAP Fault（不是 401、不是裸 404）
        let text = format!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<s:Envelope xmlns:s=\"http://www.w3.org/2003/05/soap-envelope\" xmlns:tds=\"http://www.onvif.org/ver10/device/wsdl\"><s:Body><s:Fault><s:Reason><s:Text xml:lang=\"en\">{fault}</s:Text></s:Reason></s:Fault></s:Body></s:Envelope>"
        );
        write_response(
            &mut stream,
            status,
            "Bad Request",
            &[("Content-Type", "application/soap+xml; charset=utf-8".to_string())],
            text.as_bytes(),
        );
    });
    (port, log)
}

/// 400 + 认证类 Fault（NotMatch/Authentication）→ 必须归成「拒绝登录」并**当场只撞一次**，
/// 不能再换路径/端口继续戳（账号会被锁）。这条正是把"密码其实填错"从"没找到摄像机"里救出来。
#[test]
fn http_400_with_auth_soap_fault_is_classified_as_rejected_login() {
    let (port, log) = start_onvif_400("ter:Action Failed Check Authentication NotMatch", 400);
    let err = onvif::detect("127.0.0.1", Some(port), Some(USER), Some("whatever"), None)
        .expect_err("400+认证 Fault 不该探测成功");
    let msg = err.msg();
    assert!(msg.contains("拒绝登录"), "该说成口令被拒，而不是『没找到/ONVIF 没开』：{msg}");
    assert!(!msg.contains("不是图像数据"), "不该按裸状态码误判：{msg}");
    assert!(!msg.contains("whatever"), "口令不许出现在结论里：{msg}");
    // 认证被拒即判死：只发了一条请求就收手（换路径继续撞会把账号锁掉）
    assert_eq!(seen_of(&log).len(), 1, "认证被拒后还在继续撞：{:?}", seen_of(&log));
}

/// 400 + 非认证类 Fault（ActionNotSupported）→ 说清「这台机是 ONVIF，只是拒了这个动作」，
/// 既不是"没找到摄像机"，也不谎报成"口令错"。
#[test]
fn http_400_with_non_auth_soap_fault_says_it_is_onvif_but_rejected() {
    let (port, _log) = start_onvif_400("ter:Action ActionNotSupported", 400);
    let err = onvif::detect("127.0.0.1", Some(port), Some(USER), Some("whatever"), None)
        .expect_err("400+不支持该动作 不该探测成功");
    let msg = err.msg();
    assert!(msg.contains("是 ONVIF 设备"), "该点明它在跑 ONVIF：{msg}");
    assert!(msg.contains("拒绝"), "{msg}");
    assert!(!msg.contains("不是图像数据"), "不该按裸状态码误判：{msg}");
}

/// 502/500 这类带 SOAP Envelope 的拒绝同样按 Envelope 归类，不被状态码盖过。
#[test]
fn http_500_with_soap_envelope_is_not_reported_as_unreachable() {
    let (port, _log) = start_onvif_400("ter:Action Failed", 500);
    let err = onvif::detect("127.0.0.1", Some(port), Some(USER), Some("whatever"), None)
        .expect_err("500+Fault 不该探测成功");
    assert!(err.msg().contains("ONVIF"), "{}", err.msg());
}
