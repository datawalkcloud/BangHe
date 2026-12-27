//! ③′ 工作台「过磅画面」的第二条通道：Rust 拉 RTSP/H.264 或 H.265 → 软解 → 一帧一张 JPEG 推给界面。
//!
//! 为什么不是"一秒 HTTP 抓一张图"（这一版先前正是那么写的）：
//!  1. 抓图端点出的是**主码流**整图（现场那台是 2560×1440、几百 KB），一秒一张等于让摄像机
//!     每秒重做一次整图编码，也把磅房那条网线当视频线用；
//!  2. 它是"截图"不是"视频"。磅员要判的是压边、不上全磅、中途换货、车厢夹带——都是**动作**，
//!     一秒一跳看不出来；
//!  3. 每帧一次 TCP 连接 + Digest 两趟往返，握手开销比像素还多。
//!
//! 现在这条路：一台机**一条** RTSP/TCP 会话，按 SDP 里实际给的视频轨选 H.264（openh264）或
//! H.265（rusty_h265，纯 Rust 零 C/FFI）软解成 YUV，再压一张 JPEG 推屏。子码流省带宽，
//! 主码流（如 TP-LINK 枪球联动的 `/stream1`，2880×1624 HEVC）也看得了；大画面在 YUV 域
//! 按 2×2 平均缩到长边 ≤1440 再压 JPEG，避免 IPC 与 Pure-Rust 编码把 15fps 拖成幻灯片。
//!
//! 为什么不把码流直接丢给 WebView：WebView2 播 RTSP 要引 ffmpeg 或厂商 SDK，而
//! `<video>`/WebCodecs 吃的是 fMP4，得再加一条容器封装与时序工程。Rust 解 + JPEG 上屏
//! 复用的是本项目已经验过的三样东西（Digest 认证、JPEG、事件推送），不新增运行时 exe/dll。
//!
//! 三条边界与抓拍同源，一条都不松：
//!  1. **只降级不报错**：连不上、401、不是 H.264/H.265、等不到关键帧——都在这一格里回一句人话
//!     （04 §4.2、H6），不弹框、不拦称重与结算；
//!  2. **不落库、不刷台账**：预览帧没有 `weigh_order` 可挂，落库既无处归类也白占磁盘配额；
//!     一秒十来帧去刷 `last_ok_at`/`updated_at` 更会把台账的"最近变更"刷成噪音。
//!     画面里是农户人像与车牌：只在本机内存与本机 IPC 里过一遍，不外传、不上传云端；
//!     通不通的权威结论仍由设备中心联机测试与过磅抓拍回写；
//!  3. **端点只从台账来**：`rtsp://` 地址与口令一律由 `device_config` 拼（见 [`rtsp_target`]），
//!     前端只能给一个 `code`——否则任何人都能借这个应用去访问内网任意地址。

use std::collections::{HashMap, VecDeque};
use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{command, AppHandle, Emitter, Manager};

use crate::camera::{self, DigestChallenge, HttpHead};

/// 帧事件名。载荷 [`CameraFrame`]：一帧 JPEG 的 dataURL + 尺寸与序号。
pub const CAMERA_FRAME_EVENT: &str = "device://camera-frame";
/// 状态事件名。**只在看得见的问题变了时**发一次（连上 / 掉了 / 换阶段 / 报错），载荷 [`StreamStatus`]。
/// 一秒十来帧的流量不走它，避免把 IPC 挤满。
pub const CAMERA_STATUS_EVENT: &str = "device://camera-status";

/// 状态机的四个阶段。前端按这个出中文，不在这里堆文案。
pub const PHASE_CONNECTING: &str = "connecting";
pub const PHASE_KEYFRAME: &str = "waiting-keyframe";
pub const PHASE_STREAMING: &str = "streaming";
pub const PHASE_ERROR: &str = "error";

/// RTSP 默认端口（RFC 2326 §2）。
const RTSP_DEFAULT_PORT: u16 = 554;
/// 一次握手（DESCRIBE/SETUP/PLAY 每一趟）最多等多久。
const HANDSHAKE_GAP: Duration = Duration::from_secs(3);
/// 收包节奏：500 ms 醒一次，好及时看停止位与保活钟。
/// 太短是白转 CPU，太长会让"界面已经关了"到几秒后才被线程发现。
const POLL_GAP: Duration = Duration::from_millis(500);
/// 摄像机侧会话超时通常 60 秒；空闲到点就自己发一趟保活（GET_PARAMETER/OPTIONS）。
const KEEPALIVE_GAP: Duration = Duration::from_secs(20);
/// 播起来之后连续这么多秒没出一帧，就当你偷偷掉了重连一次。
/// 子码流 I 帧间隔 50（≈5 秒），所以这个值必须明显大于一个 GOP，否则每次都在等关键帧路上被打断。
const FRAME_STARVE: Duration = Duration::from_secs(15);
/// 一趟失败后的重连间隔（连续失败会退到 RETRY_MAX）。
const RETRY_GAP: Duration = Duration::from_secs(2);
const RETRY_MAX: Duration = Duration::from_secs(15);
/// 一次读最多搬这么多字节。768×432 的一帧约 30 KB，分片到达时这里就是"一趟能攒多少"。
const READ_CHUNK: usize = 64 * 1024;
/// 收包缓冲上限：超过它还没凑出一条消息，说明对端回的不是 RTSP。
const MAX_BUF_BYTES: usize = 4 * 1024 * 1024;
/// 单个 NAL / 单个访问单元的字节上限。坏流不许把内存吃掉。
const MAX_AU_BYTES: usize = 4 * 1024 * 1024;
/// 预览 JPEG 质量。<90 时 jpeg-encoder 自动用 4:2:0 采样，一帧约 40–70 KB。
const JPEG_QUALITY: u8 = 82;
/// H.265 主码流可能到 2880×1624（约 4.7 M 像素）。在 YUV 域按 2 的整数倍 box 平均缩到
/// 长边不超过这个值再压 JPEG：清晰度仍是 640×360 子码流的四倍，IPC 一帧却只有 ~80 KB。
const HEVC_PREVIEW_MAX_EDGE: usize = 1440;
/// HEVC 解码器的最大画面像素数（4096×2304，与 Windows 自带 H.265 MFT 的上限对齐）。
/// 防止恶意 SPS 声明超大尺寸把磅房机器内存吃满（rusty_h265 默认按 level 6.2 放开到 16888²）。
const HEVC_MAX_LUMA_SAMPLES: u64 = 4096 * 2304;

// ============================================================ 台账 → RTSP 端点

/// 台账配置文本 → RTSP 端点。给拿不到 `LiveRow`（它绑在数据库那一行上）的调用方用：
/// 过磅抓拍的兜底半边、自检，以及离线契约测试都从这里进，端点口径只有一处。
pub fn rtsp_target_for(
    code: &str,
    config_json: &str,
    secret_json: Option<&str>,
) -> Result<RtspTarget, String> {
    rtsp_target(&camera::LiveRow {
        code: code.to_string(),
        config_json: config_json.to_string(),
        secret_json: secret_json.map(str::to_string),
    })
}

/// 一路预览的完整寻址。**只能**由台账拼出来（[`rtsp_target`]），前端给不了 URL。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RtspTarget {
    pub code: String,
    pub host: String,
    pub port: u16,
    /// 不含 host 的路径，如 `/Streaming/Channels/102`（可以带查询串）
    pub path: String,
    pub user: Option<String>,
    pub password: Option<String>,
}

impl RtspTarget {
    /// 请求行与会话 URI 都用绝对地址：RTSP 的 Digest 必须按**完整 URI** 签，
    /// 少一段就会算出对不上的 response（真机实测：同一条请求换 URI 写法，401 立刻回来）。
    pub fn uri(&self) -> String {
        format!("rtsp://{}:{}{}", self.host, self.port, self.path)
    }
}

/// 从台账那一行拼 RTSP 端点。
///
/// host / 口令 / 路径字符这三件事用的还是 `camera` 里那批公共零件
/// （[`camera::split_host_port`]、[`camera::credentials`]、[`camera::checked_path`]），
/// 但**不再要求先配好 HTTP 抓图路径**：TP-LINK 这类机没有 HTTP 抓图端点，
/// 旧写法从已校验的 `SnapshotTarget` 抄 host，等于把实时画面判死在一条它用不着的前置上。
///
/// 推导规则（海康现场最常见，所以让它零配置就能跑）：
///  - 台账填了 `rtspUrl` → 用它（可以整条 `rtsp://host:554/...`，也可以只写 `/Streaming/Channels/102`）；
///  - 否则从 `previewUrl`（再退到 `snapshotUrl`）里的 `channels/<数字>` 推 `/Streaming/Channels/<数字>`；
///  - 推不出来（大华/TP-LINK 那类）→ 明确要人填 `rtspUrl`，不猜。
pub(crate) fn rtsp_target(row: &camera::LiveRow) -> Result<RtspTarget, String> {
    let code = row.code.as_str();
    let cfg: serde_json::Value = serde_json::from_str(&row.config_json)
        .map_err(|_| format!("摄像机「{code}」的配置不是合法 JSON，无法拼 RTSP 地址"))?;

    // 地址那一段照抓拍同一条路走：`host` 里带 :80 与另填 port 的冲突、非法字符、0 端口
    // 都在那里判掉。RTSP 用不着 HTTP 端口，所以只取切出来的 host。
    let host_raw = camera::text(&cfg, &["host", "ip", "address"]).unwrap_or_default();
    let (host, _) = camera::split_host_port(&host_raw, &cfg, code)?;
    let (user, password) = camera::credentials(&cfg, row.secret_json.as_deref());

    let port = match camera::text(&cfg, &["rtspPort", "rtsp_port"]) {
        Some(raw) => raw.parse::<u16>().map_err(|_| {
            format!("摄像机「{code}」的 RTSP 端口「{raw}」不是 1–65535 的整数")
        })?,
        None => RTSP_DEFAULT_PORT,
    };
    if port == 0 {
        return Err(format!("摄像机「{code}」的 RTSP 端口不能为 0"));
    }

    let path = match camera::text(&cfg, &["rtspUrl", "rtsp_url"]) {
        Some(raw) => rtsp_path_from_url(&raw, code)?,
        None => {
            // 没填 rtspUrl 才去抄 HTTP 那两条路径里的通道号；整条 URL 的写法先切成纯路径。
            // 键位口径必须跟 `camera::target_from_config` 那批别名一致（ONVIF 回填用 snapshotUrl，
            // 手填的老台账里还有 url / path 两种写法），否则同一份配置抓拍能用、预览说没地址。
            let http = ["previewUrl", "preview_url", "snapshotUrl", "snapshot_url", "url", "path"]
                .iter()
                .find_map(|k| camera::text(&cfg, &[k]))
                .map(|raw| camera::split_url_value(&raw.to_ascii_lowercase(), &raw).1)
                .unwrap_or_default();
            derive_rtsp_path(&http, code)?
        }
    };
    // 双镜头机（枪球联动）在这里落到选定那颗镜头；没填 rtspChannel 的原样通过。
    let path = apply_lens_channel(&path, &cfg, code)?;

    Ok(RtspTarget {
        code: code.to_string(),
        host,
        port,
        path,
        user,
        password,
    })
}

/// `rtspUrl` 的两种写法都收：整条 URL（丢掉协议与 host，因为 host 只认台账那个）或纯路径。
///
/// 公开是为了能被契约测试钉住：这段决定"往哪个路径发请求"，而整条 RTSP 通道在本机编不了，
/// 离线钉它是唯一的验证手段。
pub fn rtsp_path_from_url(raw: &str, code: &str) -> Result<String, String> {
    let raw = raw.trim();
    let lower = raw.to_ascii_lowercase();
    let rest = match lower.strip_prefix("rtsp://") {
        Some(_) => {
            // 小写副本只用来认协议，路径要从原文切：RTSP 路径区分大小写，
            // `/Streaming/Channels/102` 被写成小写后现场就是一条 404。
            let url = &raw["rtsp://".len()..];
            if url.contains('@') {
                return Err(format!(
                    "摄像机「{code}」的 RTSP 地址里不要带用户名口令：口令只放在登录口令那一栏"
                ));
            }
            // 只取 path 段；host 以台账为准，绝不照着这里填的地址去连（那是 SSRF 的入口）
            match url.find('/') {
                Some(i) => url[i..].to_string(),
                None => String::new(),
            }
        }
        None if lower.contains("://") => {
            return Err(format!("摄像机「{code}」的 RTSP 地址只支持 rtsp:// 前缀"))
        }
        None => raw.to_string(),
    };
    if rest.is_empty() {
        return Err(format!(
            "摄像机「{code}」的 RTSP 地址只有主机名没有路径：填成 rtsp://主机:554/Streaming/Channels/102 或直接 /Streaming/Channels/102"
        ));
    }
    camera::checked_path(&rest, code, "RTSP 路径")
}

/// 从 HTTP 抓图/预览路径推 RTSP 轨道路径（海康 ISAPI `/ISAPI/Streaming/channels/102/picture` → `/Streaming/Channels/102`）。
///
/// 与 [`rtsp_path_from_url`] 同理公开：它决定预览往哪儿发请求，只能离线钉。
pub fn derive_rtsp_path(snapshot_path: &str, code: &str) -> Result<String, String> {
    let digits = after_marker(snapshot_path, "channels/");
    if let Some(n) = digits {
        return Ok(format!("/Streaming/Channels/{n}"));
    }
    if snapshot_path.starts_with("/Streaming/") {
        return camera::checked_path(snapshot_path, code, "RTSP 路径");
    }
    Err(format!(
        "摄像机「{code}」认不出该怎么拉流：请在台账里填「RTSP 地址」（海康形如 /Streaming/Channels/102，大华形如 /cam/realmonitor?channel=1&subtype=1）"
    ))
}

/// 双镜头（枪球联动）机型：第二颗镜头不另发 ONVIF profile，厂商是在同一条码流路径上
/// 挂 `&channel=2` 选镜头（TP-LINK 实测：`/stream1&channel=2` 球机高清、`/stream2&channel=2` 球机子码流）。
/// 台账填了 `rtspChannel`（别名 `rtsp_channel`）就把镜头号拼到最终拉流路径末尾；
/// 路径里已经带 `channel=` 的以手填为准，不重复拼。
/// 预览、过磅抓拍（无 HTTP 抓图端点时走 RTSP 取帧）、联机测试都从 [`rtsp_target`] 出，
/// 这里拼一次全链路生效；公开是为了能被契约测试钉住。
pub fn apply_lens_channel(path: &str, cfg: &serde_json::Value, code: &str) -> Result<String, String> {
    let raw = match camera::text(cfg, &["rtspChannel", "rtsp_channel"]) {
        Some(v) if !v.trim().is_empty() => v.trim().to_string(),
        _ => return Ok(path.to_string()),
    };
    let n: u32 = raw.parse().map_err(|_| {
        format!("摄像机「{code}」的镜头通道「{raw}」不是正整数：双镜头机填 2，普通机留空")
    })?;
    if n == 0 || n > 64 {
        return Err(format!("摄像机「{code}」的镜头通道要在 1–64 之间（当前 {n}）"));
    }
    if path.to_ascii_lowercase().contains("channel=") {
        return Ok(path.to_string());
    }
    Ok(format!("{path}&channel={n}"))
}

/// `marker` 后面紧跟的那一串十进制数字（没有就 `None`）。
fn after_marker<'a>(s: &'a str, marker: &str) -> Option<&'a str> {
    let i = s.to_ascii_lowercase().find(marker)? + marker.len();
    let rest = s.get(i..)?;
    let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
    let digits = &rest[..end];
    (!digits.is_empty()).then_some(digits)
}

