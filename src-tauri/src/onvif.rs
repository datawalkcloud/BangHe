//! ONVIF（Profile S）：内网摄像机的**统一发现**与**取流参数探测**（04 §4.1 方案 E）
//!
//! ## 这一层解决什么
//!
//! [`crate::camera`] 的抓拍与 [`crate::camera_stream`] 的实时画面都只认台账里的
//! `host` + `snapshotUrl` + `rtspUrl` 这几个键，与品牌无关。问题在**这几个键怎么来**：
//!  - 海康有 ISAPI 的固定形状（`/ISAPI/Streaming/channels/101/picture`），所以
//!    `detect_hikvision` 能靠一次 `deviceInfo` 把端口/认证/路径全套出来；
//!  - 大华、宇视、TP-LINK、OpenIPC 这类没有统一形状，此前只能让现场照文档手抄四栏，
//!    抄错一位就是一条 404，而磅房那边只会看到「无抓拍」。
//!
//! ONVIF 是这些厂商都实现了的公共分母：一次 `GetProfiles` + `GetSnapshotUri` +
//! `GetStreamUri` 就能拿到**这台机自己承认的**抓拍地址与拉流地址，不必猜厂商路径。
//! 再加上 WS-Discovery（UDP 组播探针），现场连 IP 都不必事先知道——扫描即出列表。
//!
//! **产出只有台账里那几把键**（`host`/`port`/`snapshotUrl`/`previewUrl`/`rtspUrl`/
//! `rtspPort`/`auth` + 用户口令），与海康探测同形。抓拍、预览、联机测试三条既有通道
//! **一行都不用改**：ONVIF 只是多了一条"把参数填对"的路，不是第四条取流路。
//!
//! ## 三条刻意划的边界
//!
//!  1. **端点只从台账来**（与 04 §4.2.1 边界③同一条）：设备在 SOAP 回包里报的
//!     `XAddr` / `SnapshotUri` / `StreamUri` 里，**只取路径与端口，host 一律换成台账那一台**。
//!     发现阶段更硬——`XAddrs` 的 host 必须等于**那条 UDP 报文的源 IP**，否则整条丢弃。
//!     否则一台被改过配置的摄像机就能借这个应用把请求引到内网任意地址（SSRF 入口）。
//!  2. **口令只走两条既有的路**：SOAP 侧是 WS-Security UsernameToken（PasswordDigest），
//!     HTTP 侧是台账里那份 `user`/`password` 的 Digest/Basic。设备自报 URL 里带的
//!     `user:pass@` 一律丢弃。本模块不把口令拼进任何返回值、message 或日志。
//!  3. **探不到就说探不到**：任何一步失败都回中文短句，界面停在「未检测」。
//!     绝不回一组"看起来能用"的默认路径——登记 ≠ 验证（02 §M9）。
//!
//! ## 为什么不引现成 ONVIF crate
//!
//! 现成库要么绑 `reqwest` + `tokio`（本项目的抓拍是零异步运行时的手写 TCP，见
//! `camera.rs` 的取舍），要么绑 `openssl`（离线装机的 TLS 负担，04 §4.1 明确不走 HTTPS）。
//! 而这里真正要的只是：一段 SOAP 字符串、一次带超时的 HTTP POST、几个标签取值——
//! 全部复用 `camera.rs` 已有的件（响应头解析、body 抽取、Digest 应答、`xml_first_tag`、
//! 连接超时）。唯一新写的算法是 SHA-1（WS-Security 的 PasswordDigest 只要它，`sha2` 里没有），
//! 与 `camera::md5` 同一取舍：手写 + 官方测试向量钉死（`tests/onvif_contract.rs`）。

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, UdpSocket};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::command;

use crate::camera::{self, AuthKind, SnapshotTarget};
use crate::camera_stream;

/// 一次 SOAP 往返的读写超时。ONVIF 服务在低端机上首包能到 1–2 秒（要建会话、解 XML），
/// 比抓拍那一趟宽一点，但**绝不无界**：探测发生在登记表单里，卡住就是表单卡住。
const SOAP_TIMEOUT: Duration = Duration::from_secs(4);
/// SOAP 回包上限。`GetProfiles` 带全部配置引用时最大（现网机型几十 KB），
/// 512 KB 已是最坏机型的十倍余量；超了判定为异常回包，不吞进内存。
const SOAP_MAX_BODY: usize = 512 * 1024;
/// 响应头之外的读取余量，与 `camera.rs` 同一口径。
const HEAD_SLACK: usize = 64 * 1024;
/// 响应头本身的上限，同上。
const MAX_HEAD_BYTES: usize = 64 * 1024;

/// WS-Discovery 组播地址与端口（WS-Discovery / ONVIF Core Spec）。
const DISCOVERY_MULTICAST: &str = "239.255.255.250:3702";
/// 组播在某些磅房网卡/交换机上出不去（IGMP snooping 没放行），补一发定向广播兜底。
/// 两者各只发**一次探针**，不重复轰炸网段。
const DISCOVERY_BROADCAST: &str = "255.255.255.255:3702";
/// 收 ProbeMatch 的窗口。现网摄像机应答在 0.3–1.5 秒之间，3 秒足够且表单不显卡顿。
const DISCOVERY_WINDOW: Duration = Duration::from_secs(3);

// ---- 网段兜底扫描（WS-Discovery 空手时才跑）----
// 有些机型（部分 TP-LINK / 家用机）支持 ONVIF over HTTP 却**不响应 WS-Discovery**：组播/广播/
// 单播探针全都 0 应答，但它 80 端口上的 `/onvif/device_service` 会回一个带 `www.onvif.org` 命名
// 空间的 SOAP Fault（实测 `ter:NotAuthorized`）。这类机只能靠扫网段发现。
/// 兜底扫描探的 ONVIF/HTTP 端口。80 是绝大多数机型，8080 次之；再多会显著拉长扫描时间，
/// 且这些冷门口现场可走「手填 IP + 自动检测」，不必挤进自动发现。
const SWEEP_PORTS: [u16; 2] = [80, 8080];
/// 单个 IP 的 TCP 连接超时。同网段握手 <5ms，给 500ms 已覆盖低端机偶发慢应答；
/// 探不到的地址靠这个值快速放行，是整轮扫描时长的主因。
const SWEEP_CONNECT_TIMEOUT: Duration = Duration::from_millis(500);
/// 读响应头的超时（连上之后）。ONVIF 首包慢机可到 1–2 秒，这里只要判「是不是 ONVIF」，
/// 取 1.5 秒：够收到状态行 + 带命名空间的首段，又不至于让一台怪机拖住整轮。
const SWEEP_READ_TIMEOUT: Duration = Duration::from_millis(1500);
/// 并发线程数。/24 有 254 个地址，串行 × 端口数会到分钟级；64 路并发把一轮压到几秒。
const SWEEP_CONCURRENCY: usize = 64;
/// 整轮扫描的硬时限。到点即收，返回已探到的——宁可漏一台冷门机（可手填），也不能让表单卡死。
const SWEEP_DEADLINE: Duration = Duration::from_secs(6);

/// 一次探测最多看几档 Profile。现网机型 1–4 档，再多既没意义也只是多几趟往返。
const MAX_PROFILES: usize = 4;

/// 探测失败的两分类：**认证被拒**（必须当场判死，不再换端口/路径继续撞）与
/// **别的原因**（可以换下一个候选继续试）。用类型而不是文案前缀区分，
/// 免得日后改一句话就把"判死"这条规则改没了。
#[derive(Debug, Clone)]
pub enum OnvifFail {
    /// 口令/账号被拒，或设备压根没开 ONVIF 认证。继续试只会把账号锁掉。
    Auth(String),
    Other(String),
}

impl OnvifFail {
    pub fn msg(&self) -> String {
        match self {
            OnvifFail::Auth(m) | OnvifFail::Other(m) => m.clone(),
        }
    }
}

// ============================================================ WS-Security（纯函数）

/// SHA-1（FIPS 180-1 / RFC 3174）。**只用于 WS-Security 的 PasswordDigest**，
/// 与 `auth.rs` 的 argon2 口令散列、`camera::md5` 的 Digest 应答是三件事，绝不能混用。
/// 手写而不引 `sha1` crate：为一个 20 字节的摘要拉长磅房机的依赖树不划算，
/// 且算法有 RFC 附录的官方测试向量可钉死（见 `tests/onvif_contract.rs`）。
pub fn sha1(input: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x6745_2301, 0xEFCD_AB89, 0x98BADCFE, 0x1032_5476, 0xC3D2_E1F0];

    // 填充：0x80 + 若干 0x00 补到 ≡56 (mod 64)，末尾挂 64 位**大端**长度。
    // 注意与 MD5 相反：MD5 是小端，SHA-1 全程大端，抄错就是每次都对不上。
    let mut data = input.to_vec();
    let bit_len = (input.len() as u64).wrapping_mul(8);
    data.push(0x80);
    while data.len() % 64 != 56 {
        data.push(0x00);
    }
    data.extend_from_slice(&bit_len.to_be_bytes());

    for block in data.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes(block[i * 4..i * 4 + 4].try_into().unwrap());
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for i in 0..80 {
            // 四段布尔函数与四个常量（RFC 3174 §6.4），边界 20/40/60 含端点
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let tmp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(w[i]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = tmp;
        }
        for (slot, v) in h.iter_mut().zip([a, b, c, d, e]) {
            *slot = slot.wrapping_add(v);
        }
    }

    let mut out = [0u8; 20];
    for i in 0..5 {
        out[i * 4..i * 4 + 4].copy_from_slice(&h[i].to_be_bytes());
    }
    out
}

/// XML 元素文本转义。用户名与口令里真会出现 `&`（复杂口令策略），不转义的话 SOAP 直接
/// 解析失败，而现场看到的报错是"回包不是 Envelope"——归因不出来。
/// 只转 `& < >`：本模块拼的都是元素文本而不是属性，`"` 与 `'` 留着不影响正确性。
pub fn xml_escape(raw: &str) -> String {
    if !raw.contains(['&', '<', '>']) {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len() + 8);
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

/// PasswordDigest = Base64(SHA1(Nonce ‖ Created ‖ Password))（WS-Security 1.0 §4.2）。
/// 三段**按原始字节**拼接：`Created` 与口令是 UTF-8 字节，Nonce 是随机字节，
/// 而 Base64 里放的是**摘要本身**（20 字节），不是 Nonce 的 Base64 形式——这是最常见的写错处。
pub fn password_digest(nonce: &[u8], created: &str, password: &str) -> String {
    let mut buf = Vec::with_capacity(nonce.len() + created.len() + password.len());
    buf.extend_from_slice(nonce);
    buf.extend_from_slice(created.as_bytes());
    buf.extend_from_slice(password.as_bytes());
    camera::base64_standard(&sha1(&buf))
}

/// Nonce：16 字节。没有 `rand` 依赖，与 `camera::cnonce()` 同一手法——把"纳秒时钟 +
/// 进程内序号 + 进程号"过一道 MD5，取十六进制串的前 16 个 ASCII 字节当随机材料。
/// 它只要每次不同就够（防重放靠的是 Created+Nonce 组合，不是熵源强度），不承担密码学职责。
fn nonce_bytes() -> Vec<u8> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seed = format!(
        "onvif:{nanos}:{}:{}",
        SEQ.fetch_add(1, Ordering::Relaxed),
        std::process::id()
    );
    camera::md5_hex(seed.as_bytes()).into_bytes().into_iter().take(16).collect()
}

/// WS-Security 头本体。`wsu:Created` 必须与摘要里用的那一串**逐字相同**（含尾部 `Z`），
/// 差一个字符摄像机就回认证失败，而报错只会说"口令不对"。
pub fn wsse_security(user: &str, password: &str, nonce: &[u8], created: &str) -> String {
    let digest = password_digest(nonce, created, password);
    let nonce_b64 = camera::base64_standard(nonce);
    format!(
        concat!(
            "<wsse:Security xmlns:wsse=\"http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd\" ",
            "xmlns:wsu=\"http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd\">"
        )
    ) + "<wsse:UsernameToken>"
        + "<wsse:Username>"
        + &xml_escape(user)
        + "</wsse:Username>"
        + "<wsse:Password Type=\"http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest\">"
        + &digest
        + "</wsse:Password>"
        + "<wsse:Nonce EncodingType=\"http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary\">"
        + &nonce_b64
        + "</wsse:Nonce>"
        + "<wsu:Created>"
        + &xml_escape(created)
        + "</wsu:Created>"
        + "</wsse:UsernameToken></wsse:Security>"
}

