/**
 * 摄像机「一键添加」的现场话术与判定（纯函数，无 React、无 IPC）。
 *
 * 为什么单开一个文件：装机的人**不知道什么是 ONVIF、什么是 RTSP，也不知道端口和路径去哪儿看**。
 * 后端 `camera_detect_auto` 已经把"该试哪条协议、参数怎么来"这件事揽下了（04 §4.2.2），
 * 剩下的-half 是**失败时要说清下一步做什么**——这句原先散在页面里，改一个字就要翻 2600 行的
 * `DevicesPage.tsx`，而且没人能离线验证它有没有把"没开 ONVIF"说成"设备坏了"。
 * 于是判定与文案放这里，由 `scripts/camera-setup/check.ts` 钉住。
 *
 * 一条纪律：**只用人话，不用黑话**。`401` / `WWW-Authenticate` / `SOAP` 这些词不出现在
 * 给现场看的句子里（它们只出现在"依据"那一行，帮远程支持对上是哪条错误）。
 */

/** 失败的大类。分类依据是后端短句里的关键词，不是错误码——现场看不到错误码。 */
export type CameraFailKind =
  /** 网络根本不通：没上电 / 不同网段 / 线没插 */
  | "offline"
  /** 账号口令不对（或被锁定） */
  | "password"
  /** 机器在，但标准接口没开（要进摄像机自己的网页后台开一下） */
  | "onvif-off"
  /** 回图太大，超过单次拉取上限（要调摄像机自己的码流） */
  | "too-big"
  /** 认不出类别：给通用下一步，不猜 */
  | "unknown";

/**
 * 把后端那句失败原因归到一类。
 *
 * **先判"没开标准接口"，再判口令**：那条原话里也带 HTTP 码（`回 403 却没带 WWW-Authenticate`），
 * 反过来先判口令就会把"开关没开"说成"密码错了"——现场照着改半天密码，其实只要进网页后台
 * 勾一个选项。两类的话术动作完全不同，错一档就是半小时白耗在磅房。
 */
export function classifyCameraFailure(msg: string): CameraFailKind {
  const s = msg.toLowerCase();
  if (/(没带 www-authenticate|onvif 可能未开启|未开启|没有这个 onvif|服务路径|启用 onvif|集成协议|平台接入|只开了 device)/.test(s)) return "onvif-off";
  if (/(拒绝登录|口令|密码|锁定|401|403|unauthorized|auth)/.test(s)) return "password";
  if (/(超过单次拉取上限|超过 .*kb|回大了|码流分辨率)/.test(s)) return "too-big";
  if (/(未响应|连不上|超时|没回任何字节|连接被拒绝|拒绝连接|检查 ip|网线|电源|掉线|connection refused|timed out)/.test(s)) return "offline";
  return "unknown";
}