// ============================================================ RTSP 报文（纯函数）

/// 一条 RTSP 请求的字节。纯函数，所以方法、URI、CSeq、Session、认证头都能离线钉死。
/// 版本用 1.0：RTSP/1.1 没有实现上的好处，而部分固件只按 1.0 解析请求行。
pub fn rtsp_request(
    method: &str,
    uri: &str,
    cseq: u32,
    session: Option<&str>,
    authorization: Option<&str>,
    extra: &[(&str, &str)],
) -> Vec<u8> {
    let mut lines = vec![
        format!("{method} {uri} RTSP/1.0"),
        format!("CSeq: {cseq}"),
    ];
    if let Some(s) = session {
        lines.push(format!("Session: {s}"));
    }
    for (k, v) in extra {
        lines.push(format!("{k}: {v}"));
    }
    if let Some(a) = authorization {
        lines.push(format!("Authorization: {a}"));
    }
    lines.push(format!(
        "User-Agent: banghe/{} (weighbridge-preview)",
        env!("CARGO_PKG_VERSION")
    ));
    let mut buf = lines.join("\r\n").into_bytes();
    buf.extend_from_slice(b"\r\n\r\n");
    buf
}

/// 收流方向上的一条完整消息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RtspMsg {
    /// 一条响应 + 它的 body（SDP 就在里面）。
    Response(HttpHead, Vec<u8>),
    /// `$` 帧：RTP 走偶通道、RTCP 走奇通道（RFC 2326 §10.12）。
    Interleaved { channel: u8, packet: Vec<u8> },
}

/// 从收包缓冲里取**一条**消息；没收全就回 `Ok(None)`（真机分片到达是常态）。
///
/// 顺手吃掉开头那些裸 CRLF：RTSP 的保活就是 `\r\n\r\n` 四个字节，不剥掉会被
/// 当成"看不出协议"而误判成一次掉线。
pub fn next_msg(buf: &mut Vec<u8>) -> Result<Option<RtspMsg>, String> {
    while buf.first().is_some_and(|b| *b == b'\r' || *b == b'\n') {
        buf.remove(0);
    }
    if buf.is_empty() {
        return Ok(None);
    }
    if buf[0] == 0x24 {
        if buf.len() < 4 {
            return Ok(None);
        }
        let channel = buf[1];
        let len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
        if buf.len() < 4 + len {
            return Ok(None);
        }
        // 一次 drain 搬走「4 字节帧头 + 包体」：分两次挪会白挪一遍缓冲
        let packet = buf.drain(..4 + len).skip(4).collect();
        return Ok(Some(RtspMsg::Interleaved { channel, packet }));
    }
    let head_end = match buf.windows(4).position(|w| w == b"\r\n\r\n") {
        Some(i) => i + 4,
        None => {
            if buf.len() > MAX_BUF_BYTES {
                return Err("缓冲涨到 4 MB 还没收到完整的响应头：这台机回的不是标准 RTSP".into());
            }
            return Ok(None);
        }
    };
    // 头已经收齐了才解它：`content_length` 是"这条消息总共多少字节"的唯一依据，
    // 而 body_start 就是这里的 head_end，不用等 body 到齐再算第二遍。
    let head = camera::parse_http_head(&buf[..head_end])?;
    let need = head_end + head.content_length.unwrap_or(0);
    if need > MAX_BUF_BYTES {
        return Err(format!("摄像机声明了一条 {need} 字节的 RTSP 响应，超出可接受范围"));
    }
    if buf.len() < need {
        return Ok(None);
    }
    let body = buf.drain(..need).skip(head_end).collect();
    Ok(Some(RtspMsg::Response(head, body)))
}

/// 从 `Session: 12345678;timeout=60` 里取会话号（分号前那段）。
pub fn session_id(value: &str) -> Option<&str> {
    let v = value.split(';').next()?.trim();
    (!v.is_empty()).then_some(v)
}

/// 从 `Session: 12345678;timeout=60` 里取秒数。
///
/// 只认键叫 `timeout` 的那个参数：`Session` 头后面还会跟别的参数，见数就拿来当超时
/// 会把保活钟算到错误的点上（保活发晚了就是摄像机单方面断会话）。
pub fn session_timeout_secs(value: &str) -> Option<u64> {
    value.split(';').find_map(|p| {
        let (k, v) = p.trim().split_once('=')?;
        k.trim().eq_ignore_ascii_case("timeout")
            .then(|| v.trim().parse::<u64>().ok())
            .flatten()
    })
}

/// 从 `Transport: RTP/AVP/TCP;unicast;interleaved=2-3` 里取这对通道号。
pub fn interleaved_channels(value: &str) -> Option<(u8, u8)> {
    value.split(';').find_map(|p| {
        let p = p.trim();
        let rest = p.strip_prefix("interleaved=")?;
        let (a, b) = rest.split_once('-')?;
        Some((a.trim().parse().ok()?, b.trim().parse().ok()?))
    })
}

// ============================================================ SDP

/// 这条视频轨的编码。两种都走纯软件解码，不需要播放器或外部 dll。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VideoCodec {
    #[default]
    H264,
    H265,
}

impl VideoCodec {
    pub fn name(self) -> &'static str {
        match self {
            VideoCodec::H264 => "H.264",
            VideoCodec::H265 => "H.265",
        }
    }
}

/// 要订的那条视频轨。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct VideoTrack {
    /// SETUP/PLAY 用的完整 URI（相对 control 已按 base 拼好）
    pub uri: String,
    /// 这路视频的 payload type（现场那台是 96，但绝不能写死）
    pub payload_type: u8,
    /// SDP `sprop-parameter-sets` / `sprop-vps,sprop-sps,sprop-pps` 预带的参数集（裸 NAL，不含起始码）
    pub parameter_sets: Vec<Vec<u8>>,
    /// 编码格式：H.264（RFC 6184）或 H.265（RFC 7798）
    pub codec: VideoCodec,
    /// RFC 7798 AP 包里是否带 2 字节 DONL（SDP `sprop-max-don-diff > 0`）
    pub hevc_donl: bool,
}

/// SDP → **第一条可用视频轨**（优先 H.264 子码流，其次 H.265 主码流）。
///
/// 为什么要按媒体段切着找：音频轨也带 `a=control`，整份文本抓最后一个 control
/// 就会订到音频上去（真机这么踩过一次，画面永远等不来帧）。
pub fn video_track(base_uri: &str, sdp: &str) -> Result<VideoTrack, String> {
    let mut session_control: Option<String> = None;
    let mut sections: Vec<(bool, Vec<String>)> = Vec::new();
    for raw in sdp.lines() {
        let line = raw.trim();
        if let Some(rest) = line.strip_prefix("m=") {
            let video = rest
                .split_whitespace()
                .next()
                .is_some_and(|kind| kind.eq_ignore_ascii_case("video"));
            sections.push((video, vec![line.to_string()]));
        } else if sections.is_empty() {
            // 会话级的 `a=control:*` 只出现在第一条 `m=` 之前；进了媒体段之后
            // 这种行一律归那一段，否则轨道地址会被段外的行盖掉。
            if let Some(v) = line.strip_prefix("a=control:") {
                session_control = Some(v.trim().to_string());
            }
        } else if let Some(last) = sections.last_mut() {
            last.1.push(line.to_string());
        }
    }
    let mut rejected: Option<String> = None;
    let mut h265_fallback: Option<VideoTrack> = None;
    for (video, lines) in &sections {
        if !*video {
            continue;
        }
        match video_section(base_uri, session_control.as_deref(), lines) {
            Ok(Some(track)) if track.codec == VideoCodec::H264 => return Ok(track),
            Ok(Some(track)) => {
                // 记住 H.265 轨：同一份 SDP 里若还有 H.264 子码流就优先省带宽那路，
                // 只有 H.265 时才回退用它（主码流高清也能在磅禾里看了）。
                if h265_fallback.is_none() {
                    h265_fallback = Some(track);
                }
            }
            // 这一段不是 H.264/H.265 视频轨：接着找下一段
            Ok(None) => {}
            // 段有问题但原因得留着：没有可用轨道时，报的就是这句，而不是
            // "没有视频轨"——那会把人引到视频参数页上去，而真问题是地址。
            Err(why) => {
                rejected.get_or_insert(why);
            }
        }
    }
    if let Some(track) = h265_fallback {
        return Ok(track);
    }
    Err(rejected.unwrap_or_else(|| {
        "这台机的码流里没有可用的 H.264/H.265 视频轨：预览支持这两种编码，请到摄像机 web 界面确认已启用视频码流".to_string()
    }))
}

fn video_section(
    base_uri: &str,
    session_control: Option<&str>,
    lines: &[String],
) -> Result<Option<VideoTrack>, String> {
    let Some(m) = lines.first().and_then(|l| l.strip_prefix("m=video")) else {
        return Ok(None);
    };
    // m=video <port> <proto> <fmt>…：前两项不是 payload type
    if !m.split_whitespace().skip(2).any(|f| f.parse::<u8>().is_ok()) {
        return Ok(None);
    }
    let mut control: Option<String> = None;
    let mut fmtps: Vec<(u8, String)> = Vec::new();
    let mut h264_pt: Option<u8> = None;
    let mut h265_pt: Option<u8> = None;
    for line in lines.iter().skip(1) {
        if let Some(v) = line.strip_prefix("a=rtpmap:") {
            let Some((pt, encoding)) = v.split_once(' ') else { continue };
            let codec_name = encoding.split('/').next().unwrap_or("").trim();
            let Ok(pt) = pt.trim().parse::<u8>() else { continue };
            if codec_name.eq_ignore_ascii_case("H264") {
                h264_pt = Some(pt);
            } else if codec_name.eq_ignore_ascii_case("H265")
                || codec_name.eq_ignore_ascii_case("HEVC")
            {
                h265_pt = Some(pt);
            }
        } else if let Some(v) = line.strip_prefix("a=fmtp:") {
            if let Some((pt, rest)) = v.split_once(' ') {
                if let Ok(p) = pt.trim().parse::<u8>() {
                    fmtps.push((p, rest.to_string()));
                }
            }
        } else if let Some(v) = line.strip_prefix("a=control:") {
            control = Some(v.trim().to_string());
        }
    }
    let (payload_type, codec) = match (h264_pt, h265_pt) {
        (Some(pt), _) => (pt, VideoCodec::H264),
        (None, Some(pt)) => (pt, VideoCodec::H265),
        (None, None) => return Ok(None),
    };
    let fmtp = fmtps.iter().find(|(p, _)| *p == payload_type).map(|(_, f)| f.as_str()).unwrap_or("");
    let parameter_sets = match codec {
        VideoCodec::H264 => sprop_parameter_sets(fmtp, "sprop-parameter-sets"),
        // RFC 7798 §8.1：VPS/SPS/PPS 分别放在 sprop-vps / sprop-sps / sprop-pps
        VideoCodec::H265 => {
            let mut sets = Vec::new();
            for key in ["sprop-vps", "sprop-sps", "sprop-pps"] {
                sets.extend(sprop_parameter_sets(fmtp, key));
            }
            sets
        }
    };
    let hevc_donl = fmtp
        .split(';')
        .find_map(|kv| match kv.split_once('=') {
            Some((k, v)) if k.trim().eq_ignore_ascii_case("sprop-max-don-diff") => v.trim().parse::<u32>().ok(),
            _ => None,
        })
        .unwrap_or(0)
        > 0;
    let uri = match control.as_deref().or(session_control) {
        Some(c) => join_control(base_uri, c)?,
        None => base_uri.trim_end_matches('/').to_string(),
    };
    Ok(Some(VideoTrack {
        uri,
        payload_type,
        parameter_sets,
        codec,
        hevc_donl,
    }))
}