// ============================================================ SOAP 报文（纯函数）

/// SOAP 版本。ONVIF 规范用 SOAP 1.2（`application/soap+xml` + `action` 参数），
/// 但老固件（部分大华、宇视早期、Axis 旧型号）只认 SOAP 1.1（`text/xml` + `SOAPAction` 头）。
/// 探测时先按 1.2，被拒就换 1.1 重试一次并记住——这是"同一台机能不能谈上"的唯一分歧点。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SoapVersion {
    V12,
    V11,
}

const NS_ENV12: &str = "http://www.w3.org/2003/05/soap-envelope";
const NS_ENV11: &str = "http://schemas.xmlsoap.org/soap/envelope/";
const NS_TDS: &str = "http://www.onvif.org/ver10/device/wsdl";
const NS_TTM: &str = "http://www.onvif.org/ver10/media/wsdl";
const NS_TT: &str = "http://www.onvif.org/ver10/schema";
/// PTZ 服务（ver20）命名空间：`ContinuousMove` / `Stop` 都挂在这里。
const NS_TPT: &str = "http://www.onvif.org/ver20/ptz/wsdl";

/// 一条 SOAP 请求的完整 Envelope。`body` 里各厂商命名空间自己带（见 `body_*` 那几个），
/// 所以 Envelope 上只声明版本相关的 `s`——多余的命名空间声明只会让老固件的解析器更紧张。
pub fn soap_envelope(version: SoapVersion, security: Option<&str>, body: &str) -> String {
    let ns = match version {
        SoapVersion::V12 => NS_ENV12,
        SoapVersion::V11 => NS_ENV11,
    };
    let head = match security {
        Some(sec) => format!("<s:Header>{sec}</s:Header>"),
        None => String::new(),
    };
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<s:Envelope xmlns:s=\"{ns}\">{head}<s:Body>{body}</s:Body></s:Envelope>"
    )
}

/// 该版本 `Content-Type` 里怎么带 SOAP Action（1.2 是 `action` 参数，1.1 走独立头）。
pub fn soap_content_type(version: SoapVersion, action: &str) -> String {
    match version {
        SoapVersion::V12 => format!("application/soap+xml;charset=utf-8;action=\"{action}\""),
        SoapVersion::V11 => "text/xml;charset=utf-8".to_string(),
    }
}

/// 1.1 才需要的 `SOAPAction` 头（含引号，值不带引号的实现现场没见过，不赌）。
pub fn soap_action_header(version: SoapVersion, action: &str) -> Option<String> {
    match version {
        SoapVersion::V12 => None,
        SoapVersion::V11 => Some(format!("SOAPAction: \"{action}\"")),
    }
}

/// Device I/O：拿厂商与型号。这也是**验口令**的那一次调用——它不需要任何服务定位，
/// 每台声称支持 ONVIF 的机器都必须答它。
pub fn body_device_information() -> String {
    format!("<tds:GetDeviceInformation xmlns:tds=\"{NS_TDS}\"/>")
}
pub fn action_device_information() -> &'static str {
    "http://www.onvif.org/ver10/device/wsdl/GetDeviceInformation"
}

/// `GetServices`：现代固件的服务定位表（`Category` 与 `XAddr` 同段成对出现）。
pub fn body_get_services() -> String {
    format!(
        "<tds:GetServices xmlns:tds=\"{NS_TDS}\"><tds:IncludeCapability>false</tds:IncludeCapability></tds:GetServices>"
    )
}
pub fn action_get_services() -> &'static str {
    "http://www.onvif.org/ver10/device/wsdl/GetServices"
}

/// `GetCapabilities`：老固件唯一认的定位方式（按 `<tds:Media>` 段落取 XAddr）。
pub fn body_get_capabilities() -> String {
    format!("<tds:GetCapabilities xmlns:tds=\"{NS_TDS}\"><tds:Category>All</tds:Category></tds:GetCapabilities>")
}
pub fn action_get_capabilities() -> &'static str {
    "http://www.onvif.org/ver10/device/wsdl/GetCapabilities"
}

/// Media：全部码流配置档。回包里的 `Profile` 段按 ONVIF `NamedEntity` 的扩展顺序
/// 是 `Name` → `Token` → 各配置引用，所以**段内第一个** `Name`/`Token` 就是这一档自己的
/// （段内后面那些 `Name`/`Token` 属于 `VideoSourceConfiguration` 之类，不能拿）。
pub fn body_get_profiles() -> String {
    format!("<tdt:GetProfiles xmlns:tdt=\"{NS_TTM}\"/>")
}
pub fn action_get_profiles() -> &'static str {
    "http://www.onvif.org/ver10/media/wsdl/GetProfiles"
}

pub fn body_get_snapshot_uri(token: &str) -> String {
    format!(
        "<tdt:GetSnapshotUri xmlns:tdt=\"{NS_TTM}\"><tdt:ProfileToken>{}</tdt:ProfileToken></tdt:GetSnapshotUri>",
        xml_escape(token)
    )
}
pub fn action_get_snapshot_uri() -> &'static str {
    "http://www.onvif.org/ver10/media/wsdl/GetSnapshotUri"
}

/// 拉流地址。`StreamSetup` 固定 **RTP-Unicast + RTSP**：磅房一台机订一路，
/// 组播要交换机 IGMP 配合，现场那条网段不保证有。
pub fn body_get_stream_uri(token: &str) -> String {
    format!(
        "<tdt:GetStreamUri xmlns:tdt=\"{NS_TTM}\">\
         <tdt:StreamSetup>\
         <tt:Stream xmlns:tt=\"{NS_TT}\">RTP-Unicast</tt:Stream>\
         <tt:Transport xmlns:tt=\"{NS_TT}\"><tt:Protocol>RTSP</tt:Protocol></tt:Transport>\
         </tdt:StreamSetup>\
         <tdt:ProfileToken>{}</tdt:ProfileToken>\
         </tdt:GetStreamUri>",
        xml_escape(token)
    )
}
pub fn action_get_stream_uri() -> &'static str {
    "http://www.onvif.org/ver10/media/wsdl/GetStreamUri"
}

// ============================================================ PTZ（云台）

/// 一个归一化速度分量：夹到 [-1,1]、固定三位小数（避免 `0.30000001192…` 这种浮点尾巴进 SOAP）。
fn speed(v: f32) -> String {
    let clamped = v.clamp(-1.0, 1.0);
    format!("{clamped:.3}")
}

/// `ContinuousMove`：按归一化速度 (pan, tilt, zoom) 连续转动。
///
/// `timeout_secs` 是**设备侧**的自动停时限——前端漏发 `Stop`（崩溃、切页）时，到点相机会自己停下，
/// 不会顶着画面一直转。按住期间前端每 ~1s 续发一次，等效于"一直动到松手"。
/// `zoom` 为 `None` 时省略 `<tt:Zoom>`（纯平移不碰变焦，部分机型对 zoom=0 敏感）。
pub fn body_continuous_move(token: &str, pan: f32, tilt: f32, zoom: Option<f32>, timeout_secs: u32) -> String {
    let zoom_el = match zoom {
        Some(z) => format!("<tt:Zoom xmlns:tt=\"{NS_TT}\"><tt:x>{}</tt:x></tt:Zoom>", speed(z)),
        None => String::new(),
    };
    format!(
        "<tptz:ContinuousMove xmlns:tptz=\"{NS_TPT}\">\
         <tptz:ProfileToken>{}</tptz:ProfileToken>\
         <tptz:Velocity>\
         <tt:PanTilt xmlns:tt=\"{NS_TT}\"><tt:x>{}</tt:x><tt:y>{}</tt:y></tt:PanTilt>\
         {zoom_el}\
         </tptz:Velocity>\
         <tptz:Timeout>PT{}S</tptz:Timeout>\
         </tptz:ContinuousMove>",
        xml_escape(token),
        speed(pan),
        speed(tilt),
        timeout_secs
    )
}

pub fn action_continuous_move() -> &'static str {
    "http://www.onvif.org/ver20/ptz/wsdl/ContinuousMove"
}

/// `Stop`：同时停平移/俯仰与变焦。松手、离开画面格、切页都发它，云台当场停住。
pub fn body_stop(token: &str) -> String {
    format!(
        "<tptz:Stop xmlns:tptz=\"{NS_TPT}\">\
         <tptz:ProfileToken>{}</tptz:ProfileToken>\
         <tptz:PanTilt>true</tptz:PanTilt>\
         <tptz:Zoom>true</tptz:Zoom>\
         </tptz:Stop>",
        xml_escape(token)
    )
}

pub fn action_stop() -> &'static str {
    "http://www.onvif.org/ver20/ptz/wsdl/Stop"
}

/// `GetProfiles` 回包里**带 `<PTZConfiguration>` 的那一档** token——云台挂在配了 PTZ 的档上。
/// 一档都没有 PTZConfiguration 时回 `None`（这台机不接云台）。段名沿用 `parse_profiles` 的
/// 先单后复（海康/大华回 `<Profiles>` 复数）。
pub fn pick_ptz_token(profiles_xml: &str) -> Option<String> {
    let mut sections = xml_sections(profiles_xml, "Profile");
    if sections.is_empty() {
        sections = xml_sections(profiles_xml, "Profiles");
    }
    sections.into_iter().find_map(|section| {
        let has_ptz = xml_sections(&section, "PTZConfiguration")
            .into_iter()
            .any(|p| !p.trim().is_empty());
        if !has_ptz {
            return None;
        }
        xml_text(&section, "Token")
            .or_else(|| xml_attr(&section, "Profile", "token"))
            .or_else(|| xml_attr(&section, "Profiles", "token"))
    })
}

/// PTZ 服务路径候选（设备自报那条排第一，其余是现网厂商实际用过的写法）。与 `media_path_candidates` 同构。
pub fn ptz_path_candidates(ptz_xaddr: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(raw) = ptz_xaddr {
        if let Ok(p) = split_url(raw) {
            out.push(p.path);
        }
    }
    for p in ["/onvif/ptz_service", "/onvif/PTZ", "/onvif/service", "/onvif"] {
        if !out.iter().any(|e| e == p) {
            out.push(p.to_string());
        }
    }
    out
}

/// 一个开标签的定位结果（偏移都是 `xml` 的字节下标，切之前都按字符边界算好）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Open {
    /// '<' 的偏移
    start: usize,
    /// 内容起点：本标签 `>` 之后一位
    content: usize,
    /// 自闭合 `<Uri/>`：没有内容
    self_closing: bool,
}

/// 从 `from` 起找下一个**局部名**为 `local` 的开标签。
///
/// 为什么不能用 `camera::xml_first_tag`：ONVIF 回包几乎全部带命名空间前缀
/// （`<tds:XAddr>` / `<tt:Uri>` / `<d:Scopes>`），按 `<XAddr` 整串找会一个都命中不了，
/// 而前缀是哪个厂商自己定的（`tds:` / `onvif:` / `tt:` / 裸标签），穷举不完。
/// 所以这里只比局部名。标签名在第一个 `>`、`/` 或空白处切断，属性值里的
/// `xmlns:tt="http://…"` 因此不会被当成名字的一部分。
fn find_open(xml: &str, from: usize, local: &str) -> Option<Open> {
    let mut i = from;
    while let Some(rel) = xml[i..].find('<') {
        let start = i + rel;
        let rest = &xml[start + 1..];
        let end = rest
            .find(|c: char| c == '>' || c == '/' || c.is_whitespace())
            .unwrap_or(rest.len());
        let name = &rest[..end];
        let self_closing = rest.as_bytes().get(end) == Some(&b'/');
        let is_close = name.starts_with('/');
        let local_of = name.rsplit(':').next().unwrap_or(name);
        if !is_close && local_of == local {
            let gt = rest[end..].find('>')?;
            return Some(Open {
                start,
                content: start + 1 + end + gt + 1,
                self_closing,
            });
        }
        i = start + 1;
    }
    None
}

/// 从 `from` 起找下一个局部名为 `local` 的闭合标签，回 `</` 的偏移。
fn find_close(xml: &str, from: usize, local: &str) -> Option<usize> {
    let mut i = from;
    while let Some(rel) = xml[i..].find("</") {
        let start = i + rel;
        let rest = &xml[start + 2..];
        let end = rest.find('>')?;
        let name = rest[..end].trim();
        if name.rsplit(':').next().unwrap_or(name) == local {
            return Some(start);
        }
        i = start + 2;
    }
    None
}