/** 每个大类给「先做这个」的动作清单。都是现场能自己做完的动作，不含"重启路由器"这类碰运气的。 */
const NEXT_STEPS: Record<CameraFailKind, string[]> = {
  offline: [
    "看摄像机的网线口灯闪不闪：不闪就是没通电或线没插好（PoE 机型看交换机那个口的灯）。",
    "确认这台电脑和摄像机在同一个网段：两边 IP 的前三段要一样（比如都是 192.168.10.x）。",
    "在这台电脑上按 Win+R 输入 cmd，再输 ping 摄像机IP 看有没有回：不通就是网络问题，不是软件问题。",
    "换一根网线或换交换机上一个口再试一次。",
  ],
  password: [
    "用户名一般是 admin；密码是**当初安装激活时自己设的那一个**，不是厂家统一密码。",
    "先确认这台电脑能打开摄像机的网页（浏览器地址栏直接输摄像机 IP）：网页能进，说明密码就在这台电脑的浏览器记住的那份里。",
    "连错大约 7 次会被锁 30 分钟。若怀疑已经锁住，等半小时再试，别一直点。",
    "实在想不起来：用厂商工具重置密码（海康 SADP / 大华 ConfigTool），重置完再回来填一次。",
  ],
  "onvif-off": [
    "用浏览器打开摄像机网页（地址栏输摄像机 IP），登录后找 ONVIF 开关（下面按品牌给了具体位置）。",
    "开启时把管理员账号一起勾上；有些机型要**单独新建一个 ONVIF 用户**，勾了才生效。",
    "开完保存、回来点一次「加好这台」即可，不用重启摄像机。",
    "如果这台是海康且不想开 ONVIF：软件已经自动改用海康自己的方式试过一遍，两条都不通才回这个提示。",
  ],
  "too-big": [
    "在摄像机网页里把主码流的分辨率或图像质量调低一档（比如 400 万降到 300 万、质量 80 降到 60）。",
    "或者在「高级参数」里把抓图路径改指子码流（子码流图小，但过磅拍车牌可能不够清楚）。",
    "改完点一次「联机测试」，绿色即成。",
  ],
  unknown: [
    "先确认这台电脑能打开摄像机的网页（浏览器地址栏输摄像机 IP）。能打开说明网络和账号都没问题。",
    "在「高级参数」里手填 IP 与端口再试一次；仍不行就改用本机 USB 摄像头（选驱动「本机 USB / 内置摄像头」）。",
    "把下面那句原始原因发给远程支持，能直接对上软件卡在哪一步。",
  ],
};

/** 失败后给现场看的动作清单（最多 4 条，超过就是没在挑重点）。 */
export function cameraNextSteps(msg: string): string[] {
  return NEXT_STEPS[classifyCameraFailure(msg)];
}

/** 标题那句人话：界面上 CallOut 的 title，不带错误码。 */
export const FAIL_TITLE: Record<CameraFailKind, string> = {
  offline: "没找到这台摄像机",
  password: "账号或密码不对",
  "onvif-off": "这台机的标准接口没打开",
  "too-big": "这台机回的图太大",
  unknown: "这台机没接通",
};

export function cameraFailTitle(msg: string): string {
  return FAIL_TITLE[classifyCameraFailure(msg)];
}

/**
 * 按品牌的 ONVIF 开启位置（菜单名以现网固件为准，措辞留了"或"，因为同品牌不同年份叫法不同）。
 * 键是扫描阶段从 ProbeMatch 认出的厂商名（`onvif::vendor_hint` 的取值）+ `其他`。
 */
export const ONVIF_SETUP_STEPS: { brand: string; steps: string[] }[] = [
  {
    brand: "海康威视",
    steps: [
      "浏览器打开 http://摄像机IP，用激活时的账号登录。",
      "配置 → 网络 → 高级配置 → HTTP（或「平台接入」）→ 勾选启用 ONVIF，并把管理员用户勾进 ONVIF 用户列表 → 保存。",
      "忘了密码：装海康的「SADP 网络摄像机工具箱」查 IP 并重置密码。",
    ],
  },
  {
    brand: "大华",
    steps: [
      "浏览器打开 http://摄像机IP，登录后进「设置」。",
      "网络 → 网络高级设置 → 集成协议（ONVIF）→ 勾选启用，ONVIF 用户勾选 admin → 保存。",
      "忘了密码：用大华「ConfigTool 快速配置工具」查 IP 并重置。",
    ],
  },
  {
    brand: "乐橙 / TP-LINK / 宇视 等",
    steps: [
      "浏览器打开摄像机网页后台，找「ONVIF」「平台接入」「集成协议」这一类开关（名字各品牌不同，都在网络/系统设置里）。",
      "启用后若要求单独建 ONVIF 用户，就建一个并把刚才软件里填的用户名口令对上。",
      "同网段还扫不到：确认没开「只允许指定 IP 访问」这类白名单。",
    ],
  },
  {
    brand: "其他 / 不确定品牌",
    steps: [
      "浏览器打开 http://摄像机IP，在网页后台里搜「ONVIF」，有开关就启用它。",
      "网页后台根本没有 ONVIF 字样的，多半是家用封闭机型：这类机不支持标准接口，改用厂商自己的云 API 或换支持 ONVIF 的工程机。",
      "急着用：先插一个本机 USB 摄像头顶上（选驱动「本机 USB / 内置摄像头」，扫描即回填）。",
    ],
  },
];

