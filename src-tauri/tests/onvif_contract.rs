//! ONVIF 发现与探测的契约测试（04 §4.1 方案 E）
//!
//! 这里钉的是**能在离线机器上判对错**的那一半，也是这一层真正会出错的那一半：
//!  1. **WS-Security 摘要**：SHA-1 与 PasswordDigest 各对 RFC / 官方向量，且与另一套
//!     实现（.NET `SHA1`）逐字节相同——摘要算错的设备端表现只有一句"认证失败"，
//!     没有测试向量根本分不清是口令错还是算法错。
//!  2. **命名空间前缀无关的 XML 读取**：ONVIF 回包全是 `<tds:XAddr>` / `<tt:Uri>`，
//!     按整串标签名找会一个都命中不了（`camera::xml_first_tag` 就是这种），
//!     所以这一条必须拿**带前缀的真实形状**钉住，而不是拿裸标签的自造夹具。
//!  3. **端点只从台账来**：设备自报的 host 一律不用（SSRF 边界），发现阶段按报文源 IP 判。
//!  4. **回填的键与既有通道同源**：探测产出的 `config` 必须能被
//!     `camera::target_from_config` 与 `camera_stream::rtsp_path_from_url` 直接吃下——
//!     这两把尺子就是抓拍与实时画面实际用的那一把，探测绿了而通道读不懂等于没探。
//!  5. **判死与继续试的分界**：口令被拒不再换端口/路径（摄像机会累计失败次数锁号），
//!     路径 404 才继续试下一个候选。
//!
//! 真正碰网络的那一半（`detect` / `discover`）**不在这里跑**：那要一台现网摄像机，
//! 在 CI 与开发机上跑等于把测试挂在一个不存在的 IP 上。网络侧的降级话术由
//! `camera_contract.rs` 里抓拍那几条同源覆盖，这里只保证纯函数与拼装不会错。

use banghe_lib::camera;
use banghe_lib::camera::AuthKind;
use banghe_lib::onvif as onvif;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ============================================================ 摘要与签名