/// 取第一个 `<…:local>文本</…:local>` 的文本（trim + 去残留标签）。
/// 空文本按 `None` 处理：ONVIF 里"有这个标签但没值"和"没这个标签"对现场是同一件事。
pub fn xml_text(xml: &str, local: &str) -> Option<String> {
    let mut from = 0usize;
    loop {
        let open = find_open(xml, from, local)?;
        if open.self_closing {
            from = open.content;
            continue;
        }
        let close = find_close(xml, open.content, local)?;
        let raw = xml[open.content..close].trim();
        let value = strip_tags(raw);
        if !value.is_empty() {
            return Some(value);
        }
        from = close + 2;
    }
}

/// 取**所有**同名元素的文本（`GetProfiles` 的多档 `Token`、`XAddrs` 的多值都走这里）。
pub fn xml_texts(xml: &str, local: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut from = 0usize;
    while let Some(open) = find_open(xml, from, local) {
        if open.self_closing {
            from = open.content;
            continue;
        }
        let Some(close) = find_close(xml, open.content, local) else { break };
        let value = strip_tags(xml[open.content..close].trim());
        if !value.is_empty() {
            out.push(value);
        }
        from = close;
    }
    out
}

/// 取某个开标签上的属性值（只扫第一个同名标签）。
///
/// 存在的理由：ONVIF 的 `Profile` 同时有 **`token` 属性**（规范里已标 deprecated）与
/// **`<tt:Token>` 子元素**，海康两个都给，而少数老固件只写属性。只认子元素的话，
/// 那些机型会被判成"没有码流配置"，明明机器是好的。
pub fn xml_attr(xml: &str, local: &str, attr: &str) -> Option<String> {
    let open = find_open(xml, 0, local)?;
    let head = &xml[open.start + 1..open.content];
    let needle = format!("{attr}=\"");
    let rel = head.find(&needle)?;
    let rest = &head[rel + needle.len()..];
    let end = rest.find('"')?;
    let value = rest[..end].trim();
    (!value.is_empty()).then(|| value.to_string())
}

/// 按**局部名**切出同层兄弟元素段：把 `xml` 里每个 `<…:Name>` 到下一个同名开标签之前
/// 的文本收成一串。ONVIF 回包的前缀不固定（`tds:` / `tt:` / `s:` / 裸标签），
/// 所以只能按局部名找，不能照 `tds:Service` 整串找。
///
/// 用于 `GetServices` 的 `Service` 段与 `GetProfiles` 的 `Profile` 段——两者都是
/// 同层兄弟、不嵌套，按开标签切段不会切错。闭合标签与自闭合都不算段起点。
pub fn xml_sections(xml: &str, local_name: &str) -> Vec<String> {
    let mut starts: Vec<usize> = Vec::new();
    let mut from = 0usize;
    while let Some(open) = find_open(xml, from, local_name) {
        if !open.self_closing {
            starts.push(open.start);
        }
        from = open.content;
    }
    let mut out = Vec::with_capacity(starts.len());
    for (idx, start) in starts.iter().enumerate() {
        let stop = starts.get(idx + 1).copied().unwrap_or(xml.len());
        out.push(xml[*start..stop].to_string());
    }
    out
}

// ============================================================ 回包解析（纯函数）

/// SOAP Fault 里的原因句。有 Fault 就说明**请求到了但被拒**，比 HTTP 状态码有用得多：
/// 认证与"这个动作不支持"在状态码上常常都是 200 或都是 500，只有 Fault 里写着。
/// 1.2 是 `Reason/Text`，1.1 是 `faultstring`/`faultCode`，两种都认。
pub fn soap_fault(xml: &str) -> Option<String> {
    let section = xml_sections(xml, "Fault").into_iter().next()?;
    for tag in ["Text", "faultstring", "faultCode", "Value", "Reason"] {
        if let Some(v) = xml_text(&section, tag) {
            let plain = strip_tags(&v);
            if !plain.is_empty() {
                return Some(plain);
            }
        }
    }
    Some("设备回了 SOAP Fault".to_string())
}

/// 去掉残留的嵌套标签（`<Reason><Text>x</Text></Reason>` 取到的值里还包着一层）。
fn strip_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut depth = 0usize;
    for ch in raw.chars() {
        match ch {
            '<' => depth += 1,
            '>' if depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 回包是不是一个可用的 Envelope（而不是 200 的 HTML 错误页 / 空 body）。
pub fn is_soap_response(xml: &str) -> bool {
    xml.trim_start().contains(":Envelope")
}

/// 口令/账号不对的厂商措辞。命中就**当场判死**，不换端口、不换路径继续试——
/// 海康与大华都把失败登录计入锁定（默认约 7 次锁 30 分钟），探测多撞几下就能把好账号锁死。
/// 刻意不含 `sender` 这类宽词：`ActionNotSupported` 也是 Sender Fault，误判成口令错
/// 会把"这台机不支持该动作"说成"你密码填错了"，现场照着改密码反而修不好。
pub fn is_auth_fault(reason: &str) -> bool {
    let l = reason.to_ascii_lowercase();
    [
        "notmatch",
        "authentication",
        "authfailure",
        "not authorized",
        "unauthorized",
        "invalid security",
        "invalid username",
        "wrong password",
        "password error",
        // TP-Link（gsoap）现场实测原话就是 "Authority failure"。漏了它不判死，会换 SOAP 版本
        // × 三个路径继续撞，把登录失败计数一路顶到锁定（与设备桥同源同修）。
        "authority failure",
        "auth failed",
        "invalid login",
        "user or password",
    ]
    .iter()
    .any(|k| l.contains(k))
}

/// 一个绝对 URL 拆成 (scheme, host, port, path+query)。协议只认 `http`（HTTPS 与抓拍同口径
/// 明确拒绝，不退化成明文去试），`rtsp` 也走这里（要的是路径与端口，host 只作比对用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UrlParts {
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub path: String,
    /// URL 里带了 `user:pass@`——口令一律丢弃，只从台账取（边界②）
    pub had_userinfo: bool,
}

pub fn split_url(raw: &str) -> Result<UrlParts, String> {
    let raw = raw.trim();
    let lower = raw.to_ascii_lowercase();
    let (scheme, rest) = if lower.starts_with("http://") {
        ("http", &raw[7..])
    } else if lower.starts_with("https://") {
        return Err(camera::HTTPS_UNSUPPORTED.to_string());
    } else if lower.starts_with("rtsp://") {
        ("rtsp", &raw[7..])
    } else {
        return Err(format!("地址「{raw}」不是 http:// 或 rtsp:// 形式"));
    };
    let authority_and_path = &raw[raw.len() - rest.len()..];
    let default_port: u16 = if scheme == "rtsp" { 554 } else { 80 };
    let (authority, path) = match authority_and_path.find('/') {
        Some(i) => (&authority_and_path[..i], authority_and_path[i..].to_string()),
        None => (authority_and_path, "/".to_string()),
    };
    let (userinfo, hostport) = match authority.rfind('@') {
        Some(i) => (Some(&authority[..i]), &authority[i + 1..]),
        None => (None, authority),
    };
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) if !h.is_empty() && !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) => {
            (h.to_string(), p.parse::<u16>().unwrap_or(default_port))
        }
        _ => (hostport.to_string(), default_port),
    };
    if host.is_empty() {
        return Err(format!("地址「{raw}」没有主机名"));
    }
    Ok(UrlParts {
        scheme: scheme.to_string(),
        host,
        port,
        path: if path.is_empty() { "/".to_string() } else { path },
        had_userinfo: userinfo.is_some(),
    })
}

/// 设备回的 URL 与台账 host 是否同一台（大小写无关）。
pub fn same_host(a: &str, b: &str) -> bool {
    a.trim().eq_ignore_ascii_case(b.trim())
}

/// `XAddrs` 是空格分隔的多个 URL。只留 http 的，并按**报文源 IP** 过滤。
///
/// host 必须等于源地址：Discovery 回包来自局域网任意主机，若照它报的 XAddr 去连，
/// 一台被改过配置的机就能把请求引到内网别的地址。所以这里只取端口与路径，
/// host 由调用方换成源 IP（见 [`probe_round`]）。
pub fn xaddr_from_probe(xaddrs: &str, source_ip: &str) -> Option<(u16, String)> {
    for item in xaddrs.split_whitespace() {
        let Ok(p) = split_url(item) else { continue };
        // HTTPS 本轮不支持（与抓拍同一口径）；跳过看有没有明文那条候选
        if p.scheme != "http" {
            continue;
        }
        if !same_host(&p.host, source_ip) {
            continue;
        }
        return Some((p.port, p.path));
    }
    None
}

/// `Scopes` 里 `onvif://www.onvif.org/<key>/<value>` 的那一段取值（`name` / `hardware` /
/// `type` / `Location`）。值本身可能带空格，而整个 Scopes 串也是空格分隔的，
/// 所以只能按下一个 `onvif://` 前缀切，不能按空格切。
pub fn scope_tag(scopes: &str, key: &str) -> Option<String> {
    let marker = format!("onvif://www.onvif.org/{key}/");
    let rel = scopes.find(&marker)?;
    let rest = &scopes[rel + marker.len()..];
    let end = rest.find("onvif://").unwrap_or(rest.len());
    let value = rest[..end].trim();
    (!value.is_empty()).then(|| percent_decode(value))
}

/// 只做 `%XX` 还原：scope 里的值常是 URL 编码的（设备名带空格）。
/// 解不动的百分号原样留着，绝不因为一个坏转义就丢掉整条发现结果。
pub fn percent_decode(raw: &str) -> String {
    if !raw.contains('%') {
        return raw.to_string();
    }
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push(h << 4 | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// 服务定位表：`GetServices` 的 `Service` 段（`Category` 与 `XAddr` 同段）与
/// `GetCapabilities` 的 `<…:Media>` 段落（段内第一个 `XAddr`）都归一到这一份表。
/// 键统一小写（`device` / `media` / `events` / `imaging` / `ptz` / `search` / `recording`）。
pub fn service_xaddrs(xml: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    // 形态 A：GetServices —— <tds:Service><tds:Category>Media</tds:Category><tds:XAddr>…
    // 段名同样先单后复（`<tds:Services>` 是部分固件的写法）
    let mut sections = xml_sections(xml, "Service");
    if sections.is_empty() {
        sections = xml_sections(xml, "Services");
    }
    for section in sections {
        if let (Some(cat), Some(addr)) = (
            xml_text(&section, "Category"),
            xml_text(&section, "XAddr"),
        ) {
            out.push((cat.to_ascii_lowercase(), addr));
        }
    }
    if !out.is_empty() {
        return out;
    }
    // 形态 B：GetCapabilities —— 类别是**元素名**而不是 Category 值，且 PTZ 是全大写
    for (local, key) in [
        ("Device", "device"),
        ("Media", "media"),
        ("Events", "events"),
        ("Imaging", "imaging"),
        ("PTZ", "ptz"),
        ("Search", "search"),
        ("Recording", "recording"),
    ] {
        for section in xml_sections(xml, local) {
            if let Some(addr) = xml_text(&section, "XAddr") {
                out.push((key.to_string(), addr));
                break;
            }
        }
    }
    out
}

// ============================================================ WS-Discovery

/// 一条 Probe 请求。`Types` 用 `dn:NetworkVideoTransmitter`（ONVIF 摄像机都挂这个类型），
/// `To` 是 WS-Discovery 的固定端点引用。`MessageID` 由调用方给，纯函数所以能离线钉。
pub fn probe_message(message_id: &str) -> String {
    let body = concat!(
        "<d:Probe>",
        "<d:Types xmlns:dn=\"http://www.onvif.org/ver10/network/wsdl\">dn:NetworkVideoTransmitter</d:Types>",
        "</d:Probe>"
    );
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <s:Envelope xmlns:s=\"{NS_ENV12}\" xmlns:a=\"http://schemas.xmlsoap.org/ws/2005/08/addressing\" \
         xmlns:d=\"http://schemas.xmlsoap.org/ws/2005/04/discovery\" \
         xmlns:dn=\"http://www.onvif.org/ver10/network/wsdl\">\
         <s:Header>\
         <a:Action s:MustUnderstand=\"1\">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</a:Action>\
         <a:MessageID>{}</a:MessageID>\
         <a:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To>\
         </s:Header>\
         <s:Body>{}</s:Body>\
         </s:Envelope>",
        xml_escape(message_id),
        body
    )
}

/// 局域网里扫到的一台 ONVIF 设备。`ip` 取自**报文源地址**，`port`/`path` 取自它的 XAddrs。
/// 名称与型号来自 `Scopes`，**不需要口令**——所以扫描列表能先让现场认出是哪台机，再回去填账号。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnvifDevice {
    pub ip: String,
    pub port: u16,
    pub path: String,
    pub name: String,
    pub hardware: String,
    /// 从 Scopes 认出的厂商中文名（认不出留空，界面显示"未知厂商"）
    pub vendor: String,
}