/** 口令那一栏下面的一句提示：现场最常卡在这里，所以放在输入框旁边而不是错误之后。 */
export const PASSWORD_HINT =
  "这里填摄像机自己的登录密码（安装时自己设的那个，通常用户名是 admin）。不需要知道什么是 ONVIF、也不用填端口和路径——点「加好这台」软件会自己问出来并实测一次出图。";

/**
 * Scopes 里常见的占位值：厂商固件没填真实名称/型号时，会把这些字面量原样上报
 * （TP-LINK：`name/TP-IPC`、`hardware/MODEL`；公模：`name/NVT`、`hardware/IPC-model`）。
 * 它们**不是设备名称也不是型号**，现场看到一列相同的 "MODEL" 根本认不出是哪台，
 * 所以只在设备名和型号两处都当空值处理，界面退回厂商 / IP，不拿占位词充数。
 */
const PLACEHOLDER_SCOPES = new Set([
  "model",
  "ipc-model",
  "ipc_model",
  "ipcmodel",
  "ipc model",
  "ipc",
  "tp-ipc",
  "tpipc",
  "tp_ipc",
  "nvt",
  "camera",
  "network camera",
  "ip camera",
  "unknown",
  "未命名",
  "未命名设备",
  "未知",
]);

/** 去掉首尾空白；占位词（不区分大小写）按「没有」返回空串。 */
export function meaningfulScopeValue(raw?: string): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  return PLACEHOLDER_SCOPES.has(s.toLowerCase()) ? "" : s;
}

/**
 * 扫描列表里那一行显示的**监控设备名称**：优先用摄像机自报的 `name`（设备名称），
 * 没有（或只有占位词）才退到 `hardware`（型号）。为什么要改这个顺序：
 * 旧逻辑写成 `hardware || name`，TP-LINK 这类 `hardware=MODEL`、`name=设备名` 的机器
 * 全被显示成一排 "MODEL"，现场分不出哪台是哪台——用户设的设备名称反而被型号盖住了。
 */
export function cameraDeviceName(d: { name?: string; hardware?: string }): string {
  const name = meaningfulScopeValue(d.name);
  if (name) return name;
  return meaningfulScopeValue(d.hardware);
}

/** 与 deviceName 配对的型号（只在它真实、且和名称不是同一个词时才有展示意义）。 */
export function cameraModelLabel(d: { name?: string; hardware?: string }): string {
  const model = meaningfulScopeValue(d.hardware);
  if (!model) return "";
  const name = meaningfulScopeValue(d.name);
  return model.toLowerCase() === name.toLowerCase() ? "" : model;
}

/** 扫描列表里那一行的名字建议：先设备名称，再型号，再厂商，都没有就用地址，界面不会出现空行。 */
export function suggestCameraName(d: { ip: string; port: number; name?: string; hardware?: string; vendor?: string }): string {
  const brand = d.vendor?.trim();
  const device = cameraDeviceName(d);
  const lower = device.toLowerCase();
  // 名称里已经带了品牌（海康机型常把 Hikvision 写进 name）就不再叠一遍
  const withBrand =
    device && brand && !(lower.includes(brand.toLowerCase()) || lower.includes(brand.replace(/威视|视$/u, "").toLowerCase()))
      ? `${brand} ${device}`
      : device;
  if (withBrand) return withBrand;
  if (brand) return brand;
  return `摄像机 ${d.ip}`;
}

/**
 * 端口/路径这些**不让现场填**的说明句（放在折叠区顶部，解释为什么默认看不到它们）。
 * 与 `networkCameraFields` 的折叠逻辑是一对：那边收起来，这边说清为什么可以不管。
 */
export const NO_NEED_TO_KNOW = "端口、路径、认证方式、RTSP 地址都不用你填：软件会问摄像机自己拿，拿到后真抓一张验证，验过才存进台账。";