/// SHA-1 的官方测试向量（FIPS 180-1 示例 + RFC 3174 §5）。
/// 三条长度刻意跨在填充边界两侧：55 字节（长度字段落在同一块）、56 字节（要多一块）、
/// 64 字节（整块）——只测 "abc" 的话，把长度写成小端（照抄 MD5 那份）也能过 "abc"。
#[test]
fn sha1_matches_the_official_vectors() {
    assert_eq!(hex(&onvif::sha1(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
    assert_eq!(hex(&onvif::sha1(b"abc")), "a9993e364706816aba3e25717850c26c9cd0d89d");
    assert_eq!(
        hex(&onvif::sha1(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")),
        "84983e441c3bd26ebaae4aa1f95129e5e54670f1"
    );
    assert_eq!(hex(&onvif::sha1(&[b'a'; 64])), "0098ba824b5c16427bd7a1122a5a442a25ec644d");
    // 中文口令按 UTF-8 字节参与摘要（现场真有汉字口令），与 .NET 的 SHA1 一致
    assert_eq!(hex(&onvif::sha1("磅房相机口令".as_bytes())), "c2b46dec2e4d14683fd1b2348e559a853348e45d");
}

/// PasswordDigest = Base64(SHA1(Nonce ‖ Created ‖ Password))。
/// 期望值由另一套实现（.NET `SHA1` + `Convert::ToBase64String`）算出，逐字节对齐：
/// 这不是"自己跟自己比"，所以 Nonce 放前面还是 Created 放前面、摘要还是 Base64 套 Base64
/// 这类写反的错误都会被当场抓住。
#[test]
fn password_digest_matches_an_independent_implementation() {
    let nonce: Vec<u8> = (1u8..=16).collect();
    assert_eq!(
        onvif::password_digest(&nonce, "2026-12-25T00:00:00Z", "admin123"),
        "4HILR+7wQGDdDEcWMGRTEOjv12U="
    );
    let nonce2: Vec<u8> = (1u8..=16).rev().collect();
    assert_eq!(
        onvif::password_digest(&nonce2, "2026-12-25T08:30:15Z", "P@ss&rd<1>"),
        "RrT5wRElcoQ6MWfk8RVN1hhGv8U="
    );
}

/// 含 `&` 与 `<` 的口令：XML 里必须转义，但**摘要用原始字节**。
/// 这两件事分开的意义是——现场抄口令时 `&` 是最常见的一位，转义进摘要的话设备永远验不过，
/// 而报错只会说"登录用户或密码不正确"。
#[test]
fn security_header_escapes_xml_but_digests_raw_password() {
    let nonce: Vec<u8> = (1u8..=16).rev().collect();
    let created = "2026-12-25T08:30:15Z";
    let header = onvif::wsse_security("weigh&op", "P@ss&rd<1>", &nonce, created);
    assert!(header.contains("<wsse:Username>weigh&amp;op</wsse:Username>"), "{header}");
    assert!(!header.contains("weigh&rd"), "未转义的裸 & 不该出现在 Username 里：{header}");
    assert!(header.contains("PasswordDigest\">RrT5wRElcoQ6MWfk8RVN1hhGv8U=<"), "{header}");
    assert!(header.contains(&format!("<wsu:Created>{created}</wsu:Created>")), "{header}");
    // Nonce 以 Base64 出现在头里，且与摘要用的是同一份原始字节
    assert!(header.contains(&format!("<wsse:Nonce EncodingType=\"http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary\">{}", camera::base64_standard(&nonce))));
}

#[test]
fn xml_escape_only_touches_the_three_it_must() {
    assert_eq!(onvif::xml_escape("plain/path?a=b"), "plain/path?a=b");
    assert_eq!(onvif::xml_escape("a&b<c>d"), "a&amp;b&lt;c&gt;d");
    // 引号在元素文本里不需要转义（本模块不往属性位塞用户输入）
    assert_eq!(onvif::xml_escape("说\"引号\""), "说\"引号\"");
}

// ============================================================ SOAP 报文形状

#[test]
fn envelope_switches_namespace_and_security_block() {
    let with = onvif::soap_envelope(onvif::SoapVersion::V12, Some("<wsse:Security/>"), "<body/>");
    assert!(with.contains("xmlns:s=\"http://www.w3.org/2003/05/soap-envelope\""), "{with}");
    assert!(with.contains("<s:Header><wsse:Security/></s:Header>"), "{with}");
    assert!(with.ends_with("<s:Body><body/></s:Body></s:Envelope>"), "{with}");

    let old = onvif::soap_envelope(onvif::SoapVersion::V11, None, "<body/>");
    assert!(old.contains("xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\""), "{old}");
    // 匿名探测不带 Header：老固件对空 Header 段的容忍度更低
    assert!(!old.contains("<s:Header>"), "{old}");
}

#[test]
fn action_travels_differently_per_version() {
    let action = onvif::action_get_profiles();
    assert_eq!(
        onvif::soap_content_type(onvif::SoapVersion::V12, action),
        format!("application/soap+xml;charset=utf-8;action=\"{action}\"")
    );
    assert_eq!(onvif::soap_content_type(onvif::SoapVersion::V11, action), "text/xml;charset=utf-8");
    assert_eq!(onvif::soap_action_header(onvif::SoapVersion::V12, action), None);
    assert_eq!(onvif::soap_action_header(onvif::SoapVersion::V11, action), Some(format!("SOAPAction: \"{action}\"")));
}

#[test]
fn stream_setup_is_pinned_to_unicast_rtsp() {
    let body = onvif::body_get_stream_uri("Media Profile&2");
    assert!(body.contains("<tt:Stream xmlns:tt=\"http://www.onvif.org/ver10/schema\">RTP-Unicast</tt:Stream>"), "{body}");
    assert!(body.contains("<tt:Protocol>RTSP</tt:Protocol>"), "{body}");
    // token 里的 `&` 必须转义，否则整条 SOAP 解析失败
    assert!(body.contains("<tdt:ProfileToken>Media Profile&amp;2</tdt:ProfileToken>"), "{body}");
}

#[test]
fn probe_carries_everything_a_camera_checks() {
    let xml = onvif::probe_message("urn:uuid:11111111-2222");
    for needle in [
        "http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe",
        "<a:MessageID>urn:uuid:11111111-2222</a:MessageID>",
        "<a:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To>",
        "dn:NetworkVideoTransmitter",
        "xmlns:dn=\"http://www.onvif.org/ver10/network/wsdl\"",
        "xmlns:d=\"http://schemas.xmlsoap.org/ws/2005/04/discovery\"",
    ] {
        assert!(xml.contains(needle), "探针缺少 {needle}：{xml}");
    }
}

// ============================================================ 前缀无关的 XML 读取

/// 这一条是本轮最容易出错的地方：ONVIF 回包带命名空间前缀，`<XAddr` 整串找不到 `<tds:XAddr>`。
/// 夹具刻意用**真机形状**（`tds:` / `tt:` / `d:` 混着来，且标签带属性）。
#[test]
fn xml_text_reads_prefixed_plain_and_attributed_tags() {
    let xml = "<tds:GetServicesResponse xmlns:tds=\"http://www.onvif.org/ver10/device/wsdl\">\
               <tds:Service><tds:XAddr>http://192.168.10.64/onvif/media_service</tds:XAddr></tds:Service>\
               </tds:GetServicesResponse>";
    assert_eq!(
        onvif::xml_text(xml, "XAddr").as_deref(),
        Some("http://192.168.10.64/onvif/media_service")
    );
    // 裸标签同样读得到（部分固件用默认命名空间）
    let plain = "<Media><XAddr>http://10.0.0.9/onvif/media</XAddr></Media>";
    assert_eq!(onvif::xml_text(plain, "XAddr").as_deref(), Some("http://10.0.0.9/onvif/media"));
    // 属性里带 URL（含 `:` 与 `/`）不能把标签名切断
    let attributed = "<tt:Uri xmlns:tt=\"http://www.onvif.org/ver10/schema\">rtsp://10.0.0.9:554/Streaming/Channels/102</tt:Uri>";
    assert_eq!(onvif::xml_text(attributed, "Uri").as_deref(), Some("rtsp://10.0.0.9:554/Streaming/Channels/102"));
    // 自闭合没有内容：跳过它，继续找下一个
    let empty_first = "<a:Uri/><a:Uri>http://10.0.0.9/snap.jpg</a:Uri>";
    assert_eq!(onvif::xml_text(empty_first, "Uri").as_deref(), Some("http://10.0.0.9/snap.jpg"));
    // 前缀不影响"名字必须整段相等"：`<NameAlias>` 不能被 `Name` 命中
    let near = "<tt:NameAlias>x</tt:NameAlias><tt:Name>Profile_1</tt:Name>";
    assert_eq!(onvif::xml_text(near, "Name").as_deref(), Some("Profile_1"));
}

#[test]
fn xml_text_collapses_nested_markup_and_skips_empty() {
    // SOAP 1.2 的 Reason 里还套一层 Text：取到的值不能带尖括号
    let fault = "<s:Fault><s:Reason xml:lang=\"en\"><s:Text>NotMatch</s:Text></s:Reason></s:Fault>";
    assert_eq!(onvif::xml_text(fault, "Reason").as_deref(), Some("NotMatch"));
    // 空值与"没有这个标签"对现场是同一件事
    assert_eq!(onvif::xml_text("<tds:Model>   </tds:Model>", "Model"), None);
    assert_eq!(onvif::xml_text("<tds:Model/>", "Model"), None);
}

#[test]
fn xml_texts_collects_every_sibling_occurrence() {
    let xml = "<tdt:GetProfilesResponse><tdt:Profile><tdt:Token>Profile_1</tdt:Token></tdt:Profile>\
               <tdt:Profile><tdt:Token>Profile_2</tdt:Token></tdt:Profile></tdt:GetProfilesResponse>";
    assert_eq!(onvif::xml_texts(xml, "Token"), vec!["Profile_1".to_string(), "Profile_2".to_string()]);
    // XAddrs 常是空格分隔的多个 URL，原样保留（切分由 xaddr_from_probe 负责）
    let multi = "<d:XAddrs xmlns:a=\"http://x\">http://10.0.0.5/onvif/device_service rtsp://10.0.0.5/onvif</d:XAddrs>";
    assert_eq!(
        onvif::xml_text(multi, "XAddrs").as_deref(),
        Some("http://10.0.0.5/onvif/device_service rtsp://10.0.0.5/onvif")
    );
}

#[test]
fn xml_sections_splits_prefixed_siblings_not_wrappers() {
    let xml = "<tdt:GetProfilesResponse><tdt:Profile><tdt:Token>A</tdt:Token></tdt:Profile>\
               <tdt:Profile><tdt:Token>B</tdt:Token></tdt:Profile></tdt:GetProfilesResponse>";
    let sections = onvif::xml_sections(xml, "Profile");
    assert_eq!(sections.len(), 2, "{sections:?}");
    assert!(sections[0].contains(">A<"), "{:?}", sections[0]);
    assert!(!sections[0].contains(">B<"), "第一段漏进了第二档：{:?}", sections[0]);
    // `<GetProfilesResponse>` 的局部名不是 Profile，不会被当成第三段
    // 自闭合档不成段（否则会把后面所有内容都吞进这一段）
    assert_eq!(onvif::xml_sections("<a:Profile/><a:Profile><a:Token>B</a:Token></a:Profile>", "Profile").len(), 1);
}

// ============================================================ 回包语义

#[test]
fn parse_profiles_handles_real_prefixed_response() {
    // 海康 / 大华形状：Profile 段内还套了 VideoSourceConfiguration 与 VideoEncoderConfiguration，
    // 它们各自也有 Name 与 Token。取**段内第一个**才对应这一档自己。
    let xml = "<tdt:GetProfilesResponse xmlns:tdt=\"http://www.onvif.org/ver10/media/wsdl\" xmlns:tt=\"http://www.onvif.org/ver10/schema\">\
      <tdt:Profiles fixed=\"true\" token=\"Profile_1\">\
        <tt:Name>Profile_1</tt:Name><tt:Token>Profile_1</tt:Token>\
        <tt:VideoSourceConfiguration token=\"VideoSourceToken\">\
          <tt:Name>VideoSourceConfig</tt:Name><tt:Token>VideoSourceToken</tt:Token>\
        </tt:VideoSourceConfiguration>\
      </tdt:Profiles>\
      <tdt:Profiles fixed=\"true\" token=\"Profile_2\">\
        <tt:Name>Profile_2</tt:Name><tt:Token>Profile_2</tt:Token>\
        <tt:VideoEncoderConfiguration token=\"Encoding\">\
          <tt:Name>VideoEncoderConfig</tt:Name><tt:Token>Encoding</tt:Token>\
        </tt:VideoEncoderConfiguration>\
      </tdt:Profiles>\
    </tdt:GetProfilesResponse>";
    let profiles = onvif::parse_profiles(xml);
    assert_eq!(profiles.len(), 2, "{profiles:?}");
    assert_eq!(profiles[0].token, "Profile_1");
    assert_eq!(profiles[1].token, "Profile_2");
    assert_eq!(profiles[0].name, "Profile_1");
    // 绝不是嵌套配置的那两个 token
    assert!(!profiles.iter().any(|p| p.token == "VideoSourceToken" || p.token == "Encoding"), "{profiles:?}");
}

#[test]
fn parse_profiles_caps_at_four_and_falls_back_to_token_as_name() {
    let mut xml = String::from("<tdt:GetProfilesResponse>");
    for i in 1..=7 {
        xml.push_str(&format!("<tdt:Profile><tdt:Token>P{i}</tdt:Token></tdt:Profile>"));
    }
    xml.push_str("</tdt:GetProfilesResponse>");
    let profiles = onvif::parse_profiles(&xml);
    assert_eq!(profiles.len(), 4, "档位上限没生效：{profiles:?}");
    // 没有 Name 的机型（少数 OpenIPC）用 token 当显示名，界面上不会出现空行
    assert_eq!(profiles[0].name, "P1");
}

#[test]
fn main_is_first_profile_and_preview_is_last() {
    let p = |n: &str| onvif::OnvifProfile { token: n.into(), name: n.into() };
    assert_eq!(onvif::pick_streams(&[]), None);
    assert_eq!(onvif::pick_streams(&[p("A")]), Some((0, 0)));
    assert_eq!(onvif::pick_streams(&[p("A"), p("B"), p("C")]), Some((0, 2)));
}

#[test]
fn service_xaddrs_reads_getservices_pairs() {
    let xml = "<tds:GetServicesResponse><tds:Service><tds:Type>tns:DeviceService</tds:Type>\
        <tds:Capability/><tds:XAddr>http://10.0.0.7/onvif/device_service</tds:XAddr></tds:Service>\
        <tds:Service><tds:Category>Media</tds:Category>\
        <tds:XAddr>http://10.0.0.7/onvif/media_service</tds:XAddr></tds:Service>\
        <tds:Service><tds:Category>Events</tds:Category>\
        <tds:XAddr>http://10.0.0.7/onvif/event_service</tds:XAddr></tds:Service>\
      </tds:GetServicesResponse>";
    let list = onvif::service_xaddrs(xml);
    assert!(list.contains(&("media".to_string(), "http://10.0.0.7/onvif/media_service".to_string())), "{list:?}");
    assert!(list.contains(&("events".to_string(), "http://10.0.0.7/onvif/event_service".to_string())), "{list:?}");
}

#[test]
fn service_xaddrs_falls_back_to_capabilities_sections() {
    // 老固件：类别是**元素名**而不是 Category 值，且 PTZ 是全大写
    let xml = "<tds:CapabilitiesResponse><tds:Capabilities>\
        <tds:Device><tds:XAddr>http://10.0.0.7/onvif/device_service</tds:XAddr></tds:Device>\
        <tds:Media><tds:XAddr>http://10.0.0.7/onvif/media_service</tds:XAddr></tds:Media>\
        <tds:Events><tds:XAddr>http://10.0.0.7/onvif/event_service</tds:XAddr></tds:Events>\
        <tds:PTZ><tds:XAddr>http://10.0.0.7/onvif/ptz_service</tds:XAddr></tds:PTZ>\
      </tds:Capabilities></tds:CapabilitiesResponse>";
    let list = onvif::service_xaddrs(xml);
    assert_eq!(
        list.iter().find(|(c, _)| c == "media").map(|(_, a)| a.as_str()),
        Some("http://10.0.0.7/onvif/media_service")
    );
    assert_eq!(
        list.iter().find(|(c, _)| c == "ptz").map(|(_, a)| a.as_str()),
        Some("http://10.0.0.7/onvif/ptz_service")
    );
}

#[test]
fn fault_reason_is_read_in_both_soap_shapes() {
    let v12 = "<s:Envelope><s:Body><s:Fault><s:Reason><s:Text xml:lang=\"en\">ter:Action NotMatch</s:Text></s:Reason></s:Fault></s:Body></s:Envelope>";
    assert_eq!(onvif::soap_fault(v12).as_deref(), Some("ter:Action NotMatch"));
    let v11 = "<SOAP-ENV:Envelope><SOAP-ENV:Body><SOAP-ENV:Fault><faultcode>SOAP-ENV:Client</faultcode><faultstring>action not supported</faultstring></SOAP-ENV:Fault></Body></SOAP-ENV:Envelope>";
    assert_eq!(onvif::soap_fault(v11).as_deref(), Some("action not supported"));
    assert_eq!(onvif::soap_fault("<s:Envelope><s:Body><tds:Reply/></s:Body></s:Envelope>"), None);
}

/// 判死与继续试的分界：认证类措辞才判死，`ActionNotSupported` 也是 Sender Fault，
/// 误判成"口令错"会把现场引去改密码，而真正的问题是这台机不支持该动作。
#[test]
fn only_authentication_wording_kills_the_attempt() {
    for reason in [
        "ter:Action NotMatch",
        "Authentication failure",
        "Not Authorized",
        "Invalid security header",
        "wrong password",
        // TP-Link（gsoap）实测原话：漏了它不判死，会换版本×换路径继续撞，顶爆登录失败计数。
        "Authority failure",
        "Auth failed",
        "Invalid login",
    ] {
        assert!(onvif::is_auth_fault(reason), "{reason} 应判死");
    }
    for reason in [
        "ActionNotSupported",
        "s:Sender: Unknown element",
        "The request message has a not supported action",
        "ter:ProfileNotFound",
    ] {
        assert!(!onvif::is_auth_fault(reason), "{reason} 不该被判成口令错");
    }
}

#[test]
fn a_plain_html_error_page_is_not_a_soap_answer() {
    assert!(onvif::is_soap_response("<s:Envelope xmlns:s=\"...\"><s:Body/></s:Envelope>"));
    assert!(!onvif::is_soap_response("<html><head><title>404</title></head></html>"));
    assert!(!onvif::is_soap_response(""));
}

// ============================================================ URL 与端点边界

#[test]
fn split_url_defaults_ports_per_scheme_and_keeps_query() {
    let a = onvif::split_url("http://192.168.10.64/onvif/device_service").unwrap();
    assert_eq!((a.scheme.as_str(), a.host.as_str(), a.port, a.path.as_str()), ("http", "192.168.10.64", 80, "/onvif/device_service"));
    let b = onvif::split_url("http://10.0.0.5:8080/tmp/snap.jpg?channel=2").unwrap();
    assert_eq!((b.port, b.path.as_str()), (8080, "/tmp/snap.jpg?channel=2"));
    let c = onvif::split_url("rtsp://10.0.0.5/cam/realmonitor?channel=1&subtype=1").unwrap();
    assert_eq!((c.scheme.as_str(), c.port, c.path.as_str()), ("rtsp", 554, "/cam/realmonitor?channel=1&subtype=1"));
    // 只有主机名：路径补 '/'，别让后面拼出 `GET  HTTP/1.1`
    let d = onvif::split_url("http://10.0.0.5").unwrap();
    assert_eq!((d.port, d.path.as_str()), (80, "/"));
}

#[test]
fn split_url_rejects_https_and_non_urls() {
    // HTTPS 与抓拍同一口径：明确拒绝，不退化成明文去试
    assert_eq!(
        onvif::split_url("https://10.0.0.5/onvif/device_service").unwrap_err(),
        camera::HTTPS_UNSUPPORTED
    );
    assert!(onvif::split_url("10.0.0.5/onvif").is_err());
    assert!(onvif::split_url("ftp://10.0.0.5/x").is_err());
    assert!(onvif::split_url("http://").is_err());
}

/// 设备在 URL 里塞口令（部分大华、TP-LINK 会这么回）：标记出来，但**口令一律不用**。
#[test]
fn userinfo_in_device_urls_is_flagged_not_used() {
    let u = onvif::split_url("http://admin:secret@10.0.0.5/tmp/snap.jpg").unwrap();
    assert!(u.had_userinfo);
    assert_eq!((u.host.as_str(), u.path.as_str()), ("10.0.0.5", "/tmp/snap.jpg"));
    // 台账 host 是 10.0.0.5 时 adopt 之后 host 不变，但请求里绝不会带 admin:secret：
    // 抓拍与预览的 Authorization 只从 `target_from_config` 的 user/password 来
    assert!(!u.path.contains("admin"));
}

/// 发现阶段的硬边界：XAddr 的 host 必须等于**那条报文的源 IP**。
/// 否则一台被改过配置的摄像机就能借这个应用把请求引到内网任意地址。
#[test]
fn xaddr_must_point_back_at_the_packet_source() {
    let source = "192.168.10.64";
    let ok = onvif::xaddr_from_probe("http://192.168.10.64/onvif/device_service", source);
    assert_eq!(ok, Some((80, "/onvif/device_service".to_string())));
    // 换了个内网地址：丢弃
    assert_eq!(onvif::xaddr_from_probe("http://169.254.1.1/onvif/device_service", source), None);
    // 大小写与多余空白不影响判定
    assert!(onvif::xaddr_from_probe("  HTTP://192.168.10.64:2020/onvif  ", source).is_some());
    // 只留 http：https 那条跳过，看有没有明文候选
    assert_eq!(
        onvif::xaddr_from_probe("https://192.168.10.64/onvif http://192.168.10.64/onvif/plain", source),
        Some((80, "/onvif/plain".to_string()))
    );
    // 全是不认的形状 → None，由调用方丢掉整条 ProbeMatch
    assert_eq!(onvif::xaddr_from_probe("onvif://192.168.10.64", source), None);
}

#[test]
fn scopes_are_cut_at_the_next_scope_not_at_spaces() {
    let scopes = "onvif://www.onvif.org/Profile/Streaming onvif://www.onvif.org/name/Back%20Office \
                  onvif://www.onvif.org/hardware/DS-2CD3T46 onvif://www.onvif.org/type/networkVideoTransmitter";
    assert_eq!(onvif::scope_tag(scopes, "name").as_deref(), Some("Back Office"));
    assert_eq!(onvif::scope_tag(scopes, "hardware").as_deref(), Some("DS-2CD3T46"));
    assert_eq!(onvif::scope_tag(scopes, "type").as_deref(), Some("networkVideoTransmitter"));
    assert_eq!(onvif::scope_tag(scopes, "Location"), None);
    // 最后一个 scope 没有后继，取到串尾
    assert_eq!(
        onvif::scope_tag("onvif://www.onvif.org/name/Last", "name").as_deref(),
        Some("Last")
    );
}

#[test]
fn percent_decode_leaves_what_it_cannot_read() {
    assert_eq!(onvif::percent_decode("A%20B"), "A B");
    assert_eq!(onvif::percent_decode("100%"), "100%");
    assert_eq!(onvif::percent_decode("%zz bad"), "%zz bad");
    assert_eq!(onvif::percent_decode("plain"), "plain");
}

#[test]
fn vendor_hint_only_names_what_it_recognises() {
    assert_eq!(onvif::vendor_hint("onvif://www.onvif.org/hardware/DS-2CD3T46"), "");
    assert_eq!(onvif::vendor_hint("onvif://www.onvif.org/name/Hikvision CAM1"), "海康威视");
    assert_eq!(onvif::vendor_hint("onvif://www.onvif.org/hardware/dahua"), "大华");
    assert_eq!(onvif::vendor_hint("onvif://www.onvif.org/name/TP-LINK IPC"), "TP-LINK");
    // TP-LINK 的 Scopes 常只报系列名：name=TP-IPC / TL-IPC652P，不带 tp-link 字样
    assert_eq!(onvif::vendor_hint("onvif://www.onvif.org/name/TP-IPC"), "TP-LINK");
    assert_eq!(onvif::vendor_hint("onvif://www.onvif.org/name/TL-IPC652P-A4"), "TP-LINK");
    assert_eq!(onvif::vendor_hint(""), "");
}

// ============================================================ 回填的键

#[test]
fn path_candidates_put_the_ledger_value_first() {
    let d = onvif::device_path_candidates(Some("/onvif/custom"));
    assert_eq!(d[0], "/onvif/custom");
    assert!(d.contains(&"/onvif/device_service".to_string()));
    assert_eq!(d.len(), new_unique(&d), "候选里有重复：{d:?}");
    // 现场少写一个前导斜杠也能用
    assert_eq!(onvif::device_path_candidates(Some("onvif/device_service"))[0], "/onvif/device_service");
    // 没有自报 Media 地址时，仍要给出海康/大华/宇视实际用过的两种写法
    let m = onvif::media_path_candidates(None);
    assert!(m.contains(&"/onvif/media_service".to_string()) && m.contains(&"/onvif/Media".to_string()), "{m:?}");
    // 设备自报那条排第一
    assert_eq!(onvif::media_path_candidates(Some("http://10.0.0.5:2020/onvif/media_service"))[0], "/onvif/media_service");
}

fn new_unique(list: &[String]) -> usize {
    let mut seen: Vec<&str> = Vec::new();
    for item in list {
        let s: &str = item;
        if !seen.contains(&s) {
            seen.push(s);
        }
    }
    seen.len()
}

/// 探测产出的 `config` 必须**立刻**被两条既有通道吃下：
/// 抓拍走 `camera::target_from_config`，实时画面走 `camera_stream::rtsp_path_from_url`。
/// 这两把尺子就是过磅与工作台实际用的那两把——探测绿了而通道读不懂，等于没探。
#[test]
fn detected_config_feeds_the_existing_capture_and_preview_channels() {
    let snapshot = onvif::split_url("http://evil.example.com:8080/tmp/snapshot.jpg?size=2").unwrap();
    let preview = onvif::split_url("http://evil.example.com:8080/tmp/preview.jpg").unwrap();
    let stream = onvif::split_url("rtsp://evil.example.com:554/live/ch02").unwrap();
    let config = onvif::build_config(
        "192.168.10.64",
        &snapshot,
        Some(&preview),
        Some(&stream),
        AuthKind::Digest,
        Some("weigh"),
        Some("secret"),
        "/onvif/device_service",
    );

    // host 一律台账那台（边界①），端口与路径来自设备自报
    assert_eq!(config.get("host").map(String::as_str), Some("192.168.10.64"));
    assert_eq!(config.get("port").map(String::as_str), Some("8080"));
    assert_eq!(config.get("snapshotUrl").map(String::as_str), Some("/tmp/snapshot.jpg?size=2"));
    assert_eq!(config.get("rtspUrl").map(String::as_str), Some("/live/ch02"));
    assert_eq!(config.get("rtspPort").map(String::as_str), Some("554"));
    assert_eq!(config.get("auth").map(String::as_str), Some("digest"));
    assert_eq!(config.get("onvifPath").map(String::as_str), Some("/onvif/device_service"));
    // 设备自报的 host 一个字都不留在配置里
    let joined = config.values().cloned().collect::<Vec<_>>().join("|");
    assert!(!joined.contains("evil.example.com"), "自报 host 漏进配置：{joined}");

    // 抓拍通道：拼出的端点就是台账 host + 自报端口/路径 + digest
    let json = serde_json::to_string(&config).unwrap();
    let target = camera::target_from_config(7, "cam3", &json, None).expect("抓拍端点拼不出来");
    assert_eq!(target.host, "192.168.10.64");
    assert_eq!(target.port, 8080);
    assert_eq!(target.path, "/tmp/snapshot.jpg?size=2");
    assert_eq!(target.auth, AuthKind::Digest);

    // 预览通道：RTSP 路径过的是与拉流同一个校验
    let path = banghe_lib::camera_stream::rtsp_path_from_url(config.get("rtspUrl").unwrap(), "cam3").unwrap();
    assert_eq!(path, "/live/ch02");
}

#[test]
fn build_config_omits_what_the_device_did_not_give() {
    let snapshot = onvif::split_url("http://10.0.0.5/cgi-bin/snapshot.cgi").unwrap();
    let config = onvif::build_config("10.0.0.5", &snapshot, None, None, AuthKind::None, None, None, "/onvif");
    assert_eq!(config.get("previewUrl"), None);
    assert_eq!(config.get("rtspUrl"), None);
    assert_eq!(config.get("rtspPort"), None);
    assert_eq!(config.get("user"), None);
    assert_eq!(config.get("auth").map(String::as_str), Some("none"));
    // 匿名也要留 host/port/snapshotUrl/auth/onvifPath 五件套
    assert_eq!(config.len(), 5, "{config:?}");
}

/// 海康与部分大华固件回的是**复数**段名 `<tdt:Profiles token=…>`，只认单数会在这些
/// 机型上读不到码流，而现场看到的是一句"ONVIF 没给出码流配置"——明明机器是好的。
#[test]
fn plural_section_names_are_read_too() {
    let plural = "<tdt:GetProfilesResponse xmlns:tdt=\"http://www.onvif.org/ver10/media/wsdl\">\
        <tdt:Profiles token=\"Profile_1\" fixed=\"true\"><tt:Name>main</tt:Name></tdt:Profiles>\
        <tdt:Profiles token=\"Profile_2\" fixed=\"true\"><tt:Name>sub</tt:Name></tdt:Profiles>\
      </tdt:GetProfilesResponse>";
    let profiles = onvif::parse_profiles(plural);
    assert_eq!(
        profiles.iter().map(|p| p.token.as_str()).collect::<Vec<_>>(),
        vec!["Profile_1", "Profile_2"]
    );
    // 复数段里同样取段内第一个 Name（不是嵌套配置那层的）
    assert_eq!(profiles[0].name, "main");

    let services = "<tds:GetServicesResponse><tds:Services><tds:Category>Media</tds:Category>\
        <tds:XAddr>http://10.0.0.7/onvif/media_service</tds:XAddr></tds:Services></tds:GetServicesResponse>";
    assert_eq!(
        onvif::service_xaddrs(services)
            .iter()
            .find(|(c, _)| c == "media")
            .map(|(_, a)| a.as_str()),
        Some("http://10.0.0.7/onvif/media_service")
    );
}

#[test]
fn auth_names_are_the_ones_the_ledger_reads() {
    assert_eq!(onvif::auth_name(AuthKind::Digest), "digest");
    assert_eq!(onvif::auth_name(AuthKind::Basic), "basic");
    assert_eq!(onvif::auth_name(AuthKind::None), "none");
}

/// detect 的候选端口：显式那一口排最前，非回环再补常见 ONVIF 口；回环绝不补扫别的端口。
/// 钉的是「XAddr 报 80、ONVIF 在 8080」那类机不再被误杀，同时不拿现场装机去戳操作员本机。
#[test]
fn port_candidates_put_the_given_port_first_and_never_scan_loopback() {
    // 内网摄像机 + 发现给的 80：补齐 8000/8080，且 80 不重复、排在最前
    assert_eq!(onvif::onvif_port_candidates("192.168.1.60", Some(80)), vec![80, 8000, 8080]);
    // 发现给的是别的口（2020）：那一口先试，再补常见口
    assert_eq!(onvif::onvif_port_candidates("10.0.0.7", Some(2020)), vec![2020, 80, 8000, 8080]);
    // 没给端口：常见 ONVIF 口全试
    assert_eq!(onvif::onvif_port_candidates("192.168.1.60", None), vec![80, 8000, 8080]);
    // 回环：绝不补扫别的端口（不戳操作员机器上的服务），只试给的那一口
    assert_eq!(onvif::onvif_port_candidates("127.0.0.1", Some(8080)), vec![8080]);
    // 回环且没给端口：退回历史默认那一档
    assert_eq!(onvif::onvif_port_candidates("127.0.0.1", None), vec![80, 8000]);
    // IPv6 回环同样不补扫
    assert_eq!(onvif::onvif_port_candidates("::1", Some(80)), vec![80]);
}

// ============================================================ 命令接线

/// 两条新命令必须在 invoke_handler 里注册，且被前端调过——
/// `command_wiring_contract` 会全仓扫一遍，这里只补一句**驱动名**的对应关系：
/// 前端 `DEVICE_SPEC.camera.drivers` 里的 `onvif` 与后端探测入口必须同名，
/// 否则选了驱动却走不到探测，现场只会看到"填完 IP 什么也不会发生"。
#[test]
fn the_onvif_driver_id_is_shared_by_both_sides() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
    let page = std::fs::read_to_string(root.join("src/pages/DevicesPage.tsx")).expect("读不到设备中心页面");
    let native = std::fs::read_to_string(root.join("src/lib/native.ts")).expect("读不到原生通道封装");
    assert!(page.contains("\"onvif\""), "设备中心没有 onvif 驱动候选");
    assert!(page.contains("CAMERA_DETECT_DRIVERS"), "折叠表单没按驱动收敛");
    assert!(native.contains("camera_detect_onvif"), "前端没接 ONVIF 探测命令");
    assert!(native.contains("camera_onvif_discover"), "前端没接 ONVIF 扫描命令");
}

// ============================================================ PTZ（云台）纯函数

#[test]
fn continuous_move_body_carries_token_velocity_zoom_and_timeout() {
    // token 带 & 必须 XML 转义，否则整包 SOAP 解析不了（设备只会回一句含糊的 Envelope 错）
    let b = onvif::body_continuous_move("Main&2", 0.5, -1.4, Some(0.2), 2);
    assert!(b.contains("<tptz:ProfileToken>Main&amp;2</tptz:ProfileToken>"), "{b}");
    assert!(b.contains("xmlns:tptz=\"http://www.onvif.org/ver20/ptz/wsdl\""), "{b}");
    // 速度夹到 [-1,1]（-1.4→-1.000）且固定三位小数，不留 0.30000001192 那种浮点尾巴
    assert!(b.contains("<tt:x>0.500</tt:x><tt:y>-1.000</tt:y>"), "{b}");
    assert!(b.contains("<tt:Zoom xmlns:tt=\"http://www.onvif.org/ver10/schema\"><tt:x>0.200</tt:x></tt:Zoom>"), "{b}");
    assert!(b.contains("<tptz:Timeout>PT2S</tptz:Timeout>"), "必须带设备侧自动停时限，前端漏发 Stop 才不会让相机永动：{b}");
}

#[test]
fn continuous_move_omits_zoom_element_when_none() {
    // 纯平移不发 Zoom：部分机型对 zoom=0 敏感，宁缺毋滥
    let b = onvif::body_continuous_move("P", 0.0, 0.0, None, 2);
    assert!(!b.contains("Zoom"), "zoom=None 时整段 Zoom 元素都不该出现：{b}");
    assert!(b.contains("<tt:x>0.000</tt:x><tt:y>0.000</tt:y>"), "{b}");
}

#[test]
fn stop_body_halts_both_pantilt_and_zoom() {
    let b = onvif::body_stop("Main");
    assert!(b.contains("<tptz:Stop xmlns:tptz=\"http://www.onvif.org/ver20/ptz/wsdl\">"), "{b}");
    assert!(b.contains("<tptz:ProfileToken>Main</tptz:ProfileToken>"), "{b}");
    assert!(b.contains("<tptz:PanTilt>true</tptz:PanTilt>"), "{b}");
    assert!(b.contains("<tptz:Zoom>true</tptz:Zoom>"), "停止要同时停平移俯仰与变焦：{b}");
}

#[test]
fn pick_ptz_token_returns_the_profile_that_has_a_ptzconfig() {
    // 现网形状（tdt:/tt: 前缀、Profiles 复数、段内套 Name/Token）：只有 Profile_1 带 PTZConfiguration
    let xml = "<tdt:GetProfilesResponse xmlns:tdt=\"http://www.onvif.org/ver10/media/wsdl\" xmlns:tt=\"http://www.onvif.org/ver10/schema\">\
      <tdt:Profiles token=\"Profile_1\"><tt:Name>Main</tt:Name><tt:Token>Profile_1</tt:Token>\
        <tt:PTZConfiguration token=\"PTZ_1\"><tt:Name>PTZ</tt:Name><tt:NodeToken>PTZNode</tt:NodeToken></tt:PTZConfiguration>\
      </tdt:Profiles>\
      <tdt:Profiles token=\"Profile_2\"><tt:Name>Sub</tt:Name><tt:Token>Profile_2</tt:Token></tdt:Profiles>\
    </tdt:GetProfilesResponse>";
    assert_eq!(onvif::pick_ptz_token(xml).as_deref(), Some("Profile_1"));
}

#[test]
fn pick_ptz_token_none_when_no_profile_has_ptzconfig() {
    let xml = "<tdt:GetProfilesResponse><tdt:Profiles token=\"P1\"><tt:Token>P1</tt:Token></tdt:Profiles></tdt:GetProfilesResponse>";
    assert_eq!(onvif::pick_ptz_token(xml), None, "一档都没 PTZConfiguration = 这台机不接云台");
}