/// 从 Scopes 认厂商：现网机型的 `name`/`hardware` 段常写品牌。
/// 认不出就留空——**不猜**，界面上那台机显示成未知比标错牌子好归因。
pub fn vendor_hint(scopes: &str) -> String {
    let hay = format!(
        "{} {}",
        scope_tag(scopes, "name").unwrap_or_default(),
        scope_tag(scopes, "hardware").unwrap_or_default()
    )
    .to_ascii_lowercase();
    for (key, label) in [
        ("hikvision", "海康威视"),
        ("dahua", "大华"),
        ("lechange", "乐橙"),
        ("uniview", "宇视"),
        ("tp-link", "TP-LINK"),
        ("tplink", "TP-LINK"),
        // TP-LINK 的 ONVIF Scopes 常只写系列代号（TL-IPC… / TP-IPC），不带 tp-link 字样；
        // 不认这两条的话扫描列表里它们既没厂商也看不出是同一家，只能显示成 MODEL / TP-IPC。
        ("tp-ipc", "TP-LINK"),
        ("tl-ipc", "TP-LINK"),
        ("axis", "Axis"),
        ("wisenet", "韩华"),
        ("hanwha", "韩华"),
        ("bosch", "博世"),
        ("amcrest", "Amcrest"),
        ("openipc", "OpenIPC"),
        ("milesight", "迈视"),
    ] {
        if hay.contains(key) {
            return label.to_string();
        }
    }
    String::new()
}

/// 发一轮探针并收 `window` 秒内的 ProbeMatch，结果追加进 `out`（按 ip+port 去重）。
///
/// 绑 **0 号端口**（临时口）而不是 3702：WS-Discovery 允许应答按请求源地址单播回来，
/// 现网海康/大华/宇视都这么做；占住 3702 会和机器上别的 ONVIF 工具抢口，
/// 抢不过的那个直接扫不到东西。
fn probe_round(dst: &str, probe: &str, window: Duration, out: &mut Vec<OnvifDevice>) -> Result<(), String> {
    let target: SocketAddr = dst.parse().map_err(|_| format!("发现地址「{dst}」不合法"))?;
    let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| format!("开 UDP 端口失败：{e}"))?;
    // 定向广播要 SO_BROADCAST；组播不需要，开了也无害
    let _ = sock.set_broadcast(true);
    sock.set_read_timeout(Some(Duration::from_millis(200)))
        .map_err(|e| format!("设置收包超时失败：{e}"))?;
    sock.send_to(probe.as_bytes(), target)
        .map_err(|e| format!("探针发不出去：{e}（网卡未联网或网段被隔离）"))?;

    let deadline = Instant::now() + window;
    let mut buf = [0u8; 65536];
    while Instant::now() < deadline {
        match sock.recv_from(&mut buf) {
            Ok((0, _)) => continue,
            Ok((n, from)) => {
                let xml = String::from_utf8_lossy(&buf[..n]).to_string();
                if !xml.contains("ProbeMatch") {
                    continue;
                }
                let Some(xaddrs) = xml_text(&xml, "XAddrs") else { continue };
                let source = from.ip().to_string();
                let Some((port, path)) = xaddr_from_probe(&xaddrs, &source) else {
                    continue; // XAddr 指向别的地址：不是这台机答的，整条丢
                };
                let scopes = xml_text(&xml, "Scopes").unwrap_or_default();
                if out.iter().any(|d| d.ip == source && d.port == port) {
                    continue;
                }
                out.push(OnvifDevice {
                    ip: source,
                    port,
                    path,
                    name: scope_tag(&scopes, "name").unwrap_or_default(),
                    hardware: scope_tag(&scopes, "hardware").unwrap_or_default(),
                    vendor: vendor_hint(&scopes),
                });
            }
            // 窗口内的正常空转：200ms 没包就继续看总时限
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("收发现应答失败：{e}")),
        }
    }
    Ok(())
}

/// 这个本机地址所在的网段值不值得扫。跳过回环、链路本地（169.254，没 DHCP 时的自配）、
/// 运营商级 NAT（100.64–127，Tailscale 等隧道）——这些段里不会有磅房摄像机，扫了纯耗时间。
fn sweepable_local_ip(ip: std::net::Ipv4Addr) -> bool {
    let o = ip.octets();
    !(o[0] == 127 || (o[0] == 169 && o[1] == 254) || (o[0] == 100 && (64..=127).contains(&o[1])) || o[0] == 0)
}

/// 本机各网卡 IPv4 所在的 /24（去重）。兜底扫描只扫这些网段。
///
/// Windows 走 `GetAdaptersAddresses` 枚举（`windows` crate 已在依赖里，只为它多开两个特性，
/// 不引新库）。非 Windows 本项目不打这类包，退化成「UDP 连公网探默认出口 IP」拿一个 /24，够编译够兜底。
fn local_onvif_subnets() -> Vec<std::net::Ipv4Addr> {
    #[cfg(target_os = "windows")]
    {
        windows_subnets()
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut out = Vec::new();
        if let Some(ip) = default_local_ipv4() {
            let o = ip.octets();
            let base = std::net::Ipv4Addr::new(o[0], o[1], o[2], 0);
            out.push(base);
        }
        out
    }
}

/// 用「UDP 连一个公网地址再读本地端」拿到默认出口 IP——不发任何包，只让内核选路由。
#[allow(dead_code)]
fn default_local_ipv4() -> Option<std::net::Ipv4Addr> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:53").ok()?;
    match sock.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(v4) => Some(v4),
        _ => None,
    }
}

#[cfg(target_os = "windows")]
fn windows_subnets() -> Vec<std::net::Ipv4Addr> {
    use windows::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
        GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    // ERROR_BUFFER_OVERFLOW：缓冲区不够，按回填的 size 重试一次。
    const ERROR_BUFFER_OVERFLOW: u32 = 111;
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size: u32 = 32 * 1024;
    let mut buf: Vec<u8> = vec![0; size as usize];
    let mut out: Vec<std::net::Ipv4Addr> = Vec::new();
    unsafe {
        let mut err = GetAdaptersAddresses(
            AF_INET.0 as u32,
            flags,
            None,
            Some(buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH),
            &mut size,
        );
        if err == ERROR_BUFFER_OVERFLOW {
            buf = vec![0; size as usize];
            err = GetAdaptersAddresses(
                AF_INET.0 as u32,
                flags,
                None,
                Some(buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH),
                &mut size,
            );
        }
        if err != 0 {
            return out;
        }
        let mut cur = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
        while !cur.is_null() {
            let adapter = &*cur;
            let mut ua = adapter.FirstUnicastAddress;
            while !ua.is_null() {
                let u = &*ua;
                let sa = u.Address.lpSockaddr;
                if !sa.is_null() && (*sa).sa_family == AF_INET {
                    let sin = &*(sa as *const SOCKADDR_IN);
                    // S_addr 是网络字节序；小端机上首段在低位，转成 Ipv4Addr 要按大端解释。
                    let ip = std::net::Ipv4Addr::from(sin.sin_addr.S_un.S_addr.to_be());
                    if sweepable_local_ip(ip) {
                        let o = ip.octets();
                        let base = std::net::Ipv4Addr::new(o[0], o[1], o[2], 0);
                        if !out.contains(&base) {
                            out.push(base);
                        }
                    }
                }
                ua = u.Next;
            }
            cur = adapter.Next;
        }
    }
    out
}

/// 探一个 IP 的 ONVIF/HTTP：发一条**匿名** `GetDeviceInformation`，看它是不是 ONVIF 服务。
///
/// 判据（实测这台 TP-LINK 回的是 400 + 带 `www.onvif.org` 命名空间的 SOAP Fault）：
///  - 响应是 SOAP Envelope（含 `:Envelope`）→ 确凿是 ONVIF，无论 200/400/500；
///  - 或回 401 带 `WWW-Authenticate` → ONVIF 走 HTTP 认证（海康这类），也算发现。
///
/// 其它（404/405/连不上/非 SOAP）一律判「这里没有摄像机」——普通 Web 服务器对未知路径回 404，
/// 不会带 ONVIF 命名空间，也不会因这条路径专门要认证。
fn sweep_probe(ip: std::net::Ipv4Addr, port: u16) -> Option<OnvifDevice> {
    let body = body_device_information();
    let action = action_device_information();
    let envelope = soap_envelope(SoapVersion::V12, None, &body);
    let eb = envelope.as_bytes();
    let host_header = if port == 80 {
        ip.to_string()
    } else {
        format!("{ip}:{port}")
    };
    let mut req = format!(
        "POST /onvif/device_service HTTP/1.1\r\nHost: {host_header}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        soap_content_type(SoapVersion::V12, action),
        eb.len()
    );
    if let Some(extra) = soap_action_header(SoapVersion::V12, action) {
        req.push_str(&extra);
        req.push_str("\r\n");
    }
    req.push_str("\r\n");
    let mut bytes = req.into_bytes();
    bytes.extend_from_slice(eb);

    let addr = std::net::SocketAddr::from((ip, port));
    let mut stream = TcpStream::connect_timeout(&addr, SWEEP_CONNECT_TIMEOUT).ok()?;
    stream
        .set_read_timeout(Some(SWEEP_READ_TIMEOUT))
        .and_then(|_| stream.set_write_timeout(Some(SWEEP_CONNECT_TIMEOUT)))
        .ok()?;
    stream.write_all(&bytes).ok()?;
    let _ = stream.flush();

    let mut raw: Vec<u8> = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&chunk[..n]);
                // 判定只需要状态行 + 命名空间，读够 8 KB 就够，绝不无界收。
                if raw.len() >= 8192 {
                    break;
                }
            }
            Err(ref e)
                if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) =>
            {
                break
            }
            Err(_) => return None,
        }
    }
    if raw.is_empty() {
        return None;
    }
    let head = camera::parse_http_head(&raw).ok()?;
    let text = String::from_utf8_lossy(&raw).to_string();
    let is_onvif = is_soap_response(&text)
        || (head.status == 401 && head.www_authenticate.as_deref().is_some());
    if !is_onvif {
        return None;
    }
    Some(OnvifDevice {
        ip: ip.to_string(),
        port,
        path: "/onvif/device_service".to_string(),
        name: String::new(),
        hardware: String::new(),
        vendor: String::new(),
    })
}

/// 并发扫这些 /24 的 ONVIF/HTTP 端口，命中即收，到 `SWEEP_DEADLINE` 硬停。
/// 结果按 ip 排序，界面稳定；去重交给调用方（与组播结果合并时同 ip+port 只留一条）。
fn sweep_subnets(subnets: &[std::net::Ipv4Addr]) -> Vec<OnvifDevice> {
    let mut targets: Vec<(std::net::Ipv4Addr, u16)> = Vec::new();
    for &base in subnets {
        let o = base.octets();
        for last in 1u8..=254 {
            let ip = std::net::Ipv4Addr::new(o[0], o[1], o[2], last);
            for &port in SWEEP_PORTS.iter() {
                targets.push((ip, port));
            }
        }
    }
    if targets.is_empty() {
        return Vec::new();
    }
    let work = std::sync::Arc::new(std::sync::Mutex::new(targets.into_iter()));
    let (tx, rx) = std::sync::mpsc::channel::<OnvifDevice>();
    let deadline = Instant::now() + SWEEP_DEADLINE;
    let n = SWEEP_CONCURRENCY.min(256);
    for _ in 0..n {
        let work = std::sync::Arc::clone(&work);
        let tx = tx.clone();
        std::thread::spawn(move || loop {
            if Instant::now() >= deadline {
                break;
            }
            let task = work.lock().map(|mut it| it.next()).ok().flatten();
            let Some((ip, port)) = task else { break };
            if let Some(dev) = sweep_probe(ip, port) {
                let _ = tx.send(dev);
            }
        });
    }
    drop(tx);
    let mut found: Vec<OnvifDevice> = Vec::new();
    while let Ok(dev) = rx.recv() {
        found.push(dev);
    }
    found.sort_by(|a, b| a.ip.cmp(&b.ip).then(a.port.cmp(&b.port)));
    found
}