/// `key=value;...` 里某个以逗号分隔的 base64 参数集列表（H.264 的
/// `sprop-parameter-sets=Z…,aM…`，或 H.265 的 `sprop-vps=…;sprop-sps=…;sprop-pps=…`）→ 裸 NAL。
fn sprop_parameter_sets(fmtp: &str, key: &str) -> Vec<Vec<u8>> {
    fmtp.split(';')
        .find_map(|kv| match kv.split_once('=') {
            Some((k, v)) if k.trim().eq_ignore_ascii_case(key) => Some(v),
            _ => None,
        })
        .map(|v| {
            v.split(',')
                .filter_map(|b64| {
                    let t = b64.trim();
                    (!t.is_empty())
                        .then(|| camera::base64_decode(t))
                        .flatten()
                        .filter(|b| !b.is_empty())
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 把 SDP 的 `a=control` 拼成请求 URI。
///
/// 两条硬规矩：绝对的 `rtsp://` 只准指**同一台机**（否则台账里这台好机器就会被拿去
/// 拉别人的地址），以及任何形式都不准带 `user:pass@`——口令只从台账来，绝不从对端
/// 回的报文里捡。字符校验与 [`camera::checked_path`] 同一把尺子：控制字符能撕开请求行。
pub fn join_control(base_uri: &str, control: &str) -> Result<String, String> {
    let c = control.trim();
    if c.is_empty() {
        return Err("SDP 里的轨道地址是空的".into());
    }
    // RFC 2326 §6.2 的通配符：`*` 说的是"整条会话可控"，SETUP 就打这条会话 URI 本身。
    // 当成相对路径拼就会得到 `<uri>/*`，海康对此回 404/461，现场只看到"连上了又没画面"。
    if c == "*" {
        return Ok(base_uri.trim_end_matches('/').to_string());
    }
    if c.chars().any(|ch| (ch as u32) < 0x21 || ch == '"' || ch == '\\' || (ch as u32) > 0x7e) {
        return Err("SDP 的轨道地址含空格、控制字符或非 ASCII 字符".into());
    }
    if c.contains("://") {
        let scheme_ok = c
            .split_once("://")
            .is_some_and(|(s, _)| s.eq_ignore_ascii_case("rtsp"));
        if !scheme_ok {
            return Err(format!("SDP 指向了非 rtsp 协议的地址：{c}"));
        }
        if authority_of(c).contains('@') {
            return Err("SDP 的轨道地址里带了登录口令，预览不接受".into());
        }
        if authority_of(c) != authority_of(base_uri) {
            return Err(format!(
                "SDP 指向另一台主机「{}」，预览只拉台账里那台",
                authority_of(c)
            ));
        }
        return Ok(c.to_string());
    }
    if c.contains('@') {
        return Err("SDP 的轨道地址里带了登录口令，预览不接受".into());
    }
    // 以 `/` 开头的是**从根算起**的路径（RFC 3986 §5.3）：只留 base 的协议与主机，路径整个换掉。
    // 当成相对路径拼会得到 `<会话路径>/xxx`，海康回 404，现场只表现为"连上了却没画面"。
    if let Some(rest) = c.strip_prefix('/') {
        if let Some((scheme, after)) = base_uri.split_once("://") {
            let origin = format!("{}://{}", scheme, after.split('/').next().unwrap_or(after));
            return Ok(format!("{origin}/{rest}"));
        }
    }
    Ok(format!("{}/{}", base_uri.trim_end_matches('/'), c))
}

/// `rtsp://host:554/a/b` → `host:554`。
fn authority_of(uri: &str) -> &str {
    let rest = uri.split_once("://").map(|(_, x)| x).unwrap_or(uri);
    &rest[..rest.find('/').unwrap_or(rest.len())]
}

// ============================================================ RTP → NAL

/// 一个 RTP 包的关键字段（RFC 3550 §5.1）。`payload` 是去掉头/填充后的裸载荷。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rtp<'a> {
    pub payload_type: u8,
    pub seq: u16,
    pub timestamp: u32,
    pub marker: bool,
    pub payload: &'a [u8],
}

/// 解 RTP 头。版本不对、CSRC/扩展越界、填充长度造假——一律 `None`。
///
/// 回 `None` 而不是 panic 是刻意的：坏包在现网是常态（交换机丢一段、固件凑数），
/// 为它停掉一路画面不值得，丢掉这一个包就行。
pub fn parse_rtp(buf: &[u8]) -> Option<Rtp<'_>> {
    let first = *buf.first()?;
    if first >> 6 != 2 {
        return None;
    }
    let padding = (first >> 5) & 1 == 1;
    let extension = (first >> 4) & 1 == 1;
    let csrc = (first & 0x0F) as usize;
    let mut at = 12 + csrc * 4;
    if buf.len() < at {
        return None;
    }
    let marker = buf[1] >> 7 == 1;
    let payload_type = buf[1] & 0x7F;
    let seq = u16::from_be_bytes([buf[2], buf[3]]);
    let timestamp = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
    if extension {
        if buf.len() < at + 4 {
            return None;
        }
        let words = u16::from_be_bytes([buf[at + 2], buf[at + 3]]) as usize;
        at += 4 + words * 4;
        if buf.len() < at {
            return None;
        }
    }
    let mut end = buf.len();
    if padding {
        let pad = *buf.last()? as usize;
        if pad == 0 || pad > end - at {
            return None;
        }
        end -= pad;
    }
    Some(Rtp {
        payload_type,
        seq,
        timestamp,
        marker,
        payload: buf.get(at..end)?,
    })
}

/// H.264 NAL 类型（去掉 fgc 位）。空 NAL 当 0 处理，调用方按"不是关键帧"看。
pub fn nal_type(nal: &[u8]) -> u8 {
    nal.first().map(|b| b & 0x1F).unwrap_or(0)
}

/// H.265 NAL 类型：2 字节头里的 `nal_unit_type = (byte0 >> 1) & 0x3F`（ITU-T H.265 §7.3.1.2）。
pub fn hevc_nal_type(nal: &[u8]) -> u8 {
    nal.first().map(|b| (b >> 1) & 0x3F).unwrap_or(0)
}

/// H.264 IDR 切片：解码器有了它才谈得上"这一帧是干净的"。
pub const NAL_IDR: u8 = 5;

/// H.265 随机接入点（BLA / IDR / CRA）：从这些 NAL 起手才能干净地开始解。
pub const HEVC_KEYFRAME_MIN: u8 = 16;
pub const HEVC_KEYFRAME_MAX: u8 = 21;

pub fn has_keyframe(au: &[Vec<u8>], codec: VideoCodec) -> bool {
    match codec {
        VideoCodec::H264 => has_idr(au),
        VideoCodec::H265 => au
            .iter()
            .any(|n| (HEVC_KEYFRAME_MIN..=HEVC_KEYFRAME_MAX).contains(&hevc_nal_type(n))),
    }
}

/// RTP 载荷 → 访问单元：H.264 走 RFC 6184（单 NAL / STAP-A / FU-A），
/// H.265 走 RFC 7798（单 NAL / AP / FU）。
///
/// 一帧结束有两条线索，哪条先到用哪条：RTP 的 marker 位，或时间戳跳到了下一帧。
/// 中途接入一条正在跑的流时，第一帧常常是从中间截断的 FU——起点丢了就整片丢掉，
/// 绝不把半截 NAL 塞给解码器（那只会解出一屏马赛克，比黑屏更坏）。
#[derive(Debug, Default)]
pub struct NalStream {
    codec: VideoCodec,
    hevc_donl: bool,
    au: Vec<Vec<u8>>,
    au_bytes: usize,
    au_ts: Option<u32>,
    fu: Vec<u8>,
    fu_ts: u32,
    in_fu: bool,
    /// 因超限、类型不认或换帧时半截作废而丢弃的分片数（只作诊断，界面不单独显示）
    pub dropped: u64,
}

/// 历史名字：H.264 原实现就叫 `H264Stream`，契约测试与调用方仍用它（默认 H.264）。
pub type H264Stream = NalStream;

impl NalStream {
    pub fn new(codec: VideoCodec, hevc_donl: bool) -> Self {
        Self {
            codec,
            hevc_donl,
            ..Self::default()
        }
    }

    /// 吃一个 RTP 载荷，返回**已凑齐**的访问单元（每个是一批裸 NAL，不含起始码）。
    pub fn feed(&mut self, payload: &[u8], ts: u32, marker: bool) -> Vec<Vec<Vec<u8>>> {
        let mut out: Vec<Vec<Vec<u8>>> = Vec::new();
        if payload.is_empty() {
            return out;
        }
        // 换帧点上半截 FU 已无意义：整片作废（半截 NAL 喂解码器就是一屏马赛克），
        // 并计入 dropped——不然现场看"丢包 0"却永远等不来画面，无从下手。
        if self.in_fu && self.fu_ts != ts {
            self.dropped += 1;
            self.in_fu = false;
            self.fu.clear();
        }
        // 时间戳跳了：上一帧到此为止（marker 位丢了也能靠这条收尾）
        if !self.au.is_empty() && self.au_ts != Some(ts) {
            out.push(self.flush());
        }
        match self.codec {
            VideoCodec::H264 => self.feed_h264(payload, ts),
            VideoCodec::H265 => self.feed_h265(payload, ts),
        }
        if marker && !self.au.is_empty() {
            out.push(self.flush());
        }
        out
    }

    fn feed_h264(&mut self, payload: &[u8], ts: u32) {
        match payload[0] & 0x1F {
            1..=23 => self.push_nal(payload.to_vec(), ts),
            // STAP-A：1 字节头之后是 [2 字节长度][NAL] 若干段
            24 => {
                let mut i = 1usize;
                while i + 2 <= payload.len() {
                    let n = u16::from_be_bytes([payload[i], payload[i + 1]]) as usize;
                    i += 2;
                    if n == 0 || i + n > payload.len() {
                        self.dropped += 1;
                        break;
                    }
                    self.push_nal(payload[i..i + n].to_vec(), ts);
                    i += n;
                }
            }
            // FU-A：分片头第 2 字节的 S/E 位定起止，NAL 头由两个字节拼回来
            28 => {
                if payload.len() < 3 {
                    self.dropped += 1;
                } else {
                    let start = payload[1] & 0x80 != 0;
                    let end = payload[1] & 0x40 != 0;
                    if start {
                        self.fu.clear();
                        self.fu.push((payload[0] & 0xE0) | (payload[1] & 0x1F));
                        self.fu.extend_from_slice(&payload[2..]);
                        self.fu_ts = ts;
                        self.in_fu = true;
                    } else if self.in_fu && self.fu_ts == ts {
                        self.fu.extend_from_slice(&payload[2..]);
                    } else {
                        self.dropped += 1;
                        self.in_fu = false;
                    }
                    if end && self.in_fu && self.fu_ts == ts {
                        let nal = std::mem::take(&mut self.fu);
                        self.in_fu = false;
                        self.push_nal(nal, ts);
                    }
                }
            }
            // 25/26（STAP-B/FU-B）与 27、29–31 现网海康不发：认不出来就明确丢掉，
            // 而不是当单 NAL 塞给解码器——那会把错误扩散到整帧。
            _ => self.dropped += 1,
        }
    }

    /// RFC 7798 §4.4：HEVC 的 NAL 头固定 2 字节，payload type = `(b0 >> 1) & 0x3F`。
    /// 48=AP（聚合包）、49=FU（分片单元），其余 0..=47 是单 NAL。
    fn feed_h265(&mut self, payload: &[u8], ts: u32) {
        if payload.len() < 2 {
            self.dropped += 1;
            return;
        }
        match (payload[0] >> 1) & 0x3F {
            0..=47 => self.push_nal(payload.to_vec(), ts),
            // AP： [2 字节 RTP 载荷头][可选 2 字节 DONL] + 若干 [2 字节长度][NAL]
            48 => {
                let mut i = if self.hevc_donl { 4 } else { 2 };
                if i > payload.len() {
                    self.dropped += 1;
                    return;
                }
                let mut parsed = 0usize;
                while i + 2 <= payload.len() {
                    let n = u16::from_be_bytes([payload[i], payload[i + 1]]) as usize;
                    i += 2;
                    if n == 0 || i + n > payload.len() {
                        self.dropped += 1;
                        break;
                    }
                    self.push_nal(payload[i..i + n].to_vec(), ts);
                    i += n;
                    parsed += 1;
                }
                if parsed == 0 {
                    self.dropped += 1;
                }
            }
            // FU： [2 字节 NAL 头][1 字节 FU header][片段]，FU header 低 5 位是原 NAL type
            49 => {
                if payload.len() < 3 {
                    self.dropped += 1;
                } else {
                    let start = payload[2] & 0x80 != 0;
                    let end = payload[2] & 0x40 != 0;
                    if start {
                        self.fu.clear();
                        // 保留 forbidden_zero_bit（b0 bit7）与 nuh_layer_id 最高位（b0 bit0），
                        // 把 49 换回 FU header 报出的真实 type（<<1 落在 b0 bit6..bit1）。
                        self.fu.push((payload[0] & 0x81) | ((payload[2] & 0x1F) << 1));
                        self.fu.push(payload[1]);
                        self.fu.extend_from_slice(&payload[3..]);
                        self.fu_ts = ts;
                        self.in_fu = true;
                    } else if self.in_fu && self.fu_ts == ts {
                        self.fu.extend_from_slice(&payload[3..]);
                    } else {
                        self.dropped += 1;
                        self.in_fu = false;
                    }
                    if end && self.in_fu && self.fu_ts == ts {
                        let nal = std::mem::take(&mut self.fu);
                        self.in_fu = false;
                        self.push_nal(nal, ts);
                    }
                }
            }
            _ => self.dropped += 1,
        }
    }

    fn push_nal(&mut self, nal: Vec<u8>, ts: u32) {
        if nal.len() > MAX_AU_BYTES || self.au_bytes + nal.len() > MAX_AU_BYTES {
            self.dropped += 1;
            self.reset();
            return;
        }
        self.au_bytes += nal.len();
        self.au_ts = Some(ts);
        self.au.push(nal);
    }

    fn flush(&mut self) -> Vec<Vec<u8>> {
        let au = std::mem::take(&mut self.au);
        self.au_bytes = 0;
        self.au_ts = None;
        self.in_fu = false;
        self.fu.clear();
        au
    }

    fn reset(&mut self) {
        self.au.clear();
        self.au_bytes = 0;
        self.au_ts = None;
        self.in_fu = false;
        self.fu.clear();
    }
}

// ============================================================ 解码与压 JPEG

/// 一帧的画面：JPEG 字节 + 真实尺寸。
pub struct JpegFrame {
    pub jpeg: Vec<u8>,
    pub width: u16,
    pub height: u16,
}

/// 一路解码器：H.264 用 openh264（Cisco C 源码），H.265 用 rusty_h265（纯 Rust）。
enum DecoderImpl {
    H264 {
        decoder: openh264::decoder::Decoder,
        /// 每次 `decode` 的入参缓冲：攒出「起始码 + NAL」的 Annex-B 形态再交出去。
        scratch: Vec<u8>,
    },
    H265 {
        decoder: rusty_h265::Decoder,
    },
}

/// 解码器 + 关键帧闸门 + JPEG 缓冲。一台机一份，跑在那台机的读线程上。
struct Renderer {
    inner: DecoderImpl,
    codec: VideoCodec,
    /// SDP 预带的参数集。解码器重建之后还要再喂一次——有些固件的关键帧不带内联
    /// SPS/PPS，重建后手上没有参数集就等于从此解不开。
    parameter_sets: Vec<Vec<u8>>,
    /// 手上有没有见过关键帧（H.264 IDR / H.265 IDR 或 CRA）。没见过之前不往界面推。
    keyframe: bool,
}

/// Annex-B 起始码。喂给 `decode` 的切片带它：openh264 自己的示例就是把 `nal_units()`
/// 切出来的、**保留起始码**的那些切片直接送进解码器，这里照抄它的用法。
const NAL_START: [u8; 3] = [0, 0, 1];

/// 关掉这次 decode 之后的 flush。
///
/// `Decoder::new()` 用的默认配置是 `Flush::Flush`：出不了图的那次调用会去翻解码器内部
/// 缓冲，可能把**上一帧**再冲出来一遍（屏上就是重复帧），也可能回一句
/// "failed to flush them" 的错——而在预览这里，错等于重建解码器 + 再等一个关键帧
/// （现场那台 I 帧间隔 50，一等就是几秒）。`decode_frame_no_delay` 出图时当场就回
/// `Some`，连续画面根本不需要 flush；断流收尾要的那点延迟由重连时重建解码器兜掉。
fn no_flush() -> openh264::decoder::DecodeOptions {
    openh264::decoder::DecodeOptions::new().flush_after_decode(openh264::decoder::Flush::NoFlush)
}

/// 这批 NAL 里有没有 IDR。**关键帧闸门看的就是这个**：中途接入一条正在跑的流，
/// 没有 IDR 之前解出来的是花屏，宁可不推。单独拎出来是为了能被契约测试钉住。
pub fn has_idr(au: &[Vec<u8>]) -> bool {
    au.iter().any(|n| nal_type(n) == NAL_IDR)
}

impl Renderer {
    fn new(codec: VideoCodec) -> Result<Self, String> {
        let inner = match codec {
            VideoCodec::H264 => {
                let decoder = openh264::decoder::Decoder::new()
                    .map_err(|e| format!("起不了 H.264 解码器：{e}"))?;
                DecoderImpl::H264 {
                    decoder,
                    scratch: Vec::new(),
                }
            }
            VideoCodec::H265 => {
                let mut decoder = rusty_h265::Decoder::new();
                decoder.max_luma_samples = HEVC_MAX_LUMA_SAMPLES;
                DecoderImpl::H265 { decoder }
            }
        };
        Ok(Self {
            inner,
            codec,
            parameter_sets: Vec::new(),
            keyframe: false,
        })
    }

    fn set_parameter_sets(&mut self, parameter_sets: &[Vec<u8>]) {
        self.parameter_sets = parameter_sets.to_vec();
    }

    /// 解码器重建（解坏了之后用）：参数集留下，帧计数与关键帧闸门清零，从头等一个关键帧。
    fn rebuild(&mut self) -> Result<(), String> {
        let ps = self.parameter_sets.clone();
        let mut fresh = Renderer::new(self.codec)?;
        fresh.set_parameter_sets(&ps);
        fresh.prime(&ps);
        *self = fresh;
        Ok(())
    }

    /// 先把 SDP 预带的参数集喂一次：中途接入时不带参数集，解码器连这张图多大都不知道。
    /// 这一步出不了画面（`decode` 回 `None` / `next_frame` 回 `Again`），失败也不致命——带内还会再来一次。
    fn prime(&mut self, parameter_sets: &[Vec<u8>]) {
        match &mut self.inner {
            DecoderImpl::H264 { decoder, scratch } => {
                for ps in parameter_sets {
                    scratch.clear();
                    scratch.extend_from_slice(&NAL_START);
                    scratch.extend_from_slice(ps);
                    let _ = decoder.decode_with_options(scratch, no_flush());
                }
            }
            DecoderImpl::H265 { decoder } => {
                for ps in parameter_sets {
                    // Error::Again 是 push/pull 模型的正常信号："再喂点输入"，不是失败。
                    if let Err(e) = decoder.push_nal(ps, None) {
                        if !matches!(e, rusty_h265::Error::Again) {
                            eprintln!("[cam-hevc] 预带参数集被拒：{e:?}");
                        }
                    }
                }
                while matches!(decoder.next_frame(), Ok(_)) {}
            }
        }
    }

    /// 喂一个访问单元。出一帧回 `Some`；还在等关键帧或只到了参数集回 `None`。
    ///
    /// 缓冲由调用方给：H.264 解出的 `DecodedYUV` 借用了 `self.decoder`，它还在的时候
    /// 这个 Renderer 不能再被借第二次——把 scratch 放在外面是唯一不改语义的写法。
    fn push(
        &mut self,
        au: Vec<Vec<u8>>,
        rgb: &mut Vec<u8>,
        ycbcr: &mut Vec<u8>,
    ) -> Result<Option<JpegFrame>, String> {
        if au.is_empty() {
            return Ok(None);
        }
        if has_keyframe(&au, self.codec) {
            self.keyframe = true;
        }
        if !self.keyframe {
            return Ok(None);
        }
        let mut out: Option<JpegFrame> = None;
        // 失败原因先记下来、跳出循环之后再重建解码器：`img` 借着 `self.decoder`，
        // 而它要到整条 `for` 的 match 结束才还——在分支里动 self 就是借两次。
        let mut failed: Option<String> = None;
        match &mut self.inner {
            DecoderImpl::H264 { decoder, scratch } => {
                for nal in &au {
                    scratch.clear();
                    scratch.extend_from_slice(&NAL_START);
                    scratch.extend_from_slice(nal);
                    match decoder.decode_with_options(scratch, no_flush()) {
                        Ok(Some(img)) => match to_jpeg(&img, rgb) {
                            Ok(frame) => out = Some(frame),
                            Err(why) => {
                                failed = Some(why);
                                break;
                            }
                        },
                        Ok(None) => {}
                        Err(e) => {
                            // 解坏了就当这条流从此不可信：重建解码器、回到"等下一个关键帧"。
                            // 半花屏留在屏上比什么都没有更坏——磅员会拿它判断压边。
                            failed = Some(format!("H.264 解码失败（{e}）：重新等一个关键帧"));
                            break;
                        }
                    }
                }
            }
            DecoderImpl::H265 { decoder } => {
                for nal in &au {
                    match decoder.push_nal(nal, None) {
                        Ok(()) | Err(rusty_h265::Error::Again) => {}
                        Err(e) => {
                            failed = Some(format!("H.265 解码失败（{e:?}）：重新等一个关键帧"));
                            break;
                        }
                    }
                    loop {
                        match decoder.next_frame() {
                            Ok(frame) => match hevc_to_jpeg(&frame, ycbcr) {
                                Ok(f) => out = Some(f),
                                Err(why) => {
                                    failed = Some(why);
                                    break;
                                }
                            },
                            Err(rusty_h265::Error::Again) => break,
                            Err(e) => {
                                failed = Some(format!("H.265 出帧失败（{e:?}）：重新等一个关键帧"));
                                break;
                            }
                        }
                        if failed.is_some() {
                            break;
                        }
                    }
                    if failed.is_some() {
                        break;
                    }
                }
            }
        }
        if let Some(why) = failed {
            self.rebuild()?;
            return Err(why);
        }
        Ok(out)
    }
}

/// YUV → RGB → JPEG。质量 82 时 jpeg-encoder 自己走 4:2:0 采样，一帧约 40–70 KB。
fn to_jpeg(img: &openh264::decoder::DecodedYUV<'_>, rgb: &mut Vec<u8>) -> Result<JpegFrame, String> {
    use openh264::formats::YUVSource as _;
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return Err("解出来是一张零尺寸的图".into());
    }
    if w > u16::MAX as usize || h > u16::MAX as usize {
        return Err(format!("{w}×{h} 超出预览支持范围：请到摄像机侧改小**子码流**分辨率"));
    }
    let (w, h) = (w as u16, h as u16);
    // write_rgb8 里有 assert：长度必须正好是 w*h*3，差一个字节都算调用方失职。
    rgb.resize(usize::from(w) * usize::from(h) * 3, 0);
    img.write_rgb8(rgb);
    let mut jpeg = Vec::new();
    jpeg_encoder::Encoder::new(&mut jpeg, JPEG_QUALITY)
        .encode(rgb, w, h, jpeg_encoder::ColorType::Rgb)
        .map_err(|e| format!("压 JPEG 失败：{e}"))?;
    Ok(JpegFrame {
        jpeg,
        width: w,
        height: h,
    })
}

/// H.265 解出的 4:2:0 平面 YUV → 预览 JPEG。
///
/// 不走 RGB：jpeg-encoder 直接吃 `ColorType::Ycbcr`，省一遍全画幅浮点/整数转换。
/// 主码流若是 2880×1624 这种大画幅，先在 YUV 域按 2 的整数倍做 box 平均（抗锯齿）
/// 缩到长边 ≤[`HEVC_PREVIEW_MAX_EDGE`]，再把 4:2:0 平面交织成 packed YCbCr。
fn hevc_to_jpeg(frame: &rusty_h265::Frame, ycbcr: &mut Vec<u8>) -> Result<JpegFrame, String> {
    let pic = &frame.picture;
    if pic.chroma_format_idc != 1 {
        return Err(format!(
            "H.265 色度格式 {} 暂不支持：请到摄像机侧把编码设为 4:2:0",
            pic.chroma_format_idc
        ));
    }
    let (w, h) = (frame.width, frame.height);
    if w == 0 || h == 0 {
        return Err("解出来是一张零尺寸的图".into());
    }
    let wide = pic.bit_depth_luma > 8 || pic.bit_depth_chroma > 8;
    let bytes_per_sample = if wide { 2 } else { 1 };
    let (cw, ch) = (w / 2, h / 2);
    let expected = (w * h + 2 * cw * ch) * bytes_per_sample;
    let mut yuv = Vec::with_capacity(expected);
    frame.write_yuv(&mut yuv);
    if yuv.len() != expected {
        return Err(format!("H.265 画面字节数不符（{} ≠ {expected}）", yuv.len()));
    }
    // 10-bit 等高位深统一右移回 8-bit（预览 JPEG 本来就是 8-bit）。
    let shift = pic.bit_depth_luma.saturating_sub(8);
    let plane: Vec<u8> = if wide {
        yuv.chunks_exact(2)
            .map(|b| (u16::from_le_bytes([b[0], b[1]]) >> shift).min(255) as u8)
            .collect()
    } else {
        yuv
    };

    let mut scale = 1usize;
    while w / scale > HEVC_PREVIEW_MAX_EDGE || h / scale > HEVC_PREVIEW_MAX_EDGE {
        scale *= 2;
    }
    let (sw, sh) = ((w / scale) & !1, (h / scale) & !1);
    if sw == 0 || sh == 0 || sw > u16::MAX as usize || sh > u16::MAX as usize {
        return Err(format!("{w}×{h} 超出预览支持范围"));
    }
    let cs = (scale / 2).max(1);
    let cb_off = w * h;
    let cr_off = cb_off + cw * ch;
    ycbcr.resize(sw * sh * 3, 0);
    for by in 0..(sh / 2) {
        for bx in 0..(sw / 2) {
            let cb = box_avg(&plane, cw, bx * cs, by * cs, cs, cs, cb_off);
            let cr = box_avg(&plane, cw, bx * cs, by * cs, cs, cs, cr_off);
            for dy in 0..2 {
                for dx in 0..2 {
                    let (ox, oy) = (bx * 2 + dx, by * 2 + dy);
                    let y = box_avg(&plane, w, ox * scale, oy * scale, scale, scale, 0);
                    let at = (oy * sw + ox) * 3;
                    ycbcr[at] = y;
                    ycbcr[at + 1] = cb;
                    ycbcr[at + 2] = cr;
                }
            }
        }
    }
    let mut jpeg = Vec::new();
    jpeg_encoder::Encoder::new(&mut jpeg, JPEG_QUALITY)
        .encode(ycbcr, sw as u16, sh as u16, jpeg_encoder::ColorType::Ycbcr)
        .map_err(|e| format!("压 JPEG 失败：{e}"))?;
    Ok(JpegFrame {
        jpeg,
        width: sw as u16,
        height: sh as u16,
    })
}

/// 平面上的一个 `bw × bh` 块求平均（2×2 下采样与色度复用的唯一原语）。
fn box_avg(plane: &[u8], stride: usize, x0: usize, y0: usize, bw: usize, bh: usize, off: usize) -> u8 {
    let mut sum = 0u32;
    for y in y0..y0 + bh {
        let row = off + y * stride;
        for x in x0..x0 + bw {
            sum += u32::from(plane[row + x]);
        }
    }
    (sum / (bw * bh) as u32) as u8
}

// ============================================================ 会话

/// 401 学到的质询方案。
///
/// 两种都得认：海康/大华回 `Digest`，而 TP-LINK 的 RTSP 服务实测回的是
/// `Basic realm="TP-LINK IP-Camera"`（且常与一条 Digest **并列**在同一个 401 里）。
/// 此前这里只接 Digest，Basic 质询在 [`camera::parse_digest_challenge`] 里当场判错，
/// 于是那台机**每次**预览都停在「认证头不是 Digest 质询」——不是设备不支持 RTSP，是我们不应答。
#[derive(Debug, Clone, PartialEq, Eq)]
enum Challenge {
    Digest(DigestChallenge),
    Basic,
}

impl Challenge {
    /// 只比方案不比参数：Digest 的 nonce 每趟都可能换，换 nonce 属于"同一种再答一次"，
    /// 而换方案才是"这一种它不认"。
    fn same_scheme(&self, other: &Challenge) -> bool {
        matches!(
            (self, other),
            (Challenge::Digest(_), Challenge::Digest(_)) | (Challenge::Basic, Challenge::Basic)
        )
    }
}

/// 认质询头。前缀判定与 HTTP 抓拍那条通道同一套（见 `camera::auth_from_www_authenticate`
/// 的口径），但这里要拿到参数所以自己扫前缀；两种都不是就照原文报，别静默当匿名放行。
fn parse_challenge(header: &str) -> Result<Challenge, String> {
    let body = header.trim();
    if body.get(..6).is_some_and(|p| p.eq_ignore_ascii_case("digest")) {
        return Ok(Challenge::Digest(camera::parse_digest_challenge(body)?));
    }
    if body.get(..5).is_some_and(|p| p.eq_ignore_ascii_case("basic")) {
        return Ok(Challenge::Basic);
    }
    Err(format!("摄像机回的认证头既不是 Digest 也不是 Basic：{header}"))
}

/// 401 里**全部**可应答的质询，按设备给的顺序。
///
/// 为什么要全量：`HttpHead.www_authenticate` 只留最后一条（同名头覆盖），而 TP-LINK 那台
/// 实测在同一个 401 里并列给了 Basic 与 Digest，只认其中一种。取第一条去答，答错就得换——
/// 这里把两种都交出去，由 [`Session::call`] 挨个试。一条都不认才报错。
fn offered_challenges(head: &HttpHead) -> Result<Vec<Challenge>, String> {
    let mut raws: Vec<&str> = head
        .headers
        .iter()
        .filter(|(k, _)| k == "www-authenticate")
        .map(|(_, v)| v.as_str())
        .collect();
    if raws.is_empty() {
        raws = head.www_authenticate.as_deref().into_iter().collect();
    }
    let mut out: Vec<Challenge> = Vec::new();
    let mut last_err = None;
    for raw in raws {
        match parse_challenge(raw) {
            Ok(c) => {
                if !out.iter().any(|o| o.same_scheme(&c)) {
                    out.push(c);
                }
            }
            Err(e) => last_err = Some(e),
        }
    }
    if out.is_empty() {
        return Err(last_err.unwrap_or_else(|| "摄像机回 401 却没带可应答的质询".to_string()));
    }
    Ok(out)
}

/// 一条已经握手完成（DESCRIBE→SETUP→PLAY）的 RTSP/TCP 会话。
struct Session {
    sock: TcpStream,
    buf: Vec<u8>,
    /// 握手期间抢先到的消息（`$` 帧居多）先排队，`poll` 先取这里——
    /// 一帧的开头被丢掉，后面整帧就都解不开了。
    pending: VecDeque<RtspMsg>,
    cseq: u32,
    target: RtspTarget,
    /// 401 质询。有了它，后面每一趟请求都按自己的 method+URI 现算一条应答
    /// （Basic 那一路凭证固定，但同样要等对端先开口要，别提前把口令发出去）。
    challenge: Option<Challenge>,
    session_id: Option<String>,
    track_uri: String,
    video_pt: u8,
    video_channel: u8,
    /// 最后一次"线上有动静"的时间，保活按它计时
    last_activity: Instant,
    keepalive_gap: Duration,
    /// 501 之后自动换 OPTIONS（有的固件不实现 GET_PARAMETER）
    keepalive_method: &'static str,
    stop: Arc<AtomicBool>,
}

impl Session {
    fn new(target: RtspTarget, stop: Arc<AtomicBool>) -> Result<Self, String> {
        let sock = camera::connect_to(&target.host, target.port)?;
        sock.set_read_timeout(Some(POLL_GAP))
            .and_then(|_| sock.set_write_timeout(Some(POLL_GAP)))
            .map_err(|e| camera::net_reason(&e, "设置预览超时"))?;
        Ok(Self {
            sock,
            buf: Vec::with_capacity(READ_CHUNK * 4),
            pending: VecDeque::new(),
            cseq: 0,
            target,
            challenge: None,
            session_id: None,
            track_uri: String::new(),
            video_pt: 96,
            video_channel: 0,
            last_activity: Instant::now(),
            keepalive_gap: KEEPALIVE_GAP,
            keepalive_method: "GET_PARAMETER",
            stop,
        })
    }

    /// 该不该给摄像机递个话，让它别把会话超时掉。
    fn keepalive_due(&self) -> bool {
        self.last_activity.elapsed() >= self.keepalive_gap
    }

    /// 按 method + URI 现算一条应答。RTSP 不像 HTTP 能复用同一条头：
    /// 每一趟请求的 URI 都不同（DESCRIBE 用会话 URI，SETUP 用轨道 URI），签错了必 401。
    /// Basic 不看这两个入参——凭证就是 `user:password` 本身。
    fn auth_for(&self, method: &str, uri: &str) -> Option<String> {
        let user = self.target.user.as_deref().unwrap_or_default();
        let password = self.target.password.as_deref().unwrap_or_default();
        match self.challenge.as_ref()? {
            Challenge::Digest(ch) => camera::digest_header(user, password, method, uri, ch).ok(),
            Challenge::Basic => Some(camera::basic_authorization(user, password)),
        }
    }

    fn send_raw(&mut self, method: &str, uri: &str, extra: &[(&str, &str)]) -> Result<(), String> {
        self.cseq = self.cseq.wrapping_add(1);
        let auth = self.auth_for(method, uri);
        let req = rtsp_request(
            method,
            uri,
            self.cseq,
            self.session_id.as_deref(),
            auth.as_deref(),
            extra,
        );
        self.sock.write_all(&req).map_err(|e| camera::net_reason(&e, "发 RTSP 请求"))?;
        self.last_activity = Instant::now();
        Ok(())
    }

    /// 一趟请求-响应（不带认证重试）。
    fn call_once(
        &mut self,
        method: &str,
        uri: &str,
        extra: &[(&str, &str)],
    ) -> Result<(HttpHead, Vec<u8>), String> {
        self.send_raw(method, uri, extra)?;
        let deadline = Instant::now() + HANDSHAKE_GAP;
        loop {
            match self.poll(deadline)? {
                Some(RtspMsg::Response(head, body)) => return Ok((head, body)),
                // 握手路上抢先到的媒体包不丢：排队，播起来之后照序解
                Some(other) => self.pending.push_back(other),
                None => {
                    return Err(format!(
                        "等摄像机回 {method} 响应超时（{} 秒）",
                        HANDSHAKE_GAP.as_secs()
                    ))
                }
            }
        }
    }

    /// 一趟握手请求，带上"第一次 401 就学质询、就地带应答重打"这一手。
    ///
    /// 为什么每次都判：海康要认证时是**每一趟**都可能先回 401，不只是 DESCRIBE——
    /// 台账把匿名读开着但 SETUP 要口令的机器，只处理 DESCRIBE 就会永远卡在"SETUP 被拒绝"。
    ///
    /// 为什么**先在同一条连接上**重打，而不是像 HTTP 抓拍那样换连接：海康的 HTTP/ISAPI
    /// 服务把 nonce 做成无状态校验（口令+时间戳算出来的），换一条新连接照样认旧 nonce，
    /// 所以抓拍那两趟各开一条连接没事；但 RTSP 是设备上另一个进程，它把质询**绑在这条
    /// TCP 上**——拿旧连接发的 nonce 去问新连接，当场第二个 401（真机现象：抓拍能过、
    /// 预览一直 401）。ffmpeg / VLC / live555 拉海康也都是「DESCRIBE→401→同一 socket
    /// 补 Authorization」从不重连，正是这个缘故。只有当对端在 401 后**真的把这条连接关了**
    /// （同连接重发直接读不到响应而报错）时，才退回换连接——且**不带旧质询**，新连接
    /// 从头再走一遍 401→学质询→应答，只搬 Session 号/轨道号这些会话状态。
    fn call(
        &mut self,
        method: &str,
        uri: &str,
        extra: &[(&str, &str)],
    ) -> Result<(HttpHead, Vec<u8>), String> {
        let mut first_err: Option<String> = None;
        let mut rounds = 0u8; // 本条连接上"学完质询再重打"的轮数，换连接清零
        let mut answered: Vec<Challenge> = Vec::new(); // 本条连接上答过并被退回来的方案（比方案不比 nonce）
        loop {
            match self.call_once(method, uri, extra) {
                Ok((head, body)) => {
                    if head.status != 401 {
                        return Ok((head, body));
                    }
                    let offered = match offered_challenges(&head) {
                        Ok(v) => v,
                        // 一条可应答的质询都没有：这不是"再试一次"能救的，把那句原话交出去
                        Err(e) => return Err(e),
                    };
                    // 上一趟答的那个方案，这趟被**原样**退回＝这一种它不认（或我们算错），
                    // 换它并列给的另一种种一次；回了个新 nonce（stale/轮换）则照原方案重签。
                    let rejected = self.challenge.clone();
                    let stuck = rejected
                        .as_ref()
                        .is_some_and(|c| offered.iter().any(|o| o == c));
                    let next = if stuck {
                        offered
                            .iter()
                            .find(|o| !answered.iter().any(|a| a.same_scheme(o)))
                            .cloned()
                    } else {
                        // 新 nonce（stale/轮换）：照原方案重签；没答过就挑设备给的第一个
                        rejected
                            .as_ref()
                            .and_then(|c| offered.iter().find(|o| o.same_scheme(c)))
                            .or_else(|| offered.first())
                            .cloned()
                    };
                    let Some(challenge) = next else {
                        // 设备给的方案全答过还是 401：这是口令/权限层面的拒绝，再兜圈子只会
                        // 往相机的登录失败计数上叠。状态码原样交出去，由 rtsp_failure 说人话
                        // （is_auth_failure 认这类失败并停止重连，避免撞锁账号）。
                        if let Some(raw) = head.www_authenticate.as_deref() {
                            // 现场取证用：质询原文不含口令，可缺了它就分不清"应答算错"还是"相机拒答"。
                            eprintln!("[预览] {method} 认证被拒，最后一次的质询原文：{raw}");
                        }
                        return Ok((head, body));
                    };
                    // 同一连接最多重打 3 趟（匿名 → 方案一 → 方案二），到点一样就地交出
                    if rounds >= 3 {
                        return Ok((head, body));
                    }
                    // 质询记在会话上：后面每一趟（SETUP/PLAY）都按自己的 method+URI 现签应答。
                    self.challenge = Some(challenge.clone());
                    answered.push(challenge);
                    rounds += 1;
                }
                Err(e) => {
                    // 读断了：多半是 401 后对端关了这条 TCP。换一条连接从头再走一遍，
                    // 只退避重连这一次，第二次还断就把两句都交出去，别在这死循环。
                    if let Some(prev) = first_err {
                        return Err(format!("{prev}；换连接重打也没成：{e}"));
                    }
                    first_err = Some(e);
                    let mut fresh = Session::new(self.target.clone(), self.stop.clone())?;
                    fresh.session_id = self.session_id.clone();
                    fresh.track_uri = self.track_uri.clone();
                    fresh.video_pt = self.video_pt;
                    fresh.video_channel = self.video_channel;
                    fresh.keepalive_gap = self.keepalive_gap;
                    fresh.keepalive_method = self.keepalive_method;
                    // 交换之后 `fresh`（旧那条连接）出作用域就被丢弃。质询**不带过去**：
                    // RTSP 的 nonce 绑在旧 TCP 上，旧应答到新连接必吃 401——早先的回退
                    // 正是搬着旧质询重打，把口令没错的机器也报成"DESCRIBE 被拒绝（RTSP 401）"。
                    std::mem::swap(self, &mut fresh);
                    rounds = 0;
                    // 新连接上什么都还没答过：`answered` 里那些是按"这条 TCP 退过我一次"记的，
                    // 留着会让新连接第一趟就直接换方案。
                    answered.clear();
                }
            }
        }
    }

    /// 收一条消息；`deadline` 到了还没有就回 `Ok(None)`（调用方借此查停止位与保活钟）。
    fn poll(&mut self, deadline: Instant) -> Result<Option<RtspMsg>, String> {
        if let Some(msg) = self.pending.pop_front() {
            return Ok(Some(msg));
        }
        let mut tmp = [0u8; READ_CHUNK];
        loop {
            if self.stop.load(Ordering::SeqCst) {
                return Err("界面已经不要这一路画面了".into());
            }
            if let Some(msg) = next_msg(&mut self.buf)? {
                return Ok(Some(msg));
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            match self.sock.read(&mut tmp) {
                Ok(0) => return Err("摄像机关掉了这条 RTSP 连接".into()),
                Ok(n) => {
                    self.last_activity = Instant::now();
                    self.buf.extend_from_slice(&tmp[..n]);
                }
                Err(ref e)
                    if matches!(
                        e.kind(),
                        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                    ) => {}
                Err(e) => return Err(camera::net_reason(&e, "读摄像机")),
            }
        }
    }

    /// 保活。响应不在这儿等（等就会把收包节奏卡住），回到播放循环里当一条 Response 处理。
    fn keepalive(&mut self) -> Result<(), String> {
        // 先抄成局部量：`send_raw(&mut self)` 与从 self 读字段挤在同一个表达式里，
        // 借用检查只会看到"整体可变借用 + 整体读借用"这一种最保守的解释。
        let method = self.keepalive_method;
        let uri = self.track_uri.clone();
        self.send_raw(method, &uri, &[])
    }

    /// 尽力告个别。摄像机掉的时候发不出去也无所谓，别拿它盖住真正的原因。
    fn teardown(&mut self) {
        let uri = self.track_uri.clone();
        let _ = self.send_raw("TEARDOWN", &uri, &[]);
    }
}

/// 建立一条会话：DESCRIBE → SETUP → PLAY。每一趟都由 [`Session::call`] 兜着，
/// 第一次 401 会自动学质询、就地带应答重打（对端关连接时才换连接从头再来）。
fn open_session(target: &RtspTarget, stop: &Arc<AtomicBool>) -> Result<(Session, VideoTrack), String> {
    let uri = target.uri();
    let mut session = Session::new(target.clone(), stop.clone())?;
    // 认证由 `Session::call` 负责（401 → 学质询 → 同连接重打），这里只看结果。
    let (head, sdp) = session.call("DESCRIBE", &uri, &[("Accept", "application/sdp")])?;
    if head.status != 200 {
        return Err(rtsp_failure("DESCRIBE", &head));
    }

    let text = String::from_utf8_lossy(&sdp).to_string();
    let track = video_track(&uri, &text)?;

    let track_uri = track.uri.clone();
    let (head, _) = session.call(
        "SETUP",
        &track_uri,
        &[("Transport", "RTP/AVP/TCP;unicast;interleaved=0-1")],
    )?;
    if head.status != 200 {
        return Err(rtsp_failure("SETUP", &head));
    }
    let session_header = head
        .header("session")
        .ok_or("SETUP 回了 200 却没给 Session 头：这台机的 RTSP 实现不合规")?;
    session.session_id = session_id(session_header).map(str::to_string);
    if let Some(secs) = session_timeout_secs(session_header) {
        // 三分之一的余量：网络抖一下也不至于刚好卡在超时点上
        session.keepalive_gap = Duration::from_secs(secs / 3).clamp(Duration::from_secs(5), KEEPALIVE_GAP);
    }
    match head
        .header("transport")
        .and_then(interleaved_channels)
    {
        // 只取视频那一路：奇数那路是 RTCP，收上来也不解（见 Player::on_packet 的通道过滤）。
        // 设备可以回我们没要的那对号（0-1 之外），照它回的用，别照我们自己填的用。
        Some((video, _rtcp)) => session.video_channel = video,
        // 没回 interleaved 就是选了 UDP：本轮只实现 TCP 收流，不假装能播
        None => {
            return Err(
                "这台机不肯走 TCP 交织通道（SETUP 的 Transport 里没回 interleaved）：本轮只实现 TCP 收流"
                    .into(),
            )
        }
    }
    session.track_uri = track_uri;
    session.video_pt = track.payload_type;

    let play_uri = session.track_uri.clone();
    let (head, _) = session.call("PLAY", &play_uri, &[("Range", "npt=0.000-")])?;
    if head.status != 200 {
        return Err(rtsp_failure("PLAY", &head));
    }
    Ok((session, track))
}

/// 状态码 → 人话。与抓拍那条通道同一套说法：现场只看一句话，不该有两份词典。
/// `pub` 是为了让契约测试把「401/403 的说法」和 [`is_auth_failure`] 的判据钉在一起——
/// 这俩靠中文措辞耦合，改一处忘了另一处，"认证被拒不再重连"就会静默失效。
pub fn rtsp_failure(method: &str, head: &HttpHead) -> String {
    match head.status {
        401 | 403 => format!(
            "{method} 被拒绝（RTSP {}）：核对台账里的登录用户名与口令。抓拍能过而这里被拒，多半是该账号没开「实时预览」权限（海康的 HTTP 与 RTSP 权限是分开的），或多次失败已把账号锁进冷却期",
            head.status
        ),
        404 => format!(
            "{method} 找不到这条流（RTSP 404）：核对「RTSP 地址」的通道号与码流号（海康子码流是 /Streaming/Channels/102）"
        ),
        454 => format!("{method} 被拒（RTSP 454）：会话号已失效，重连即可；频繁出现说明这台机在偷偷断流"),
        461 => format!("{method} 不支持（RTSP 461）：这台机的 RTSP 实现不认我们用的传输方式"),
        s => format!(
            "{method} 失败（RTSP {s}{}）",
            if head.reason.is_empty() { String::new() } else { format!(" {}", head.reason) }
        ),
    }
}

// ============================================================ 一次性用法（自检 / 兜底抓拍）

/// 联机测试的 RTSP 半边：只发 DESCRIBE，看台账那条地址拉不拉得开、里面是不是 H.264/H.265。
///
/// 不做 SETUP/PLAY：那会在相机上占一条真会话，磅房几台机一起点测试容易把连接数吃满，
/// 而"能不能拉开"这件事 DESCRIBE 的 SDP 已经答完了。
/// 回 `(是否可用, 给人看的一句话)`，与抓拍半边 [`camera::probe_snapshot`] 同一个形状。
pub fn probe_rtsp(target: &RtspTarget) -> (bool, String) {
    let (ok, why, _) = probe_rtsp_info(target);
    (ok, why)
}

/// 与 [`probe_rtsp`] 同源，额外带回实测到的编码，供 ONVIF 结论写清是 H.264 还是 H.265。
pub fn probe_rtsp_info(target: &RtspTarget) -> (bool, String, Option<VideoCodec>) {
    let stop = Arc::new(AtomicBool::new(false));
    let uri = target.uri();
    let mut session = match Session::new(target.clone(), stop) {
        Ok(s) => s,
        Err(why) => return (false, why, None),
    };
    let (head, sdp) = match session.call("DESCRIBE", &uri, &[("Accept", "application/sdp")]) {
        Ok(v) => v,
        Err(why) => return (false, why, None),
    };
    if head.status != 200 {
        return (false, rtsp_failure("DESCRIBE", &head), None);
    }
    let text = String::from_utf8_lossy(&sdp).to_string();
    match video_track(&uri, &text) {
        Ok(track) => (
            true,
            format!(
                "RTSP 可拉：{uri} · {} 载荷 {pt} · 预带参数集 {sets}",
                track.codec.name(),
                pt = track.payload_type,
                sets = if track.parameter_sets.is_empty() { "无（等 IDR 内联）" } else { "有" },
            ),
            Some(track.codec),
        ),
        // 这句里已经写清是"没有可用视频轨"还是"地址不对"，原样交出去
        Err(why) => (false, why, None),
    }
}

/// 过磅抓拍的兜底半边：开一条会话、解出**第一帧** JPEG 就走人。
///
/// 给没有 HTTP 抓图端点的机型（TP-LINK 那类 ONVIF 通但 GetSnapshotUri 回
/// ActionNotSupported 的）用：预览通道本来就能解出整帧，抓拍没必要另找一条 HTTP 路。
///
/// `budget` 必须明显大于子码流的一个 GOP（现场那台 I 帧间隔 50 ≈ 5 秒），否则每次都在
/// 等关键帧的路上超时。超时/解不出统一 `Err(中文短句)`，由抓拍那边按无抓拍降级。
pub fn capture_frame(target: &RtspTarget, budget: Duration) -> Result<Vec<u8>, String> {
    let stop = Arc::new(AtomicBool::new(false));
    let (mut session, track) = open_session(target, &stop)?;
    let mut player = Player::new(&track)?;
    let until = Instant::now() + budget;
    loop {
        if Instant::now() >= until {
            session.teardown();
            return Err(format!(
                "{} 秒内没从 RTSP 解出一帧：码流的关键帧间隔太长或这台机此刻没在出图",
                budget.as_secs()
            ));
        }
        let (video_channel, video_pt) = (session.video_channel, session.video_pt);
        match session.poll(Instant::now() + POLL_GAP)? {
            Some(RtspMsg::Interleaved { channel, packet }) => {
                let mut frames = player.on_packet(channel, video_channel, &packet, video_pt)?;
                if let Some(frame) = frames.pop() {
                    session.teardown();
                    return Ok(frame.jpeg);
                }
            }
            Some(RtspMsg::Response(head, _)) => {
                if head.status >= 400 {
                    session.teardown();
                    return Err(rtsp_failure("收流", &head));
                }
            }
            None => {}
        }
    }
}

// ============================================================ 推流线程

/// 一台机的一条流的线程内状态。
struct Player {
    stream: NalStream,
    renderer: Renderer,
    /// H.264 的 YUV→RGB 中转缓冲。放在这里而不是 `Renderer` 里：解码出来的那一帧还借着
    /// 解码器，同一时刻不能再从 `Renderer` 借一块 scratch 出来（见 [`Renderer::push`]）。
    rgb: Vec<u8>,
    /// H.265 的 4:2:0 平面 YUV → packed YCbCr 中转缓冲，理由同上。
    ycbcr: Vec<u8>,
    last_frame: Instant,
    seq: u64,
    // ---- 临时诊断（定位 8fps 到底卡在哪一段）：一个滚动 ~1 秒窗口内的计数，够定位就删。
    dbg_win_start: Instant,
    dbg_packets: u32,
    dbg_au: u32,
    dbg_frames: u32,
    dbg_decode_us: u128,
    /// 诊断：这一路实际订到的编码与最近一帧分辨率——分清「H.265 软解慢」还是「H.264 全尺寸压图慢」。
    dbg_codec: &'static str,
    dbg_w: u16,
    dbg_h: u16,
}

impl Player {
    fn new(track: &VideoTrack) -> Result<Self, String> {
        let mut renderer = Renderer::new(track.codec)?;
        renderer.set_parameter_sets(&track.parameter_sets);
        renderer.prime(&track.parameter_sets);
        Ok(Self {
            stream: NalStream::new(track.codec, track.hevc_donl),
            renderer,
            rgb: Vec::new(),
            ycbcr: Vec::new(),
            last_frame: Instant::now(),
            seq: 0,
            dbg_win_start: Instant::now(),
            dbg_packets: 0,
            dbg_au: 0,
            dbg_frames: 0,
            dbg_decode_us: 0,
            dbg_codec: track.codec.name(),
            dbg_w: 0,
            dbg_h: 0,
        })
    }

    /// 攒够 ~1 秒就把这一窗口的吞吐打到终端，然后清零。跑一次就能分清是「收得少」
    /// 「解得慢」还是「emit 慢 / 前端回调被拖」。定位完删掉这段。
    /// emit 的耗时与丢帧数从 [`FrameSlot`] 的原子计数读（emit 已挪到独立推流线程）。
    fn dbg_report(&mut self, code: &str, slot: &FrameSlot) {
        let el = self.dbg_win_start.elapsed();
        if el < std::time::Duration::from_millis(1000) {
            return;
        }
        let secs = el.as_secs_f64().max(0.001);
        let f = self.dbg_frames.max(1) as f64;
        let ef = slot.emit_frames.swap(0, Ordering::Relaxed).max(1) as f64;
        let emit_ms = slot.emit_us.swap(0, Ordering::Relaxed) as f64 / ef / 1000.0;
        let dropped = slot.dropped.swap(0, Ordering::Relaxed);
        eprintln!(
            "[cam-dbg {code} {} {}×{}] {:.1}s  收视频包={}  组帧={}  出帧={}（{:.1}fps）  每帧解码+压图={:.1}ms  每帧emit={:.1}ms  丢旧帧={}",
            self.dbg_codec,
            self.dbg_w,
            self.dbg_h,
            secs,
            self.dbg_packets,
            self.dbg_au,
            self.dbg_frames,
            self.dbg_frames as f64 / secs,
            self.dbg_decode_us as f64 / f / 1000.0,
            emit_ms,
            dropped,
        );
        self.dbg_win_start = Instant::now();
        self.dbg_packets = 0;
        self.dbg_au = 0;
        self.dbg_frames = 0;
        self.dbg_decode_us = 0;
    }

    /// 一个 `$` 包 → 可能出若干帧。RTCP 与音频通道直接忽略。
    fn on_packet(
        &mut self,
        channel: u8,
        video_channel: u8,
        packet: &[u8],
        pt: u8,
    ) -> Result<Vec<JpegFrame>, String> {
        let mut out = Vec::new();
        if channel != video_channel {
            return Ok(out);
        }
        let Some(rtp) = parse_rtp(packet) else {
            self.stream.dropped += 1;
            return Ok(out);
        };
        if rtp.payload_type != pt {
            return Ok(out);
        }
        self.dbg_packets += 1;
        for au in self.stream.feed(rtp.payload, rtp.timestamp, rtp.marker) {
            self.dbg_au += 1;
            if let Some(frame) = self.renderer.push(au, &mut self.rgb, &mut self.ycbcr)? {
                out.push(frame);
            }
        }
        Ok(out)
    }
}

/// **只推最新一帧**的信箱：解码线程 [`FrameSlot::put`] 覆盖还没被取走的旧帧，
/// 推流线程 [`FrameSlot::take`] 取走发 IPC。
///
/// 为什么这样治「主码流越看越延迟」：收包与解码留在一条线程里连续跑（一个包都不丢，
/// 绝不花屏），一旦 `app.emit` + WebView 绘制跟不上源帧率，被覆盖丢弃的是**已经解好的
/// JPEG 帧**——丢它毫无副作用。旧写法把 emit 塞在收包循环里，emit 一慢 socket 就停读、
/// TCP 缓冲越堆越深，延迟单调增长——那才是「卡顿」的真身，与机器算力无关。
struct FrameSlot {
    pending: Mutex<Option<CameraFrame>>,
    cv: Condvar,
    /// 诊断用：被覆盖丢弃的帧数、emit 累计耗时（µs）与 emit 次数。跨线程用原子计数。
    dropped: AtomicU64,
    emit_us: AtomicU64,
    emit_frames: AtomicU64,
}

impl FrameSlot {
    fn new() -> Self {
        Self {
            pending: Mutex::new(None),
            cv: Condvar::new(),
            dropped: AtomicU64::new(0),
            emit_us: AtomicU64::new(0),
            emit_frames: AtomicU64::new(0),
        }
    }

    /// 放入一帧，覆盖还没被取走的旧帧（被覆盖的那帧计入 `dropped`）。不阻塞。
    fn put(&self, frame: CameraFrame) {
        let mut guard = lock(&self.pending);
        if guard.replace(frame).is_some() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
        self.cv.notify_one();
    }

    /// 取走当前最新帧；没有就等。`stop` 置位且无待推帧时回 `None`，推流线程收尾。
    fn take(&self, stop: &AtomicBool) -> Option<CameraFrame> {
        let mut guard = lock(&self.pending);
        loop {
            if let Some(frame) = guard.take() {
                return Some(frame);
            }
            if stop.load(Ordering::SeqCst) {
                return None;
            }
            // 带超时地等：即便停止位没配上 notify，最多 POLL_GAP 后也会自行复查停止位。
            guard = self
                .cv
                .wait_timeout(guard, POLL_GAP)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
    }
}

/// 推流线程主体：只负责「取最新帧 → emit」。与收包/解码解耦，emit 再慢也拖不住 socket 读取。
fn emitter_loop(app: AppHandle, slot: Arc<FrameSlot>, stop: Arc<AtomicBool>) {
    while let Some(frame) = slot.take(&stop) {
        let at = Instant::now();
        let _ = app.emit(CAMERA_FRAME_EVENT, &frame);
        slot.emit_us
            .fetch_add(at.elapsed().as_micros() as u64, Ordering::Relaxed);
        slot.emit_frames.fetch_add(1, Ordering::Relaxed);
    }
}

/// 跑一趟完整的会话：握手 → 收流 → 推帧。回 `Err` 表示"这一趟废了，该重连"。
fn run_once(
    app: &AppHandle,
    live: &Arc<Mutex<StreamStatus>>,
    stop: &Arc<AtomicBool>,
    target: &RtspTarget,
    slot: &Arc<FrameSlot>,
) -> Result<(), String> {
    // 所有失败出口都过这里一次：漏一条，那一格就会停在"还在连"这种半截状态上——
    // 磅员看到的是一格不动的画面加一句过时的话。
    let why = match drive(live, stop, target, slot) {
        Ok(()) => return Ok(()),
        Err(why) => why,
    };
    if !stop.load(Ordering::SeqCst) {
        publish_error(app, live, &why);
    }
    Err(why)
}

fn drive(
    live: &Arc<Mutex<StreamStatus>>,
    stop: &Arc<AtomicBool>,
    target: &RtspTarget,
    slot: &Arc<FrameSlot>,
) -> Result<(), String> {
    touch(live, |s| {
        s.connected = false;
        s.phase = PHASE_CONNECTING.to_string();
        s.error = None;
    });
    let (mut session, track) = open_session(target, stop)?;
    let mut player = Player::new(&track)?;
    touch(live, |s| {
        s.connected = true;
        // 中途接入一条正在跑的流，手上没有 IDR 之前解出来的是花屏：明说在等关键帧，
        // 比给磅员一屏马赛克诚实。子码流 I 帧间隔 50，最多等几秒。
        s.phase = PHASE_KEYFRAME.to_string();
        s.error = None;
    });
    publish_status(live);

    let code = target.code.clone();
    // generation 由 acquire 在起线程之前写好，这一趟里不会再变（换了它 = 换了新的一路）。
    let generation = lock(live).generation;
    loop {
        if stop.load(Ordering::SeqCst) {
            session.teardown();
            return Ok(());
        }
        // 会话里这几项握手后就固定了，先抄成局部量再进 deliver：deliver 只要这两个
        // 数字，整条路径上 `session` 保持只读，收包与解帧之间就不会有借用冲突。
        let (video_channel, video_pt) = (session.video_channel, session.video_pt);
        let deadline = Instant::now() + POLL_GAP;
        match session.poll(deadline)? {
            Some(RtspMsg::Interleaved { channel, packet }) => {
                deliver(
                    live,
                    &code,
                    generation,
                    &mut player,
                    video_channel,
                    video_pt,
                    channel,
                    &packet,
                    slot,
                )?;
            }
            Some(RtspMsg::Response(head, _)) => {
                // 保活的响应。4xx/5xx 说明会话号已经不认了，重连一次比继续等有用。
                if head.status >= 400 {
                    if matches!(head.status, 501 | 405) && session.keepalive_method != "OPTIONS" {
                        session.keepalive_method = "OPTIONS";
                        continue;
                    }
                    return Err(rtsp_failure("保活", &head));
                }
            }
            // 半秒没人说话：什么都不做，让下面的钟去判"是真闲还是坏了"
            None => {}
        }
        // 这两件事每轮都查，不能只写在"没收到包"那一支里：包一直在来、但一帧都解不出来
        // （这台机不再发关键帧）的时候，那一支永远不响，那格就是一张冻住的画面。
        if session.keepalive_due() {
            session.keepalive()?;
        }
        if player.last_frame.elapsed() >= FRAME_STARVE {
            return Err(format!(
                "{} 秒没出一帧：可能掉线，或这台机的视频码流停了",
                FRAME_STARVE.as_secs()
            ));
        }
    }
}

/// 解出来的帧交给 [`FrameSlot`]（不再在本线程 emit）。阶段从"等关键帧"跳到"在流"的那一帧
/// 顺多发一次状态事件，其余帧只闷头累加计数——一秒十来帧全去惊动 IPC 会把通道挤满。
/// 真正的 `app.emit` 在独立推流线程 [`emitter_loop`] 里做：emit 或前端绘制慢时，
/// 被覆盖的是解好的 JPEG 帧，socket 读取绝不停，延迟不会往 TCP 缓冲里堆。
fn deliver(
    live: &Arc<Mutex<StreamStatus>>,
    code: &str,
    generation: u64,
    player: &mut Player,
    video_channel: u8,
    video_pt: u8,
    channel: u8,
    packet: &[u8],
    slot: &Arc<FrameSlot>,
) -> Result<(), String> {
    let t_decode = Instant::now();
    let frames = player.on_packet(channel, video_channel, packet, video_pt)?;
    player.dbg_decode_us += t_decode.elapsed().as_micros();
    for f in frames {
        player.dbg_frames += 1;
        player.seq += 1;
        player.last_frame = Instant::now();
        let seq = player.seq;
        let at = crate::db::migrate::now_iso();
        let bytes = f.jpeg.len();
        let (w, h) = (f.width, f.height);
        player.dbg_w = w;
        player.dbg_h = h;
        let payload = CameraFrame {
            code: code.to_string(),
            data_url: format!("data:image/jpeg;base64,{}", camera::base64_standard(&f.jpeg)),
            width: w,
            height: h,
            seq,
            generation,
            bytes,
            at: at.clone(),
        };
        // 状态记的是「解到第几帧」，留在解码线程；IPC 交给推流线程，emit 慢不拖累收包。
        let mut streaming = false;
        touch(live, |s| {
            s.frame_count = s.frame_count.saturating_add(1);
            s.width = w;
            s.height = h;
            s.last_frame_at = Some(at);
            if s.phase != PHASE_STREAMING {
                s.phase = PHASE_STREAMING.to_string();
                // 上一趟留下的错（例如刚重连回来）到这里就该收掉：画面都在动了，
                // 还挂着"连接失败"比什么都不写更坏。
                s.error = None;
                streaming = true;
            }
        });
        if streaming {
            publish_status(live);
        }
        slot.put(payload);
    }
    player.dbg_report(code, slot);
    Ok(())
}

// ============================================================ 状态与托管

/// 一帧的推送载荷。`dataUrl` 直接喂 `<img>`，不接 asset 协议、不动 CSP。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraFrame {
    pub code: String,
    pub data_url: String,
    pub width: u16,
    pub height: u16,
    /// 本**趟会话**内的序号，从 1 开始。重连一次就换一个 generation，
    /// 所以界面要比的是 (generation, seq)——只比 seq 会把自己冻在重连前那一帧上。
    pub seq: u64,
    pub generation: u64,
    pub bytes: usize,
    pub at: String,
}

/// 一路流的实时状态：`camera_stream_status` 的数据源，也是那一格右下角那行小字的数据源。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStatus {
    pub code: String,
    /// 线程在跑（还没被最后一次 release 收走）
    pub running: bool,
    /// 此刻会话是否连着
    pub connected: bool,
    /// [`PHASE_CONNECTING`] / [`PHASE_KEYFRAME`] / [`PHASE_STREAMING`] / [`PHASE_ERROR`]
    pub phase: String,
    pub generation: u64,
    pub started_at: String,
    pub frame_count: u64,
    pub width: u16,
    pub height: u16,
    pub last_frame_at: Option<String>,
    pub error: Option<String>,
    /// 有几个界面在订这一路（工作台一格 + 放大弹窗 = 2）。归零才真停线程。
    pub refs: u32,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 改状态，**不发事件**（发不发由调用方看是不是"看得见的问题"变了）。
/// 一秒十来帧的 frame_count 累加就走这条路，别每次都惊动 IPC。
fn touch(live: &Arc<Mutex<StreamStatus>>, f: impl FnOnce(&mut StreamStatus)) {
    let mut g = lock(live);
    f(&mut g);
}

fn publish_status(live: &Arc<Mutex<StreamStatus>>) {
    let snap = lock(live).clone();
    // 事件在锁外发：持锁 emit 等于让 JS 侧的同步回调有机会反过来抢同一把锁
    if let Some(app) = APP.with(|slot| slot.borrow().clone()) {
        let _ = app.emit(CAMERA_STATUS_EVENT, &snap);
    }
}

/// 出错时的一次推送：阶段、connected、error 一起改完再发，界面不会看见
/// "phase=error 而 connected 还是 true"那种半截状态。
fn publish_error(app: &AppHandle, live: &Arc<Mutex<StreamStatus>>, why: &str) {
    touch(live, |s| {
        s.connected = false;
        s.phase = PHASE_ERROR.to_string();
        s.error = Some(why.to_string());
    });
    let snap = lock(live).clone();
    let _ = app.emit(CAMERA_STATUS_EVENT, &snap);
}

thread_local! {
    /// `publish_status` 只要一个 AppHandle 就能发事件；流线程起手时存一份，
    /// 免得给每个内部函数都多挂一个 app 参数。
    static APP: std::cell::RefCell<Option<AppHandle>> = const { std::cell::RefCell::new(None) };
}

/// 一路活的会话（线程 + 停止位 + 引用计数 + 建会话时的台账配置指纹）。
struct Entry {
    stop: Arc<AtomicBool>,
    joiner: Option<JoinHandle<()>>,
    refs: u32,
    live: Arc<Mutex<StreamStatus>>,
    /// 建这条会话时台账里这台相机的配置快照（见 `fingerprint_of`）。
    /// 配置一变就得停旧起新，否则改了 RTSP 地址/端口/口令还在连旧的那台。
    fingerprint: String,
}

/// Tauri 托管状态：`app.manage(camera_stream::CameraStreamHub::default())`。
/// 应用退出前调 [`CameraStreamHub::shutdown`] 收线程（见 `lib.rs` 的 `RunEvent::Exit` 分支）。
#[derive(Clone, Default)]
pub struct CameraStreamHub {
    inner: Arc<Mutex<HubState>>,
}

#[derive(Default)]
struct HubState {
    entries: HashMap<String, Entry>,
    generation: u64,
}

/// 一次 `acquire` 的决策：复用旧会话（引用 +1），还是按新配置重建。
/// 抽成纯判定是为了能离线钉住「配置一变就重建、且继承旧引用数」这条契约。
#[derive(Debug)]
enum AcquirePlan {
    Reuse(u32),
    Rebuild { inherited_refs: u32 },
}

impl HubState {
    fn plan_acquire(&self, code: &str, fingerprint: &str) -> AcquirePlan {
        let alive = self
            .entries
            .get(code)
            .is_some_and(|e| lock(&e.live).running);
        if alive {
            if let Some(e) = self.entries.get(code) {
                return if e.fingerprint == fingerprint {
                    AcquirePlan::Reuse(e.refs.saturating_add(1))
                } else {
                    // 配置变了：旧订阅者不会重复 start，把他们的引用数迁到新会话，
                    // 否则他们随后 stop 一次就把新会话提前关了。
                    AcquirePlan::Rebuild { inherited_refs: e.refs.max(1) }
                };
            }
        }
        AcquirePlan::Rebuild { inherited_refs: 1 }
    }
}

impl CameraStreamHub {
    pub fn snapshot(&self, code: &str) -> Option<StreamStatus> {
        let g = lock(&self.inner);
        let entry = g.entries.get(code)?;
        let mut s = lock(&entry.live).clone();
        s.refs = entry.refs;
        Some(s)
    }

    /// 订一路流：活会话且配置没变就只是引用 +1，否则按最新台账起线程。
    ///
    /// 引用计数是 React 那侧的现实逼出来的：工作台一格 + 放大弹窗两处同看一台机，
    /// 关弹窗不该把工作台那一格的画面也停掉。
    /// 配置变更时（如改了 RTSP 地址/端口/口令）活会话不能复用：停旧线程，把旧订阅者的
    /// 引用数迁到新会话上，避免他们随后 stop 时把新会话提前关掉。
    fn acquire(
        &self,
        app: &AppHandle,
        target: RtspTarget,
        fingerprint: String,
    ) -> Result<StreamStatus, String> {
        let mut guard = lock(&self.inner);
        let code = target.code.clone();
        // `running` 由线程自己在退出前置假，所以它是"这条会话还活着"的唯一凭据。
        let initial_refs = match guard.plan_acquire(&code, &fingerprint) {
            AcquirePlan::Reuse(refs) => {
                if let Some(entry) = guard.entries.get_mut(&code) {
                    entry.refs = refs;
                    // 先抄成局部量：闭包借的是 `entry.live`，再在闭包里读 `entry.refs`
                    // 就等于同一时刻把整个 entry 借两遍。
                    // 存进 live 里那份：状态事件由流线程自己发，它读的是这一份。
                    touch(&entry.live, |s| s.refs = refs);
                    let mut s = lock(&entry.live).clone();
                    s.refs = refs;
                    return Ok(s);
                }
                1
            }
            AcquirePlan::Rebuild { inherited_refs } => inherited_refs,
        };
        if let Some(dead) = guard.entries.remove(&code) {
            // 线程已经不在了却还占着一路（解码器崩过一次被兜住）：不摘掉它，
            // 下面根本不会起重建的那条，这一格就永远停在"报错"直到重启程序。
            dead.stop.store(true, Ordering::SeqCst);
            if let Some(j) = dead.joiner {
                let _ = j.join();
            }
        }
        guard.generation = guard.generation.wrapping_add(1);
        let generation = guard.generation;
        let started_at = crate::db::migrate::now_iso();
        let live = Arc::new(Mutex::new(StreamStatus {
            code: code.clone(),
            running: true,
            connected: false,
            phase: PHASE_CONNECTING.to_string(),
            generation,
            started_at,
            refs: initial_refs,
            ..StreamStatus::default()
        }));
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = stop.clone();
        let thread_live = live.clone();
        // 线程要的是一个**自己owns**的 AppHandle：直接把 `&app` 带进 `move` 闭包，
        // 闭包捕获的就是那个借用，过不了 spawn 要求的 'static。
        let thread_app = app.clone();
        let joiner = std::thread::Builder::new()
            .name(format!("camera-rtsp-{code}"))
            .spawn(move || stream_loop(thread_app, &thread_live, &thread_stop, &target))
            .map_err(|_| "起不了画面线程（系统线程资源不足，重启程序再试）".to_string())?;
        guard.entries.insert(
            code.clone(),
            Entry {
                stop,
                joiner: Some(joiner),
                refs: initial_refs,
                live: live.clone(),
                fingerprint,
            },
        );
        let snap = lock(&live).clone();
        Ok(snap)
    }

    /// 台账配置变了：停掉这一路旧会话。前端收到 `device://config-changed` 会重订，
    /// 所以这里不把旧引用数迁给谁；直接收线程、发一条 running=false 的状态（不报 error）
    /// 让旧画面不再被当作仍在流。没有这一路时返回 false。
    pub fn invalidate(&self, app: &AppHandle, code: &str) -> bool {
        let mut guard = lock(&self.inner);
        let Some(entry) = guard.entries.remove(code) else { return false };
        entry.stop.store(true, Ordering::SeqCst);
        if let Some(j) = entry.joiner {
            let _ = j.join();
        }
        let mut status = lock(&entry.live).clone();
        status.running = false;
        status.connected = false;
        status.refs = 0;
        status.phase = PHASE_CONNECTING.to_string();
        status.error = None;
        // 事件在锁外发：持锁 emit 等于让 JS 侧的同步回调有机会反过来抢同一把锁
        drop(guard);
        let _ = app.emit(CAMERA_STATUS_EVENT, &status);
        true
    }

    /// 退订一路。引用归零才停线程并**等它退出**：RTSP 会话留在摄像机侧不管，
    /// 几次开关之后就是"这台机的连接数满了"。
    fn release(&self, code: &str) -> Option<StreamStatus> {
        let mut guard = lock(&self.inner);
        let refs = match guard.entries.get_mut(code) {
            None => return None,
            Some(e) => {
                e.refs = e.refs.saturating_sub(1);
                e.refs
            }
        };
        if refs > 0 {
            let entry = guard.entries.get(code)?;
            touch(&entry.live, |s| s.refs = refs);
            let mut s = lock(&entry.live).clone();
            s.refs = refs;
            return Some(s);
        }
        let entry = guard.entries.remove(code)?;
        entry.stop.store(true, Ordering::SeqCst);
        // 读线程只锁自己那一份 live、不锁 inner，所以这里可以持着 inner 直接 join
        if let Some(j) = entry.joiner {
            let _ = j.join();
        }
        // 状态在 join 之后才取：线程收尾时写的 running/connected=false 要带回去，
        // 否则界面拿到的是"还在流"，而这一路其实已经停了。
        let mut status = lock(&entry.live).clone();
        status.running = false;
        status.connected = false;
        status.refs = 0;
        Some(status)
    }

    /// 应用退出时调用：所有流一起收。
    pub fn shutdown(&self) {
        let mut guard = lock(&self.inner);
        let codes: Vec<String> = guard.entries.keys().cloned().collect();
        for code in codes {
            if let Some(entry) = guard.entries.remove(&code) {
                entry.stop.store(true, Ordering::SeqCst);
                if let Some(j) = entry.joiner {
                    let _ = j.join();
                }
            }
        }
    }
}

/// 认证被摄像机拒绝（RTSP 401/403）的判据。跟着 [`rtsp_failure`] 里那句固定说法
/// 「…被拒绝（RTSP 40x）…」——这类失败重连也进不去，只会每趟再撞几次 401，
/// 把海康的"登录失败次数"堆到锁定阈值（默认约 7 次锁 30 分钟）。措辞一改要同步这里，
/// 契约测试 `auth_rejection_is_the_one_failure_we_stop_retrying_on` 正钉着这对耦合。
pub fn is_auth_failure(why: &str) -> bool {
    why.contains("被拒绝（RTSP 401") || why.contains("被拒绝（RTSP 403")
}

/// 线程主体：失败就退避重连，直到被要求停止。**认证被拒是唯一例外**——
/// 那种失败重连进不去，继续只会把相机账号撞锁，所以当场停在错误态、不再重连。
fn stream_loop(
    app: AppHandle,
    live: &Arc<Mutex<StreamStatus>>,
    stop: &Arc<AtomicBool>,
    target: &RtspTarget,
) {
    APP.with(|slot| *slot.borrow_mut() = Some(app.clone()));
    // 收包/解码与 emit 拆成两条线程，中间只放「最新一帧」的信箱 [`FrameSlot`]：
    // emit 或 WebView 绘制跟不上时，被覆盖的是解好的 JPEG 帧，socket 读取绝不停——
    // 延迟不再往 TCP 缓冲里堆。这是「主码流越看越卡」的正解，与本机算力无关。
    let frames = Arc::new(FrameSlot::new());
    let emitter = {
        let emit_app = app.clone();
        let emit_stop = stop.clone();
        let emit_frames = frames.clone();
        std::thread::Builder::new()
            .name(format!("camera-emit-{}", target.code))
            .spawn(move || emitter_loop(emit_app, emit_frames, emit_stop))
            .ok()
    };
    let mut streak = 0u32;
    while !stop.load(Ordering::SeqCst) {
        let held = Instant::now();
        // 第三方解码库的转换函数里有 assert（尺寸、色彩格式对不上就 panic）。崩了
        // 只能带走这一路画面，不能让它连状态都不落——那一格会一直显示"在流"。
        match catch_unwind(AssertUnwindSafe(|| run_once(&app, live, stop, target, &frames))) {
            Ok(Ok(())) => break,
            Ok(Err(why)) => {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                // 口令/权限不对：run_once 已把这一格标成错误态并写了原因；这里补一句
                // "已停止重连"就跳出。继续重连每趟都要再撞几次 401，好账号会被海康锁死。
                if is_auth_failure(&why) {
                    publish_error(&app, live, &format!("{why}（已停止重连，避免继续触发相机端登录锁定）"));
                    break;
                }
                // 撑过 30 秒说明这台机平时是好的，这次只是抖了一下：退避重新算起，
                // 否则连着开几天之后任何一次掉线都要等满 15 秒。
                if held.elapsed() >= Duration::from_secs(30) {
                    streak = 0;
                }
                streak = streak.saturating_add(1);
                // 退避：连着失败就越等越久。磅员盯着的那格已经写着原因了，
                // 这里只决定"什么时候再试一次"，不额外刷屏。
                let gap = RETRY_GAP.saturating_mul(streak.min(8)).min(RETRY_MAX);
                let deadline = Instant::now() + gap;
                while Instant::now() < deadline && !stop.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
            Err(_) => {
                publish_error(
                    &app,
                    live,
                    "解画面时崩了一次，已停掉这一路（称重与开票不受影响）：重新打开这一格即可再试",
                );
                break;
            }
        }
    }
    // 收推流线程：置停止位并唤醒可能卡在 condvar 上的它，再 join。放在写 running=false 之前，
    // 保证这一路退出时不留下一条还在 emit 的野线程（否则重开同一 code 会两线程抢着推帧）。
    stop.store(true, Ordering::SeqCst);
    frames.cv.notify_all();
    if let Some(j) = emitter {
        let _ = j.join();
    }
    touch(live, |s| {
        s.running = false;
        s.connected = false;
    });
    APP.with(|slot| *slot.borrow_mut() = None);
}

fn hub_of(app: &AppHandle) -> Result<CameraStreamHub, String> {
    app.try_state::<CameraStreamHub>()
        .map(|h| (*h).clone())
        .ok_or_else(|| "画面通道未托管：lib.rs 里缺 app.manage(camera_stream::CameraStreamHub::default())".to_string())
}

// ============================================================ 命令层

/// 一路 RTSP 会话依赖的台账配置指纹。凡是会影响"连哪台、怎么连"的字段都在 `config_json`
/// 里（host / user / password / snapshotUrl / previewUrl / rtspUrl / rtspPort / auth /
/// onvifPath），口令若哪天拆进 `secret_json` 也要一并拼进来——台账一改，活会话的指纹就
/// 对不上，下次开流自动停旧起新。
pub(crate) fn fingerprint_of(row: &camera::LiveRow) -> String {
    format!(
        "{}|{}|{}",
        row.code,
        row.config_json,
        row.secret_json.clone().unwrap_or_default()
    )
}

/// 设备配置写命令提交后调用：停掉这一路可能还在用旧参数的 RTSP 会话。
/// 前端收到 `device://config-changed` 会重新订阅并按新台账开流。
pub fn invalidate_stream(app: &AppHandle, code: &str) {
    if let Ok(hub) = hub_of(app) {
        hub.invalidate(app, code);
    }
    // 台账一改，之前解析出的云台端点（端口/路径/profile）可能已失效：清缓存，下次重探。
    crate::onvif::invalidate_ptz(code);
}

/// 打开一路预览：**一条 RTSP 会话 + 一个解码线程**，之后画面靠事件推，前端不再轮询。
///
/// 重复调用是安全的：同一个 `code` 且配置未变时只有一条会话，多出来的订阅只把引用计数加一；
/// 配置已变则停旧起新、继承旧引用数，保证改完参数不必重启程序就能看到新画面。
/// 台账非法（Mock 档 / 已停用 / 本机 USB 机 / 认不出该怎么拉流）一律 `Err(中文短句)`，
/// 由那一格显示在自己的框里——不弹框、不拦称重（04 §4.2 失败降级）。
#[command]
pub async fn camera_stream_start(app: AppHandle, code: String) -> Result<StreamStatus, String> {
    let row = crate::orders::read_only(&app, move |conn| {
        camera::live_preview_row(conn, &code)
    }, "摄像机预览配置")
        .await?;
    let target = rtsp_target(&row)?;
    let fingerprint = fingerprint_of(&row);
    hub_of(&app)?.acquire(&app, target, fingerprint)
}

/// 退订一路（引用归零才真停线程并等它退出）。没在流时回 `None`，不报错。
#[command]
pub async fn camera_stream_stop(app: AppHandle, code: String) -> Result<Option<StreamStatus>, String> {
    let hub = hub_of(&app)?;
    Ok(hub.release(&code))
}

/// 纯内存快照，不碰网络、不碰库：界面重挂载时用它把"这一路现在怎么样"捡回来。
#[command]
pub fn camera_stream_status(app: AppHandle, code: String) -> Result<Option<StreamStatus>, String> {
    Ok(hub_of(&app)?.snapshot(&code))
}

// ============================================================ 测试
//
// `Session::call` 的认证回退是纯网络状态机，集成测试（tests/）够不着私有项，
// 这里用本机回环上的假相机把它钉死。四条剧本对应四个真坑：
//  - 相机在 401 后关掉这条 TCP：必须换连接**从头**再走质询（旧 nonce 绑旧连接，
//    搬过去必吃 401——这正是现场"口令没错却报 DESCRIBE 被拒绝"的那条路径）；
//  - 同连接上 401 回了**新** nonce（stale/轮换）：照新的再答一趟；
//  - 同一个质询答过还是 401：口令/权限层面的拒绝，就地交出状态码，绝不无限重打
//    （海康把每次 401 计进登录失败次数，兜圈子会把好账号撞进锁定）；
//  - 一个 401 里**并列**给了 Basic 与 Digest（TP-LINK 实测）：只挑一条去答会赌错，
//    答错那种就换另一种，两种都答过仍 401 才算被拒。

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn target(port: u16) -> RtspTarget {
        RtspTarget {
            code: "cam1".into(),
            host: "127.0.0.1".into(),
            port,
            path: "/Streaming/Channels/102".into(),
            user: Some("admin".into()),
            password: Some("pw".into()),
        }
    }

    /// 假相机的一条"剧本"：收到请求 → 回 `status_line`（可带一到两条质询）→ 要不要掐线。
    /// `chals` 是并列的 `WWW-Authenticate` 头，空切片表示不带——一台机同时报 Basic 和 Digest
    /// 是这个模块里唯一需要复现的真实形状（TP-LINK 现场实测），单条字段表达不了。
    struct Step {
        status_line: &'static str,
        chals: &'static [&'static str],
        close_after: bool,
    }

    fn read_request(sock: &mut TcpStream) -> String {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 512];
        loop {
            match sock.read(&mut tmp) {
                Ok(0) => return String::new(),
                Ok(n) => {
                    buf.extend_from_slice(&tmp[..n]);
                    if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        return String::from_utf8_lossy(&buf).to_string();
                    }
                }
                Err(e) if e.kind() == ErrorKind::TimedOut || e.kind() == ErrorKind::WouldBlock => {}
                Err(_) => return String::new(),
            }
        }
    }

    /// 起一个假相机：按剧本逐条回包，并记录每一趟收到的请求原文。
    /// 回 `(端口, 请求记录, 线程)`：listener 归线程持有，测试结束时随线程一起放掉。
    fn fake_camera(steps: Vec<Step>) -> (u16, Arc<Mutex<Vec<String>>>, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        let h = std::thread::spawn(move || {
            let mut steps = steps.into_iter();
            for conn in listener.incoming() {
                let Ok(mut sock) = conn else { break };
                let _ = sock.set_read_timeout(Some(Duration::from_secs(5)));
                loop {
                    let Some(step) = steps.next() else { return };
                    let req = read_request(&mut sock);
                    if req.is_empty() {
                        return;
                    }
                    seen2.lock().unwrap().push(req);
                    let mut resp = format!("RTSP/1.0 {}\r\nCSeq: 1\r\n", step.status_line);
                    for ch in step.chals {
                        resp.push_str(&format!("WWW-Authenticate: {ch}\r\n"));
                    }
                    resp.push_str("\r\n");
                    if sock.write_all(resp.as_bytes()).is_err() {
                        return;
                    }
                    if step.close_after {
                        drop(sock);
                        break;
                    }
                }
            }
        });
        (port, seen, h)
    }

    fn call_with(port: u16) -> Result<(HttpHead, Vec<u8>), String> {
        let stop = Arc::new(AtomicBool::new(false));
        let mut session = Session::new(target(port), stop)?;
        let uri = session.target.uri();
        session.call("DESCRIBE", &uri, &[("Accept", "application/sdp")])
    }

    #[test]
    fn reconnect_after_close_redoes_the_challenge_from_scratch() {
        // 剧本：第一趟 401（nonce=A）后相机掐线；新连接上客户端必须**不带**旧质询
        // 重新匿名 DESCRIBE，相机回 401（nonce=B），带 B 的应答重打 → 200。
        let (port, seen, _h) = fake_camera(vec![
            Step {
                status_line: "401 Unauthorized",
                chals: &[r#"Digest realm="IP Camera", nonce="A""#],
                close_after: true,
            },
            Step {
                status_line: "401 Unauthorized",
                chals: &[r#"Digest realm="IP Camera", nonce="B""#],
                close_after: false,
            },
            Step { status_line: "200 OK", chals: &[], close_after: false },
        ]);
        let (head, _) = call_with(port).expect("换连接从头重走质询后应能拿到 200");
        assert_eq!(head.status, 200);
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 3);
        assert!(!seen[1].contains("Authorization"), "新连接第一趟不许搬旧 nonce：{}", seen[1]);
        assert!(seen[2].contains(r#"nonce="B""#), "第二趟应答要签在新 nonce 上：{}", seen[2]);
    }

    #[test]
    fn rotated_challenge_on_same_socket_is_answered_not_surrendered() {
        // 同一条连接上 401 回了个**新**质询（stale/轮换）：照新的再答一趟，别当认证被拒就地放弃。
        let (port, seen, _h) = fake_camera(vec![
            Step {
                status_line: "401 Unauthorized",
                chals: &[r#"Digest realm="IP Camera", nonce="A""#],
                close_after: false,
            },
            Step {
                status_line: "401 Unauthorized",
                chals: &[r#"Digest realm="IP Camera", nonce="B""#],
                close_after: false,
            },
            Step { status_line: "200 OK", chals: &[], close_after: false },
        ]);
        let (head, _) = call_with(port).expect("新质询要重签再打");
        assert_eq!(head.status, 200);
        assert_eq!(seen.lock().unwrap().len(), 3, "同一条连接就该走完三轮");
    }

    #[test]
    fn same_challenge_twice_surrenders_instead_of_banging_the_lock() {
        // 同一个质询答过仍是 401：这就是口令/权限被拒，第三趟都不许发——
        // 多发一趟，相机的登录失败计数就多叠一次。
        let (port, seen, _h) = fake_camera(vec![
            Step {
                status_line: "401 Unauthorized",
                chals: &[r#"Digest realm="IP Camera", nonce="A""#],
                close_after: false,
            },
            Step {
                status_line: "401 Unauthorized",
                chals: &[r#"Digest realm="IP Camera", nonce="A""#],
                close_after: false,
            },
        ]);
        let (head, _) = call_with(port).expect("401 原样交回，不该报错");
        assert_eq!(head.status, 401);
        assert!(is_auth_failure(&rtsp_failure("DESCRIBE", &head)));
        assert_eq!(seen.lock().unwrap().len(), 2, "同一个质询只答一次");
    }

    #[test]
    fn basic_challenge_is_answered_with_basic_credentials() {
        // 现场那台 TP-LINK（192.168.1.60）只回 `Basic realm="TP-LINK IP-Camera"`，
        // 台账里 ONVIF 检测填的却是 digest。旧客户端认不出 Basic，直接一句"质询不是 Digest"
        // 把一台口令正确、能出画面的相机报成认证失败。
        let (port, seen, _h) = fake_camera(vec![
            Step {
                status_line: "401 Unauthorized",
                chals: &[r#"Basic realm="TP-LINK IP-Camera""#],
                close_after: false,
            },
            Step { status_line: "200 OK", chals: &[], close_after: false },
        ]);
        let (head, _) = call_with(port).expect("Basic 质询要答得出去");
        assert_eq!(head.status, 200);
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2, "匿名一趟 + Basic 应答一趟");
        assert!(!seen[0].contains("Authorization"), "第一趟照旧匿名试探：{}", seen[0]);
        assert!(
            seen[1].contains("Authorization: Basic YWRtaW46cHc="),
            "Basic 就是把 user:password 原样 base64，不该去签 nonce：{}",
            seen[1]
        );
    }

    #[test]
    fn basic_challenge_answered_once_too() {
        // Basic 没有 nonce，判"答过没答过"只能看这趟带的头。答了还是 401＝口令/权限被拒，
        // 就地交出，绝不循环——和 Digest 那条同一个道理。
        let (port, seen, _h) = fake_camera(vec![
            Step {
                status_line: "401 Unauthorized",
                chals: &[r#"Basic realm="IP-Camera""#],
                close_after: false,
            },
            Step {
                status_line: "401 Unauthorized",
                chals: &[r#"Basic realm="IP-Camera""#],
                close_after: false,
            },
        ]);
        let (head, _) = call_with(port).expect("401 原样交回，不该报错");
        assert_eq!(head.status, 401);
        assert!(is_auth_failure(&rtsp_failure("DESCRIBE", &head)));
        assert_eq!(seen.lock().unwrap().len(), 2, "同一个质询只答一次");
    }

    #[test]
    fn a_challenge_that_is_neither_digest_nor_basic_says_which() {
        // 认不出的方案（NTLM/Negotiate 那类）要给一句能照着查的话，而不是"401"了事。
        let (port, _seen, _h) = fake_camera(vec![Step {
            status_line: "401 Unauthorized",
            chals: &["Negotiate TlRMTVNTUAABAAAAl4I4"],
            close_after: false,
        }]);
        let err = call_with(port).expect_err("既不支持的方案不该被当成认证成功");
        assert!(err.contains("既不是 Digest 也不是 Basic"), "回话要点名方案：{err}");
        assert!(err.contains("Negotiate"), "回话要带上相机实际给的那句：{err}");
    }

    #[test]
    fn dual_challenge_switches_from_the_rejected_scheme_to_the_other_one() {
        // 现场那台 TP-LINK 的一个 401 里**并列**回了 Basic 与 Digest（两次抓包各看到一条，
        // 说明两条都在，只是 `HttpHead.www_authenticate` 同名头只留最后一个）。
        // 只照第一条去答＝赌运气：赌错就好端端把一台能出画面的机报成"认证被拒"。
        // 剧本：匿名 → 401(digest A + basic) → 答 digest → 又原样退回 → 换 basic → 200。
        let both: &[&str] = &[
            r#"Digest realm="TP-LINK IP-Camera", nonce="A""#,
            r#"Basic realm="TP-LINK IP-Camera""#,
        ];
        let (port, seen, _h) = fake_camera(vec![
            Step { status_line: "401 Unauthorized", chals: both, close_after: false },
            Step { status_line: "401 Unauthorized", chals: both, close_after: false },
            Step { status_line: "200 OK", chals: &[], close_after: false },
        ]);
        let (head, _) = call_with(port).expect("digest 被拒后要用 basic 再答一趟");
        assert_eq!(head.status, 200);
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 3, "匿名 + 两种方案各一趟：{seen:?}");
        assert!(seen[1].contains("Authorization: Digest"), "先试设备给的第一个方案：{}", seen[1]);
        assert!(
            seen[2].contains("Authorization: Basic YWRtaW46cHc="),
            "同一种被原样退回就得换并列的另一种：{}",
            seen[2]
        );
    }

    #[test]
    fn both_schemes_answered_still_surrenders_after_three_requests() {
        // 两种都答过还是 401：这就是口令/权限被拒，第四趟都不许发（相机的失败计数经不起兜圈）。
        let both: &[&str] = &[
            r#"Digest realm="IP-Camera", nonce="A""#,
            r#"Basic realm="IP-Camera""#,
        ];
        let (port, seen, _h) = fake_camera(vec![
            Step { status_line: "401 Unauthorized", chals: both, close_after: false },
            Step { status_line: "401 Unauthorized", chals: both, close_after: false },
            Step { status_line: "401 Unauthorized", chals: both, close_after: false },
        ]);
        let (head, _) = call_with(port).expect("401 原样交回，不该报错");
        assert_eq!(head.status, 401);
        assert!(is_auth_failure(&rtsp_failure("DESCRIBE", &head)));
        assert_eq!(seen.lock().unwrap().len(), 3, "匿名 + 两种方案，到此为止");
    }

    #[test]
    fn config_change_rebuilds_session_and_inherits_refs() {
        // 改了 RTSP 地址/端口/口令后，活会话不能因为 code 没变就被复用；
        // 同时旧订阅者的引用数要迁到新会话，免得他们 stop 时把新会话提前关掉。
        let mut state = HubState::default();
        state.entries.insert(
            "cam1".into(),
            Entry {
                stop: Arc::new(AtomicBool::new(false)),
                joiner: None,
                refs: 2,
                live: Arc::new(Mutex::new(StreamStatus {
                    code: "cam1".into(),
                    running: true,
                    ..StreamStatus::default()
                })),
                fingerprint: "cfg-A".into(),
            },
        );
        assert!(matches!(state.plan_acquire("cam1", "cfg-A"), AcquirePlan::Reuse(3)));
        match state.plan_acquire("cam1", "cfg-B") {
            AcquirePlan::Rebuild { inherited_refs } => assert_eq!(inherited_refs, 2),
            other => panic!("配置变了必须重建，实际 {other:?}"),
        }
        // 会话已经死了（线程自己退出）：无论指纹相同与否都重建，引用数归 1
        lock(&state.entries["cam1"].live).running = false;
        match state.plan_acquire("cam1", "cfg-B") {
            AcquirePlan::Rebuild { inherited_refs } => assert_eq!(inherited_refs, 1),
            other => panic!("死会话必须重建，实际 {other:?}"),
        }
    }

    fn slot_frame(seq: u64) -> CameraFrame {
        CameraFrame {
            code: "cam1".into(),
            data_url: format!("data:image/jpeg;base64,{seq}"),
            width: 8,
            height: 8,
            seq,
            generation: 1,
            bytes: 1,
            at: String::new(),
        }
    }

    #[test]
    fn frame_slot_keeps_only_the_newest_frame() {
        // 「只推最新帧」的核心契约：解码跑在 emit 前面时，被覆盖丢弃的是**已解好的 JPEG 帧**
        // （不碰解码链，绝不花屏），take 永远拿到最新那一帧，旧帧计入 dropped——
        // 这正是「主码流越看越延迟」的正解：emit 追不上时丢帧，而不是把积压堆回 TCP。
        let slot = FrameSlot::new();
        let stop = AtomicBool::new(false);
        slot.put(slot_frame(1));
        slot.put(slot_frame(2));
        slot.put(slot_frame(3));
        let got = slot.take(&stop).expect("有帧就该取到");
        assert_eq!(got.seq, 3, "必须取到最新一帧，不是最早的：{}", got.seq);
        assert_eq!(slot.dropped.load(Ordering::Relaxed), 2, "1、2 被覆盖丢弃");
        // 取空之后再 put/take：没有积压就不算丢帧，仍能正常取到新帧
        slot.put(slot_frame(4));
        assert_eq!(slot.take(&stop).unwrap().seq, 4);
        assert_eq!(slot.dropped.load(Ordering::Relaxed), 2, "取空后覆盖数为 0，不该虚增");
    }

    #[test]
    fn frame_slot_take_returns_none_once_stopped() {
        // 停止位 + 空信箱：take 必须立刻收尾回 None，推流线程才能退出（否则 stream_loop join 卡死）。
        let slot = FrameSlot::new();
        let stop = AtomicBool::new(true);
        assert!(slot.take(&stop).is_none(), "已停止且无待推帧时不该再等");
    }
}