/// 扫一遍局域网的 ONVIF 摄像机。**不需要口令**，所以没填账号也能先看到有几台机。
/// 组播一轮没结果再走定向广播一轮，两轮合计最多 6 秒；两轮都空手时，再兜底扫一遍本机各 /24 的
/// ONVIF/HTTP 端口——覆盖「支持 ONVIF 但不响应 WS-Discovery」的机型（部分 TP-LINK 等）。全程在一次性线程里跑。
pub fn discover() -> Result<Vec<OnvifDevice>, OnvifFail> {
    let message_id = format!("urn:uuid:{}", camera::md5_hex(&nonce_bytes()));
    let probe = probe_message(&message_id);
    let mut found: Vec<OnvifDevice> = Vec::new();
    let first = probe_round(DISCOVERY_MULTICAST, &probe, DISCOVERY_WINDOW, &mut found);
    if !found.is_empty() {
        return Ok(found);
    }
    // 组播一轮空手：换定向广播再试一轮。两轮都没结果时，把**组播那一轮**的错递上去——
    // 组播才是标准路径，广播只是这台网卡可能不认组播的兜底。
    let second = probe_round(DISCOVERY_BROADCAST, &probe, DISCOVERY_WINDOW, &mut found);
    if !found.is_empty() {
        return Ok(found);
    }
    // 两轮 WS-Discovery 都空手：这台机可能压根不响应发现协议。扫本机各 /24 的 ONVIF/HTTP 兜底。
    let swept = sweep_subnets(&local_onvif_subnets());
    if !swept.is_empty() {
        return Ok(swept);
    }
    match (first, second) {
        (Ok(_), Ok(_)) => Ok(found),
        (Err(e), _) => Err(OnvifFail::Other(e)),
        (_, Err(e)) => Err(OnvifFail::Other(e)),
    }
}

// ============================================================ SOAP 往返

/// 一台机一趟探测的连接与认证状态。`challenge` 只在 HTTP Digest 那一层用：
/// 第一次 401 学到质询后复用同一 nonce 签后续请求（与 `detect_hikvision` 同一手法），
/// 免得每调一个方法就多撞一次失败登录。
struct OnvifSession {
    host: String,
    port: u16,
    user: Option<String>,
    password: Option<String>,
    version: SoapVersion,
    challenge: Option<camera::DigestChallenge>,
    http_auth: AuthKind,
}

impl OnvifSession {
    fn new(host: &str, port: u16, user: Option<&str>, password: Option<&str>) -> Self {
        Self {
            host: host.to_string(),
            port,
            user: user.map(|s| s.to_string()),
            password: password.map(|s| s.to_string()),
            version: SoapVersion::V12,
            challenge: None,
            http_auth: AuthKind::None,
        }
    }

    /// 台账口令拼一条 HTTP Basic / Digest 头（只在设备额外要求 HTTP 认证时才用得上）。
    /// Digest 按**本请求自己的 method + path** 现签：URI 变了必须重签，否则当场 401。
    fn http_authorization(&self, path: &str) -> Option<String> {
        let (Some(u), Some(p)) = (self.user.as_deref(), self.password.as_deref()) else {
            return None;
        };
        match self.http_auth {
            AuthKind::None => None,
            AuthKind::Basic => Some(format!(
                "Basic {}",
                camera::base64_standard(&format!("{u}:{p}").into_bytes())
            )),
            AuthKind::Digest => {
                let ch = self.challenge.as_ref()?;
                camera::digest_header(u, p, "POST", path, ch).ok()
            }
        }
    }

    /// 一次 SOAP 调用：回**响应体文本**（已判过状态码与 Fault）。
    ///
    /// 认证顺序是刻意的：**先只带 WS-Security**。这是 ONVIF 的标准做法，也是唯一
    /// 不消耗"HTTP 登录失败次数"的一趟；设备若还要 HTTP 认证会回 401 带质询，
    /// 这时才补 `Authorization` 重发一次。401 补完仍被拒 = 口令不对，判死。
    fn call(&mut self, path: &str, action: &str, body: &str) -> Result<String, OnvifFail> {
        let nonce = nonce_bytes();
        let created = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
        let security = match (&self.user, &self.password) {
            (Some(u), Some(p)) => Some(wsse_security(u, p, &nonce, &created)),
            // 没口令就匿名发（少数开放 ONVIF 的机型允许），401/Fault 会把它判死
            _ => None,
        };

        let mut attempt = 0usize;
        loop {
            attempt += 1;
            let (head, raw) = self
                .post(path, action, body, security.as_deref())
                .map_err(OnvifFail::Other)?;
            match head.status {
                200 => {
                    let body = camera::http_body(&raw, &head).map_err(OnvifFail::Other)?;
                    let text = String::from_utf8_lossy(&body).to_string();
                    if !is_soap_response(&text) {
                        return Err(OnvifFail::Other(format!(
                            "设备回了 200 但不是 SOAP Envelope（前 40 字节：{}）",
                            camera::hex_preview(text.as_bytes(), 40)
                        )));
                    }
                    if let Some(reason) = soap_fault(&text) {
                        if is_auth_fault(&reason) {
                            return Err(OnvifFail::Auth(format!(
                                "设备拒绝登录：{reason}——核对「登录用户」与「登录密码」；账号被锁定时到摄像机网页端解锁"
                            )));
                        }
                        return Err(OnvifFail::Other(format!("设备拒绝该请求：{reason}")));
                    }
                    return Ok(text);
                }
                401 | 403 => {
                    if attempt >= 2 {
                        return Err(OnvifFail::Auth(format!(
                            "{host}:{port} 拒绝登录（HTTP {status}）：核对「登录用户」与「登录密码」（ONVIF 通常与网页端同一账号，海康默认 admin）；账号被锁定请到网页端解锁",
                            host = self.host,
                            port = self.port,
                            status = head.status
                        )));
                    }
                    let Some(challenge_raw) = head.www_authenticate.as_deref() else {
                        return Err(OnvifFail::Auth(format!(
                            "{host}:{port} 回 {status} 却没带 WWW-Authenticate：这台机的 ONVIF 可能未开启，到摄像机网页端启用 ONVIF 并单独创建 ONVIF 用户",
                            host = self.host,
                            port = self.port,
                            status = head.status
                        )));
                    };
                    let kind = camera::auth_from_www_authenticate(Some(challenge_raw));
                    if kind == AuthKind::Digest {
                        match camera::parse_digest_challenge(challenge_raw) {
                            Ok(ch) => self.challenge = Some(ch),
                            Err(e) => return Err(OnvifFail::Other(e)),
                        }
                    }
                    self.http_auth = kind;
                }
                404 | 405 => {
                    return Err(OnvifFail::Other(format!(
                        "{host}:{port} 上没有这个 ONVIF 服务路径（HTTP {status}）：{path}",
                        host = self.host,
                        port = self.port,
                        status = head.status,
                        path = path
                    )));
                }
                other => {
                    // 状态码是 4xx/5xx，但**回包体可能仍是 SOAP Envelope**：实测不少机型（TP-LINK 等）
                    // 拒绝请求时回 400 + 带 onvif.org 命名空间的 SOAP Fault，而不是 401。这说明
                    // 「这台机确实在跑 ONVIF，只是把这次请求拒了」，绝不能按裸状态码误报成
                    // 「没找到摄像机 / ONVIF 没开」——否则现场照着去开 ONVIF 开关，其实是密码填错，
                    // 反而修不好。判据与 `sweep_probe` 同源：认 Envelope，不认状态码。
                    let text = String::from_utf8_lossy(&raw).to_string();
                    let is_soap = is_soap_response(&text);
                    // 认证类 Fault：这台机是 ONVIF、只是拒了口令 → 当场判死，**绝不换版本/端口再撞**
                    // （海康/大华把失败登录计入锁定，认证类再撞一次=多记一次，好账号会被锁死）。
                    if is_soap {
                        if let Some(reason) = soap_fault(&text) {
                            if is_auth_fault(&reason) {
                                return Err(OnvifFail::Auth(format!(
                                    "{host}:{port} 拒绝登录（{reason}）：这套账号口令相机不认，核对「登录用户」与「登录密码」——就是相机网页或厂商 App 登录用的那套（多数机型 ONVIF 与网页同账号同口令）；连续填错可能被相机临时锁定，到相机网页端解锁或稍后再试",
                                    host = self.host,
                                    port = self.port,
                                    reason = reason
                                )));
                            }
                        }
                    }
                    // 非认证（或压根不是 SOAP）：先赌一把它只认 SOAP 1.1，换版本再给一次机会。
                    // 认证类上面已拦下，这里换版本重试不会多记一次登录失败。
                    if self.version == SoapVersion::V12 && attempt < 2 && matches!(other, 400 | 415 | 500) {
                        self.version = SoapVersion::V11;
                        continue;
                    }
                    // 版本也试过了：带 Envelope 的说清「这台机是 ONVIF、只是拒了这个动作/路径」，
                    // 否则才按裸状态码给一句通用话术。
                    if is_soap {
                        if let Some(reason) = soap_fault(&text) {
                            return Err(OnvifFail::Other(format!(
                                "{host}:{port} 是 ONVIF 设备，但拒绝了这次请求：{reason}",
                                host = self.host,
                                port = self.port,
                                reason = reason
                            )));
                        }
                        return Err(OnvifFail::Other(format!(
                            "{host}:{port} 回 HTTP {status} 却带 SOAP Envelope：这台机确实在跑 ONVIF，多半只认别的动作或服务路径",
                            host = self.host,
                            port = self.port,
                            status = other
                        )));
                    }
                    return Err(OnvifFail::Other(camera::http_status_reason(other)));
                }
            }
        }
    }

    /// 找 `\r\n\r\n` 的结束位置（`camera.rs` 里那份是私有的，这里只要一个判定）。
    fn head_end(raw: &[u8]) -> Option<usize> {
        raw.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
    }

    /// 发一条 POST 并收完整个响应。有界性靠三件事：连接与每次读写都带超时、
    /// 响应头上限 64 KB、整体字节上限。任何一条超限就断开，绝不无界等下去。
    fn post(&self, path: &str, action: &str, body: &str, security: Option<&str>) -> Result<(camera::HttpHead, Vec<u8>), String> {
        let envelope = soap_envelope(self.version, security, body);
        let bytes = envelope.as_bytes();
        let host_header = if self.port == 80 {
            self.host.clone()
        } else {
            format!("{}:{}", self.host, self.port)
        };
        let mut lines = vec![
            format!("POST {path} HTTP/1.1"),
            format!("Host: {host_header}"),
            format!("Content-Type: {}", soap_content_type(self.version, action)),
            format!("Content-Length: {}", bytes.len()),
            "Connection: close".to_string(),
            format!("User-Agent: banghe/{} (onvif)", env!("CARGO_PKG_VERSION")),
        ];
        if let Some(extra) = soap_action_header(self.version, action) {
            lines.push(extra);
        }
        if let Some(auth) = self.http_authorization(path) {
            lines.push(format!("Authorization: {auth}"));
        }
        let mut buf = lines.join("\r\n").into_bytes();
        buf.extend_from_slice(b"\r\n\r\n");
        buf.extend_from_slice(bytes);

        let mut stream = camera::connect_to(&self.host, self.port)?;
        stream
            .set_read_timeout(Some(SOAP_TIMEOUT))
            .and_then(|_| stream.set_write_timeout(Some(SOAP_TIMEOUT)))
            .map_err(|e| camera::net_reason(&e, "设置 ONVIF 超时"))?;
        stream
            .write_all(&buf)
            .and_then(|_| stream.flush())
            .map_err(|e| camera::net_reason(&e, "向摄像机发 ONVIF 请求"))?;

        let cap = SOAP_MAX_BODY + HEAD_SLACK;
        let mut raw: Vec<u8> = Vec::with_capacity(8 * 1024);
        let mut chunk = [0u8; 8 * 1024];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    raw.extend_from_slice(&chunk[..n]);
                    if Self::head_end(&raw).filter(|e| *e > MAX_HEAD_BYTES).is_some() {
                        return Err("ONVIF 响应头超过 64 KB，判定为异常回包".into());
                    }
                    if let Ok(head) = camera::parse_http_head(&raw) {
                        if let Some(cl) = head.content_length {
                            if cl > SOAP_MAX_BODY {
                                return Err(format!(
                                    "ONVIF 回包声明 {} KB，超过 {} KB 上限：异常设备或路径不对",
                                    cl / 1024,
                                    SOAP_MAX_BODY / 1024
                                ));
                            }
                            if raw.len() >= head.body_start + cl {
                                break;
                            }
                        }
                    }
                    if raw.len() > cap {
                        return Err(format!("ONVIF 回包超过 {} KB 上限，已断开", SOAP_MAX_BODY / 1024));
                    }
                }
                Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                    return Err(format!(
                        "ONVIF 请求超时（{} 秒）：检查网线与摄像头是否在线",
                        SOAP_TIMEOUT.as_secs()
                    ));
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(camera::net_reason(&e, "读 ONVIF 回包")),
            }
        }
        if raw.is_empty() {
            return Err(format!(
                "{host}:{port} 没回任何字节：端口开着但这条路径上没服务，或设备已掉线",
                host = self.host,
                port = self.port
            ));
        }
        let head = camera::parse_http_head(&raw)?;
        Ok((head, raw))
    }
}

// ============================================================ 探测主流程

/// ONVIF 服务路径候选。现场最常见的是 `/onvif/device_service`（海康、大华、宇视、TP-LINK
/// 全是它），`/onvif/service` 与 `/onvif` 是 Axis 与部分 OpenIPC 的写法。
/// 台账 `onvifPath` 若填过就排第一（重测时不必再扫一遍）。
pub fn device_path_candidates(explicit: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(p) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(if p.starts_with('/') { p.to_string() } else { format!("/{p}") });
    }
    for p in ["/onvif/device_service", "/onvif/service", "/onvif"] {
        if !out.iter().any(|e| e == p) {
            out.push(p.to_string());
        }
    }
    out
}

/// Media 服务路径候选（`GetServices`/`GetCapabilities` 都定位不到时的兜底）。
/// 设备自报那条排第一，其余是现网厂商实际用过的写法。
pub fn media_path_candidates(media_xaddr: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(raw) = media_xaddr {
        if let Ok(p) = split_url(raw) {
            out.push(p.path);
        }
    }
    for p in ["/onvif/media_service", "/onvif/Media", "/onvif/service", "/onvif"] {
        if !out.iter().any(|e| e == p) {
            out.push(p.to_string());
        }
    }
    out
}

/// 一档 Profile：token 与可读名。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnvifProfile {
    pub token: String,
    pub name: String,
}

/// `GetProfiles` 回包 → 档位列表（最多 [`MAX_PROFILES`] 条）。
///
/// 段名先按规范认 `Profile`，再退 `Profiles`：海康与不少大华固件回的是
/// `<tdt:Profiles token=… fixed=…>`（复数），只认单数会在这些机型上直接读不到码流。
/// 段内**第一个** `Token` 是该档自己的 token。
pub fn parse_profiles(xml: &str) -> Vec<OnvifProfile> {
    let mut sections = xml_sections(xml, "Profile");
    if sections.is_empty() {
        sections = xml_sections(xml, "Profiles");
    }
    sections
        .into_iter()
        .filter_map(|section| {
            // 子元素优先（规范形态），退到开标签上的 `token` 属性（老固件只写属性）
            let token = xml_text(&section, "Token")
                .or_else(|| xml_attr(&section, "Profile", "token"))
                .or_else(|| xml_attr(&section, "Profiles", "token"))?;
            let name = xml_text(&section, "Name").unwrap_or_else(|| token.clone());
            Some(OnvifProfile { token, name })
        })
        .take(MAX_PROFILES)
        .collect()
}

/// 选主/子两档：第一档作**主码流**（抓拍要清晰），最后一档作**子码流**（实时画面吃带宽）。
/// 只有一档时两者同档，调用方要在结论里点一句"只有一条码流"。
///
/// 顺序不是随便排的：ONVIF 不保证 Profile 的先后就是主/子，但现网机型（海康 `Profile_1`/
/// `Profile_2`、大华 `MediaProfile000`/`001`）都把主码流放第一档。真放反了的机型，
/// 现场在「高级参数」里改 `snapshotUrl`/`rtspUrl` 即可——探测结论带着档名，看得见选的是谁。
pub fn pick_streams(profiles: &[OnvifProfile]) -> Option<(usize, usize)> {
    if profiles.is_empty() {
        return None;
    }
    Some((0, profiles.len() - 1))
}

/// 把探测结果拼成台账配置。**只取设备回值的路径与端口，host 一律是台账那一台**（边界①）。
/// 键与 `camera::target_from_config` / `camera_stream::rtsp_target` 读的键逐字对齐，
/// 落库后抓拍与预览两条通道直接可用；`onvifPath` 只是给下次重测少扫一遍用。
pub fn build_config(
    host: &str,
    snapshot: &UrlParts,
    preview: Option<&UrlParts>,
    stream: Option<&UrlParts>,
    auth: AuthKind,
    user: Option<&str>,
    password: Option<&str>,
    onvif_path: &str,
) -> std::collections::BTreeMap<String, String> {
    let mut config = std::collections::BTreeMap::new();
    config.insert("host".to_string(), host.to_string());
    config.insert("port".to_string(), snapshot.port.to_string());
    config.insert("snapshotUrl".to_string(), snapshot.path.clone());
    if let Some(p) = preview {
        config.insert("previewUrl".to_string(), p.path.clone());
    }
    if let Some(s) = stream {
        config.insert("rtspUrl".to_string(), s.path.clone());
        config.insert("rtspPort".to_string(), s.port.to_string());
    }
    config.insert("auth".to_string(), auth_name(auth).to_string());
    if let Some(u) = user {
        config.insert("user".to_string(), u.to_string());
    }
    if let Some(p) = password {
        config.insert("password".to_string(), p.to_string());
    }
    config.insert("onvifPath".to_string(), onvif_path.to_string());
    config
}

pub fn auth_name(auth: AuthKind) -> &'static str {
    match auth {
        AuthKind::Digest => "digest",
        AuthKind::Basic => "basic",
        AuthKind::None => "none",
    }
}

/// 实抓一次主码流，确认这条路出得来 JPEG，并**在这一趟学到抓拍口的认证方式**。
///
/// 认证方式必须实测而不是照 ONVIF 服务那一层猜：SOAP 走 WS-Security，抓拍口却是另一套
/// HTTP 认证（海康 Digest、大华/TP-LINK 常 Basic、部分机型匿名放行）。判据与真抓拍同源
/// （同一个 `authorized_get`），所以这里认定的就是过磅时要用的那一种。
/// 匿名只撞一次 401 拿质询，之后带应答重发——与 `detect_hikvision` 同一取舍（少撞少锁号）。
///
/// 回 `(认证方式, 出图 KB, 耗时 ms)`：后两个是**量出来的**，进探测结论给现场看。
/// "检测通过"这四个字不说明任何事，"这台机此刻回一张 412 KB 的图、用了 180 ms"才说明。
fn verify_snapshot(
    host: &str,
    parts: &UrlParts,
    user: Option<&str>,
    password: Option<&str>,
) -> Result<(AuthKind, usize, u128), String> {
    let started = Instant::now();
    let base = SnapshotTarget {
        device_id: 0,
        device_code: String::new(),
        host: host.to_string(),
        port: parts.port,
        path: parts.path.clone(),
        user: user.map(|s| s.to_string()),
        password: password.map(|s| s.to_string()),
        auth: AuthKind::None,
    };
    let (head, raw) = camera::get_with_header(&base, None, camera::SNAPSHOT_FETCH_MAX_BYTES)?;
    match head.status {
        200 => {
            let body = camera::http_body(&raw, &head)?;
            camera::check_jpeg(&body, camera::SNAPSHOT_FETCH_MAX_BYTES)?;
            Ok((AuthKind::None, body.len() / 1024, started.elapsed().as_millis()))
        }
        401 | 403 => {
            let challenge_raw = head.www_authenticate.as_deref().ok_or(format!(
                "{host}:{} 抓拍回 {} 却没带 WWW-Authenticate：这台机的抓拍口不认 ONVIF 给的地址，请在高级参数里手填抓图路径",
                parts.port, head.status
            ))?;
            let kind = camera::auth_from_www_authenticate(Some(challenge_raw));
            let target = SnapshotTarget { auth: kind, ..base.clone() };
            let header = match kind {
                AuthKind::Digest => {
                    let ch = camera::parse_digest_challenge(challenge_raw)?;
                    camera::digest_authorization(&target, &ch)?
                }
                AuthKind::Basic => camera::static_authorization(&target)
                    .ok_or("抓拍口要 basic 认证，但台账里没填登录用户与口令")?,
                AuthKind::None => return Err(format!(
                    "{host}:{} 抓拍被拒（HTTP {}）且没给质询：核对台账的登录用户与口令",
                    parts.port, head.status
                )),
            };
            let (h2, raw2) = camera::get_with_header(&target, Some(&header), camera::SNAPSHOT_FETCH_MAX_BYTES)?;
            if h2.status != 200 {
                return Err(format!(
                    "{host}:{} 已登录但抓拍回 HTTP {}：核对这台机给的 Profile 是不是主码流，或改在高级参数里手填",
                    parts.port, h2.status
                ));
            }
            let body = camera::http_body(&raw2, &h2)?;
            camera::check_jpeg(&body, camera::SNAPSHOT_FETCH_MAX_BYTES)?;
            Ok((kind, body.len() / 1024, started.elapsed().as_millis()))
        }
        other => Err(format!(
            "{host}:{} 抓拍探测回 HTTP {}：{}",
            parts.port,
            other,
            camera::http_status_reason(other)
        )),
    }
}

/// 设备自报的 URL 与台账不是同一台时的处置：留路径、换 host，并记一句要显示给现场的话。
fn adopt_host(host: &str, parts: &UrlParts, notes: &mut Vec<String>, what: &str) -> UrlParts {
    if same_host(&parts.host, host) {
        return parts.clone();
    }
    notes.push(format!("设备自报{what}地址是 {}，已按台账地址访问", parts.host));
    UrlParts {
        scheme: parts.scheme.clone(),
        host: host.to_string(),
        port: parts.port,
        path: parts.path.clone(),
        had_userinfo: parts.had_userinfo,
    }
}

/// `detect` 依次要试的 ONVIF 端口。
///
/// 显式给的那一口排最前（发现阶段拿到的 XAddr 口，或手填的端口），再补齐常见 ONVIF 口。
/// 现场确有「Discovery 把 XAddr 报成 80、ONVIF 实际在 8080/8000」的机型——只试报来的那一口
/// 会把它们误杀成「没找到摄像机」。**口令被拒时 `detect` 主循环当场 `return Auth`**（见下），
/// 绝不换口继续撞，所以补几口不会把账号锁掉（与 `a_wrong_password_stops_after_one_request` 同规矩）。
/// 但**回环地址不补扫**：现场不会把摄像机填成 127.0.0.1，回环补扫只会去戳操作员自己机器上的别的端口。
pub fn onvif_port_candidates(host: &str, supplied: Option<u16>) -> Vec<u16> {
    let mut ports: Vec<u16> = Vec::new();
    if let Some(p) = supplied {
        ports.push(p);
    }
    let loopback = host.parse::<std::net::IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false);
    if !loopback {
        for p in [80u16, 8000, 8080] {
            if !ports.contains(&p) {
                ports.push(p);
            }
        }
    }
    if ports.is_empty() {
        // 回环且没给端口：退回历史默认那一档，行为与补扫前逐字一致
        ports.extend([80, 8000]);
    }
    ports
}

/// 探测一台 ONVIF 摄像机：IP +（可选）端口 + 用户 + 口令，其余全探。
///
/// 步骤与**为什么按这个顺序**：
///  1. `GetDeviceInformation` 认服务路径与口令（一次调用办成两件事，认证被拒即判死，
///     不把失败次数堆给摄像机的登录锁定）；
///  2. `GetServices` → 退 `GetCapabilities` → 退固定路径候选，定位 Media 服务；
///  3. `GetProfiles` 拿档位；
///  4. 主档 `GetSnapshotUri`；子档 `GetSnapshotUri` + `GetStreamUri`；
///  5. **实抓一次主码流**（[`verify_snapshot`]）：这是过磅抓拍真正要的端点，探它 = 确认
///     这条路出得来图，顺带学到抓拍口的认证方式。
pub fn detect(
    raw_host: &str,
    port: Option<u16>,
    user: Option<&str>,
    password: Option<&str>,
    onvif_path: Option<&str>,
) -> Result<camera::CameraDetect, OnvifFail> {
    let (host, host_port) = camera::normalize_host(raw_host, port).map_err(OnvifFail::Other)?;
    let ports = onvif_port_candidates(&host, host_port.or(port));
    let user = user.map(str::trim).filter(|s| !s.is_empty());
    let password = password.filter(|s| !s.is_empty()).map(|s| s.to_string());
    let pwd = password.as_deref();

    let mut unreachable: Vec<String> = Vec::new();
    for p in ports {
        let mut session = OnvifSession::new(&host, p, user, pwd);
        let mut hit: Option<(String, String)> = None; // (device 服务路径, GetDeviceInformation 回包)
        for path in device_path_candidates(onvif_path) {
            match session.call(&path, action_device_information(), &body_device_information()) {
                Ok(xml) => {
                    hit = Some((path, xml));
                    break;
                }
                // 口令被拒 / 设备压根没开 ONVIF：这台机答得上来，换路径换口继续撞
                // 只会把账号锁掉——当场判死，与 `detect_hikvision` 同一条规矩
                Err(fail @ OnvifFail::Auth(_)) => return Err(fail),
                Err(e) => {
                    unreachable.push(format!("{host}:{p}{path} —— {}", e.msg()));
                    continue;
                }
            }
        }
        let (device_path, info_xml) = match hit {
            Some(v) => v,
            None => continue,
        };

        let manufacturer = xml_text(&info_xml, "Manufacturer").unwrap_or_default();
        let model = xml_text(&info_xml, "Model").unwrap_or_default();
        let serial = xml_text(&info_xml, "SerialNumber").unwrap_or_default();

        // ---- 定位 Media 服务（先 GetServices，**只有它没给出 media 才**退 GetCapabilities）
        // 写成 `for probe in [call(..), call(..)]` 会让两次调用**都先执行**再进循环——
        // 数组元素是即时求值的。多出来的那一趟 GetCapabilities 在现网机型上不便宜
        // （回包带全部能力段，几十 KB），而且每台机都白撞一次。这条由回环测试的往返次数钉住。
        let mut media_xaddr: Option<String> = None;
        for (action, body) in [
            (action_get_services(), body_get_services()),
            (action_get_capabilities(), body_get_capabilities()),
        ] {
            if media_xaddr.is_some() {
                break;
            }
            let Ok(xml) = session.call(&device_path, action, &body) else { continue };
            media_xaddr = service_xaddrs(&xml).into_iter().find(|(cat, _)| cat == "media").map(|(_, a)| a);
        }

        // Media 服务可能挂在别的端口（部分机型在 2020/8890）。跨口就换 session：
        // host 仍是台账那一台，端口来自设备自报，且**必须与台账同一 host**。
        let media_port = media_xaddr
            .as_deref()
            .and_then(|u| split_url(u).ok())
            .filter(|u| same_host(&u.host, &host))
            .map(|u| u.port)
            .unwrap_or(p);
        let mut media = OnvifSession::new(&host, media_port, user, pwd);
        media.version = session.version;
        // 质询按 URI 签，跨 session 复用会算错，交给它自己重新学

        let mut profiles: Vec<OnvifProfile> = Vec::new();
        let mut media_path = String::new();
        for path in media_path_candidates(media_xaddr.as_deref()) {
            match media.call(&path, action_get_profiles(), &body_get_profiles()) {
                Ok(xml) => {
                    profiles = parse_profiles(&xml);
                    if !profiles.is_empty() {
                        media_path = path;
                        break;
                    }
                }
                Err(OnvifFail::Auth(e)) => return Err(OnvifFail::Auth(e)),
                Err(_) => continue,
            }
        }
        if profiles.is_empty() {
            let who = match (manufacturer.as_str(), model.as_str()) {
                ("", "") => "已认出 ONVIF".to_string(),
                (m, "") => format!("已认出 ONVIF（{m}）"),
                (m, d) => format!("已认出 ONVIF（{m} {d}）"),
            };
            return Err(OnvifFail::Other(format!(
                "{host} {who}，但读不到码流配置：这台机的 ONVIF 可能只开了 Device 服务，或该账号没有媒体配置权限"
            )));
        }

        let (main_idx, sub_idx) = pick_streams(&profiles).ok_or_else(|| {
            OnvifFail::Other(format!("{host} 的 ONVIF 没给出任何码流配置档"))
        })?;
        let main = &profiles[main_idx];
        let sub = &profiles[sub_idx];

        // 主档抓图地址：部分机型（如 TP-LINK 枪球联动）ONVIF 通、Profile 也读得到，
        // 但 GetSnapshotUri 不给 Uri。抓拍与实时画面是两条独立通道，不能因为抓图缺席
        // 就把整趟探测判死——先尽力把 RTSP 取回来，抓图路径留给现场在高级参数里补。
        let snapshot = media
            .call(&media_path, action_get_snapshot_uri(), &body_get_snapshot_uri(&main.token))
            .ok()
            .and_then(|x| xml_text(&x, "Uri"))
            .and_then(|u| split_url(&u).ok());

        // 主档拉流地址（高清）：主/子档各有一条 GetStreamUri，过去只问子档，
        // 主码流路径只能照厂商文档猜（如 /stream1）——现在两条都让设备自报。
        // 单档机时主档这条就是唯一的拉流地址，下面直接用，不多发一趟。
        let main_stream = if sub_idx != main_idx {
            media
                .call(&media_path, action_get_stream_uri(), &body_get_stream_uri(&main.token))
                .ok()
                .and_then(|x| xml_text(&x, "Uri"))
                .and_then(|u| split_url(&u).ok())
        } else {
            None
        };

        // 子档：只有一档时不重复问抓图，但 RTSP 仍要拿（单档机靠它出画面）。
        let (preview, stream) = if sub_idx != main_idx {
            let preview = media
                .call(&media_path, action_get_snapshot_uri(), &body_get_snapshot_uri(&sub.token))
                .ok()
                .and_then(|x| xml_text(&x, "Uri"))
                .and_then(|u| split_url(&u).ok());
            let stream = media
                .call(&media_path, action_get_stream_uri(), &body_get_stream_uri(&sub.token))
                .ok()
                .and_then(|x| xml_text(&x, "Uri"))
                .and_then(|u| split_url(&u).ok());
            (preview, stream)
        } else {
            let stream = media
                .call(&media_path, action_get_stream_uri(), &body_get_stream_uri(&main.token))
                .ok()
                .and_then(|x| xml_text(&x, "Uri"))
                .and_then(|u| split_url(&u).ok());
            (None, stream)
        };
        let stream = stream.or_else(|| main_stream.clone());

        // 两条独立通道都空 = 这台机此刻什么都给不了，判死。
        if snapshot.is_none() && stream.is_none() {
            return Err(OnvifFail::Other(format!(
                "{host} 既没给出「{}」的抓拍地址，也没给出 RTSP 地址：改选别的 Profile，或在高级参数里手填抓图路径与 RTSP 地址",
                main.name
            )));
        }

        let mut notes: Vec<String> = Vec::new();
        let snapshot = snapshot.map(|s| adopt_host(&host, &s, &mut notes, "抓拍"));
        let preview = preview.map(|p| adopt_host(&host, &p, &mut notes, "预览"));
        let stream = stream.map(|s| adopt_host(&host, &s, &mut notes, "拉流"));
        let main_stream = main_stream.map(|s| adopt_host(&host, &s, &mut notes, "主码流"));
        if snapshot.as_ref().map(|s| s.had_userinfo).unwrap_or(false)
            || stream.as_ref().map(|s| s.had_userinfo).unwrap_or(false)
        {
            notes.push("设备在地址里带了口令，已忽略（口令只用台账里填的那份）".to_string());
        }

        // ---- 实测两条通道：有抓图地址就实抓一次 JPEG（顺带学到抓拍口认证方式）；
        // RTSP 一律真发一次 DESCRIBE 验地址。拉不通时——抓拍这条通的算部分成功（绿框说抓拍实测，
        // 拉流失败附在后面）；只有 RTSP 一条道可走却没拉通，就是整趟失败（别替现场下会翻车的结论）。
        let snap = match snapshot.as_ref() {
            Some(s) => Some(verify_snapshot(&host, s, user, pwd).map_err(OnvifFail::Other)?),
            None => None,
        };
        let mut detected_codec: Option<camera_stream::VideoCodec> = None;
        let rtsp_ok = match stream.as_ref() {
            Some(s) => {
                let target = camera_stream::RtspTarget {
                    code: String::new(),
                    host: host.clone(),
                    port: s.port,
                    path: s.path.clone(),
                    user: user.map(str::to_string),
                    password: password.clone(),
                };
                let (ok, why, codec) = camera_stream::probe_rtsp_info(&target);
                if !ok {
                    if snapshot.is_none() {
                        return Err(OnvifFail::Other(format!(
                            "{host} 没给 HTTP 抓图地址，实测 RTSP 又拉不通：{why}"
                        )));
                    }
                    notes.push(format!("RTSP 口 {} 拉不通：{why}", s.port));
                }
                detected_codec = codec;
                ok
            }
            None => false,
        };

        // 台账配置：抓拍通道在时走 build_config（含 snapshotUrl 与学来的认证）；抓拍缺席时
        // 另拼一份只带 RTSP 的——**不写 snapshotUrl、也不替设备编 auth**（这趟没发过任何 HTTP
        // 抓图请求，写死 digest 等于替一台只肯 Basic 的机编一个认证方式）。
        let mut config = match (&snapshot, snap) {
            (Some(s), Some((auth, _, _))) => {
                build_config(&host, s, preview.as_ref(), stream.as_ref(), auth, user, pwd, &device_path)
            }
            _ => {
                let mut cfg = std::collections::BTreeMap::new();
                cfg.insert("host".to_string(), host.clone());
                cfg.insert("port".to_string(), p.to_string());
                if let Some(st) = stream.as_ref() {
                    cfg.insert("rtspUrl".to_string(), st.path.clone());
                    cfg.insert("rtspPort".to_string(), st.port.to_string());
                }
                if let Some(u) = user {
                    cfg.insert("user".to_string(), u.to_string());
                }
                if let Some(pw) = pwd {
                    cfg.insert("password".to_string(), pw.to_string());
                }
                cfg.insert("onvifPath".to_string(), device_path.clone());
                cfg
            }
        };
        // 主/子码流两条路径都由接口自报落台账：默认 rtspUrl 吃省带宽的子码流，
        // rtspMainUrl / rtspSubUrl 留给现场一键切换高清与流畅，不必猜厂商命名。
        if let Some(ms) = main_stream.as_ref() {
            if let Some(sub) = stream.as_ref() {
                if ms.path != sub.path {
                    config.insert("rtspMainUrl".to_string(), ms.path.clone());
                    config.insert("rtspSubUrl".to_string(), sub.path.clone());
                    if ms.port != sub.port {
                        config.insert("rtspMainPort".to_string(), ms.port.to_string());
                        config.insert("rtspSubPort".to_string(), sub.port.to_string());
                    }
                }
            }
        }

        // 结论：抓拍与实时画面各自实测，量出来的才写。
        let mut measured_bits: Vec<String> = Vec::new();
        if let Some((_, kb, ms)) = snap {
            measured_bits.push(format!("已实测出图 {kb} KB / {ms} ms"));
        }
        if rtsp_ok {
            if snapshot.is_some() {
                measured_bits.push(format!(
                    "已实测拉通（{}）",
                    detected_codec.map(|c| c.name()).unwrap_or("RTSP")
                ));
            } else {
                measured_bits.push("已实测拉通 RTSP 实时流".to_string());
                measured_bits.push("这台机没给 HTTP 抓图地址，过磅抓拍自动改从 RTSP 取帧（实时画面不受影响）".to_string());
            }
        }
        if main_idx == sub_idx {
            notes.push(format!("这台机只有一条码流（{}），实时画面吃的就是主码流，可能占带宽", main.name));
        }
        if snapshot.is_some() && stream.is_none() {
            notes.push("设备没给 RTSP 地址，实时画面要在高级参数里手填 rtspUrl".to_string());
        }
        if media_port != p {
            notes.push(format!("媒体服务在端口 {media_port}"));
        }
        if let Some(ms) = main_stream.as_ref() {
            if stream.as_ref().map(|s| s.path.as_str()) != Some(ms.path.as_str()) {
                notes.push(format!(
                    "主码流 {} 已由接口自报（高级参数 rtspMainUrl，填进 rtspUrl 可切高清）",
                    ms.path
                ));
            }
        }
        let vendor = match (manufacturer.as_str(), model.as_str()) {
            ("", "") => String::new(),
            (m, "") => format!("{m} "),
            (m, d) => format!("{m} {d} "),
        };
        let message = format!(
            "ONVIF：{host}（{vendor}抓拍 {main} · 预览 {sub}{serial}）{measured}{notes}",
            main = main.name,
            sub = sub.name,
            serial = if serial.is_empty() { String::new() } else { format!(" · SN {serial}") },
            measured = if measured_bits.is_empty() {
                String::new()
            } else {
                format!(" · {}", measured_bits.join(" · "))
            },
            notes = if notes.is_empty() {
                String::new()
            } else {
                format!("；{}", notes.join("；"))
            }
        );
        return Ok(camera::CameraDetect { config, message });
    }

    Err(OnvifFail::Other(format!(
        "连不上这台 ONVIF 摄像机：{}",
        if unreachable.is_empty() {
            format!("{host} 未响应，检查 IP、网线与电源")
        } else {
            let mut list = unreachable;
            list.truncate(3);
            list.join("；")
        }
    )))
}

// ============================================================ 命令层

/// 探测内网 ONVIF 摄像机（相机驱动 `onvif` 走这一条）。
/// 入参形状与 `camera_detect` 一致，多一个 `onvifPath`（发现阶段拿到的服务路径，可空）。
#[command]
pub async fn camera_detect_onvif(
    host: String,
    port: Option<u16>,
    user: Option<String>,
    password: Option<String>,
    onvif_path: Option<String>,
) -> Result<camera::CameraDetect, String> {
    let host = host.trim().to_string();
    let user = user.filter(|s| !s.trim().is_empty());
    let password = password.filter(|s| !s.is_empty());
    if host.is_empty() {
        return Err("先填摄像机的 IP 地址".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        detect(&host, port, user.as_deref(), password.as_deref(), onvif_path.as_deref()).map_err(|e| e.msg())
    })
    .await
    .map_err(|e| format!("ONVIF 检测任务失败：{e}"))?
}

/// 扫一遍局域网的 ONVIF 摄像机（不需要口令，只回地址与名称）。
#[command]
pub async fn camera_onvif_discover() -> Result<Vec<OnvifDevice>, String> {
    tauri::async_runtime::spawn_blocking(|| discover().map_err(|e| e.msg()))
        .await
        .map_err(|e| format!("ONVIF 扫描任务失败：{e}"))?
}

// ============================================================ PTZ 命令层

/// 解析出的云台端点：PTZ 服务挂在哪个端口/路径、用哪一档 profile。
/// host 恒等于台账那一台（发现阶段已按 `same_host` 收敛，绝不照设备自报的 host 连）。
#[derive(Debug, Clone, PartialEq, Eq)]
struct PtzEndpoint {
    port: u16,
    path: String,
    token: String,
}

/// 按 code 缓存已解析的云台端点，免得每按一次方向键都重跑一遍 GetCapabilities+GetProfiles。
/// 台账配置一变（`invalidate_stream`）就摘掉这一路，下次重探。
static PTZ_CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, PtzEndpoint>>> =
    std::sync::OnceLock::new();

fn ptz_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, PtzEndpoint>> {
    PTZ_CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// 台账改了这台相机配置时清掉它的云台端点缓存（由 `camera_stream::invalidate_stream` 调）。
pub fn invalidate_ptz(code: &str) {
    if let Ok(mut map) = ptz_cache().lock() {
        map.remove(code);
    }
}

/// 从台账行取云台发现要用的 host / 端口 / 用户 / 口令 / device 路径（都不含明文口令外泄）。
fn ptz_context(row: &camera::LiveRow) -> Result<(String, Option<u16>, Option<String>, Option<String>, Option<String>), String> {
    let cfg: serde_json::Value = serde_json::from_str(&row.config_json)
        .map_err(|_| format!("摄像机「{}」的配置不是合法 JSON", row.code))?;
    let host = camera::text(&cfg, &["host", "ip", "address"])
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("摄像机「{}」台账里没填 IP 地址", row.code))?;
    let port = camera::text(&cfg, &["port"]).and_then(|p| p.parse::<u16>().ok());
    let (user, password) = camera::credentials(&cfg, row.secret_json.as_deref());
    let onvif_path = camera::text(&cfg, &["onvifPath", "onvif_path"]);
    Ok((host, port, user, password, onvif_path))
}

/// 发现这台机的云台端点：device 服务 → GetCapabilities（退 GetServices）拿 PTZ XAddr →
/// Media 服务 GetProfiles 挑带 PTZConfiguration 的那一档。任一环拿不到 = 这台机不接云台。
/// 全程只认台账 host（XAddr 的 host 不等台账就丢），与探测其余通道同一条 SSRF 边界。
fn discover_ptz(
    host: &str,
    port: Option<u16>,
    user: Option<&str>,
    password: Option<&str>,
    onvif_path: Option<&str>,
) -> Result<PtzEndpoint, OnvifFail> {
    let (h, hp) = camera::normalize_host(host, port).map_err(OnvifFail::Other)?;
    let ports = onvif_port_candidates(&h, hp.or(port));
    let mut last_err: Option<OnvifFail> = None;
    for p in ports {
        let mut device = OnvifSession::new(&h, p, user, password);
        let mut device_path: Option<String> = None;
        for path in device_path_candidates(onvif_path) {
            match device.call(&path, action_device_information(), &body_device_information()) {
                Ok(_) => {
                    device_path = Some(path);
                    break;
                }
                Err(fail @ OnvifFail::Auth(_)) => return Err(fail),
                Err(e) => {
                    last_err = Some(e);
                    continue;
                }
            }
        }
        let Some(device_path) = device_path else { continue };

        // 一次 GetCapabilities 同时拿 media 与 ptz 的 XAddr；老固件不给就退 GetServices。
        let mut ptz_xaddr: Option<String> = None;
        let mut media_xaddr: Option<String> = None;
        for (action, body) in [
            (action_get_capabilities(), body_get_capabilities()),
            (action_get_services(), body_get_services()),
        ] {
            if ptz_xaddr.is_some() && media_xaddr.is_some() {
                break;
            }
            let Ok(xml) = device.call(&device_path, action, &body) else { continue };
            let addrs = service_xaddrs(&xml);
            if ptz_xaddr.is_none() {
                ptz_xaddr = addrs.iter().find(|(c, _)| c == "ptz").map(|(_, a)| a.clone());
            }
            if media_xaddr.is_none() {
                media_xaddr = addrs.iter().find(|(c, _)| c == "media").map(|(_, a)| a.clone());
            }
        }
        let Some(ptz_xaddr) = ptz_xaddr else {
            return Err(OnvifFail::Other(format!(
                "{h} 没报出 PTZ（云台）服务：这台机大概率不支持云台，或该账号没有云台权限"
            )));
        };
        // XAddr 的 host 必须等于台账那一台，端口照它自报的（可能挂在别的口）。
        let ptz_parts = split_url(&ptz_xaddr).ok().filter(|u| same_host(&u.host, &h));
        let ptz_port = ptz_parts.as_ref().map(|u| u.port).unwrap_or(p);

        // Media 服务 GetProfiles → 挑带 PTZConfiguration 的那一档 token。
        let media_port = media_xaddr
            .as_deref()
            .and_then(|u| split_url(u).ok())
            .filter(|u| same_host(&u.host, &h))
            .map(|u| u.port)
            .unwrap_or(p);
        let mut media = OnvifSession::new(&h, media_port, user, password);
        media.version = device.version;
        let mut token: Option<String> = None;
        for path in media_path_candidates(media_xaddr.as_deref()) {
            if let Ok(xml) = media.call(&path, action_get_profiles(), &body_get_profiles()) {
                // 优先带 PTZConfiguration 的档；一档都没有就退主档（部分机型 PTZ 挂在主 profile）
                token = pick_ptz_token(&xml).or_else(|| {
                    parse_profiles(&xml).into_iter().next().map(|pr| pr.token)
                });
                if token.is_some() {
                    break;
                }
            }
        }
        let Some(token) = token else {
            return Err(OnvifFail::Other(format!(
                "{h} 有云台服务但读不到带云台配置的码流档：到设备中心确认这台机已启用云台（PTZ）"
            )));
        };

        // PTZ 服务路径：设备自报那条先试，再退固定候选。
        let mut ptz = OnvifSession::new(&h, ptz_port, user, password);
        ptz.version = device.version;
        let mut ptz_path: Option<String> = None;
        for path in ptz_path_candidates(Some(&ptz_xaddr)) {
            // 用一趟 Stop 探活：Stop 对静止的云台是无害空操作，能验路径 + 认证都对。
            match ptz.call(&path, action_stop(), &body_stop(&token)) {
                Ok(_) => {
                    ptz_path = Some(path);
                    break;
                }
                Err(fail @ OnvifFail::Auth(_)) => return Err(fail),
                Err(_) => continue,
            }
        }
        let Some(path) = ptz_path else {
            return Err(OnvifFail::Other(format!(
                "{h}:{ptz_port} 报了 PTZ 服务但请求进不去：核对云台权限与 ONVIF 端口",
                ptz_port = ptz_port
            )));
        };
        return Ok(PtzEndpoint { port: ptz_port, path, token });
    }
    Err(last_err.unwrap_or_else(|| OnvifFail::Other(format!("{h} 未响应云台探测，检查 IP、网线与电源"))))
}

/// 取（或首次发现后缓存）这一路的云台端点。
fn ptz_endpoint_for(code: &str, row: &camera::LiveRow) -> Result<PtzEndpoint, OnvifFail> {
    if let Some(hit) = ptz_cache().lock().ok().and_then(|m| m.get(code).cloned()) {
        return Ok(hit);
    }
    let (host, port, user, password, onvif_path) = ptz_context(row).map_err(OnvifFail::Other)?;
    let ep = discover_ptz(&host, port, user.as_deref(), password.as_deref(), onvif_path.as_deref())?;
    if let Ok(mut m) = ptz_cache().lock() {
        m.insert(code.to_string(), ep.clone());
    }
    Ok(ep)
}

/// 云台能力探测结果。`supported=false` 时 `reason` 是给现场看的人话（为什么不能调云台）。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtzStatus {
    pub supported: bool,
    pub reason: String,
}

/// 台账改了这台相机配置时清掉它的云台端点缓存（由 `camera_stream::invalidate_stream` 调）。
// （实现见上文 `invalidate_ptz`，这里只留命令层。）

/// 读这一路的台账行（含口令），复用抓拍/预览同一条判据：Mock 档、已停用、本机 USB 机一律不给调云台。
async fn ptz_row(app: &tauri::AppHandle, code: &str) -> Result<camera::LiveRow, String> {
    let code = code.to_string();
    crate::orders::read_only(app, move |conn| camera::live_preview_row(conn, &code), "云台配置").await
}

/// 探测这台相机支不支持云台（决定界面上露不露方向键盘）。只缓存端点，不写台账。
#[command]
pub async fn camera_ptz_probe(app: tauri::AppHandle, code: String) -> Result<PtzStatus, String> {
    let row = ptz_row(&app, &code).await?;
    tauri::async_runtime::spawn_blocking(move || match ptz_endpoint_for(&code, &row) {
        Ok(_) => PtzStatus { supported: true, reason: "支持云台控制".into() },
        Err(e) => PtzStatus { supported: false, reason: e.msg() },
    })
    .await
    .map_err(|e| format!("云台探测任务失败：{e}"))
}

/// 连续转动云台。`pan`/`tilt`/`zoom` 归一化到 [-1,1]（正：右 / 上 / 放大）。设备侧 2 秒自动停，
/// 前端按住期间自行续发、松手调 [`camera_ptz_stop`]。
#[command]
pub async fn camera_ptz_move(
    app: tauri::AppHandle,
    code: String,
    pan: f32,
    tilt: f32,
    zoom: Option<f32>,
) -> Result<(), String> {
    let row = ptz_row(&app, &code).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let ep = ptz_endpoint_for(&code, &row).map_err(|e| e.msg())?;
        let (host, _port, user, password, _) = ptz_context(&row)?;
        let (h, _) = camera::normalize_host(&host, None)?;
        let mut ptz = OnvifSession::new(&h, ep.port, user.as_deref(), password.as_deref());
        ptz.call(
            &ep.path,
            action_continuous_move(),
            &body_continuous_move(&ep.token, pan, tilt, zoom, 2),
        )
        .map(|_| ())
        .map_err(|e| e.msg())
    })
    .await
    .map_err(|e| format!("云台转动任务失败：{e}"))?
}

/// 停云台（松手 / 离开画面格 / 切页都发）。设备对"本来就没在动"可能回 Fault，那不算错，吞掉。
#[command]
pub async fn camera_ptz_stop(app: tauri::AppHandle, code: String) -> Result<(), String> {
    let row = ptz_row(&app, &code).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let ep = ptz_endpoint_for(&code, &row).map_err(|e| e.msg())?;
        let (host, _port, user, password, _) = ptz_context(&row)?;
        let (h, _) = camera::normalize_host(&host, None)?;
        let mut ptz = OnvifSession::new(&h, ep.port, user.as_deref(), password.as_deref());
        let _ = ptz.call(&ep.path, action_stop(), &body_stop(&ep.token));
        Ok(())
    })
    .await
    .map_err(|e| format!("云台停止任务失败：{e}"))?
}
