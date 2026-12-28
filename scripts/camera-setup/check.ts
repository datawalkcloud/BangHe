/**
 * 摄像机「一键添加」话术与接线的自检（04 §4.2.2、05 §设备中心）。
 *
 * 为什么这么自检：`src/lib/camera-setup.ts` 是纯函数（分类 + 动作清单 + 品牌指引），
 * 但它服务的对象是**不懂协议的装机人员**——分类错一档，现场就会拿着"检查网线"去查一个
 * 密码填错的问题，半小时白耗在磅房。这类判断没法靠类型系统兜住，只能拿真实后端短句钉。
 * 前端没有测试运行器，沿用仓库惯例：vite 自带的 esbuild 打包 + node 跑脚本。
 *
 *   npx esbuild scripts/camera-setup/check.ts --bundle --platform=node --format=esm ^
 *     --outfile=.scratch/camera-setup-check.mjs && node .scratch/camera-setup-check.mjs
 *
 * 钉的四件事：
 *  1. **分类**：把 `camera.rs` / `onvif.rs` 里实际会回的那批短句逐条喂进去，判到对的那一类。
 *     短句是从后端源码里抄的（下面 `REAL_MESSAGES`），不是编的漂亮话——编的话只会自证。
 *  2. **不出现黑话**：除"标准接口没开"那一类（必须提 ONVIF 才教得了人），其余动作清单里
 *     不许出现 RTSP / Digest / SOAP / 端口号 / HTTP 状态码。
 *  3. **每类都有可做的动作**：非空、不超过 4 条、不含"重启一下试试"这类碰运气的。
 *  4. **接线没断**：向导调的三条命令都在 `invoke_handler` 里注册、都在 `native.ts` 里封过，
 *     且 `camera_detect_auto` 的回值带着驱动名（否则界面不知道该写哪个 driver）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  NO_NEED_TO_KNOW,
  ONVIF_SETUP_STEPS,
  PASSWORD_HINT,
  cameraDeviceName,
  cameraFailTitle,
  cameraModelLabel,
  cameraNextSteps,
  classifyCameraFailure,
  suggestCameraName,
} from "../../src/lib/camera-setup";

/**
 * 仓库根目录。
 *
 * 不能用 `import.meta.url` 往上两级：esbuild 打包后运行的是 `.scratch/xxx.mjs`，
 * 从那儿上两级落到的是 `G:\Github` 而不是仓库根。改成从 cwd 往上找 `package.json`——
 * 无论从仓库根还是从 `src-tauri` 下跑都对。
 */
function findRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    try {
      readFileSync(join(dir, "package.json"), "utf8");
      return dir;
    } catch {
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  throw new Error("找不到仓库根（package.json）");
}
const root = findRoot();
const read = (p: string) => readFileSync(join(root, p), "utf8");

let fails = 0;
function ok(name: string, cond: boolean, extra?: unknown) {
  if (cond) console.log(`PASS ${name}`);
  else {
    fails++;
    console.log(`FAIL ${name}`, extra === undefined ? "" : JSON.stringify(extra));
  }
}

/* ------------------------------------------------ 1. 分类：喂后端真会回的那些短句 */

/** 每条是 `[后端原话片段, 期望类别]`。原话取自 camera.rs / onvif.rs 的 format! 串。 */
const REAL_MESSAGES: [string, string][] = [
  // 口令类（onvif.rs：拒绝登录 / camera.rs：口令或该账号的预览权限不对）
  ["127.0.0.1:80 拒绝登录（HTTP 401）：核对「登录用户」与「登录密码」", "password"],
  ["设备拒绝登录：ter:Action NotMatch——核对「登录用户」与「登录密码」；账号被锁定时到摄像机网页端解锁", "password"],
  ["192.168.10.199:80 抓图被拒（HTTP 401）：口令或该账号的预览权限不对", "password"],
  // 没开标准接口
  [
    "192.168.10.199:80 回 403 却没带 WWW-Authenticate：这台机的 ONVIF 可能未开启，到摄像机网页端启用 ONVIF 并单独创建 ONVIF 用户",
    "onvif-off",
  ],
  ["192.168.10.199:8080 上没有这个 ONVIF 服务路径（HTTP 404）：/onvif/device_service", "onvif-off"],
  // 网络不通（注意：这些句子里带 "ONVIF" 字样，但不该被归成"没开接口"）
  ["连不上这台 ONVIF 摄像机：192.168.10.199 未响应，检查 IP、网线与电源", "offline"],
  ["连接摄像机失败：超时（系统错误码 10060）", "offline"],
  ["192.168.10.199:8000 没回任何字节：端口开着但这条路径上没服务，或设备已掉线", "offline"],
  // 图太大
  ["抓拍图 9216 KB 超过单次拉取上限 8192 KB：摄像机回大了，检查主码流分辨率与质量设置", "too-big"],
  // 认不出的
  ["参数已探到但写台账失败：编码 cam3 已存在", "unknown"],
];

for (const [msg, want] of REAL_MESSAGES) {
  ok(`分类 ${want} ← ${msg.slice(0, 26)}…`, classifyCameraFailure(msg) === want, classifyCameraFailure(msg));
}

/* ------------------------------------------------ 2. 每类都有能照着做的动作，且不说黑话 */

const JARGON = /RTSP|Digest|SOAP|WS-Security|HTTP\s*\d{3}|401|403|404|500|端口号|Envelope|Nonce/i;
for (const kind of ["offline", "password", "too-big", "unknown"] as const) {
  const sample = REAL_MESSAGES.find(([, k]) => k === kind)![0];
  const steps = cameraNextSteps(sample);
  ok(`${kind} 有动作清单（${steps.length} 条）`, steps.length >= 2 && steps.length <= 4, steps);
  // 这一条是本轮的真要求：现场不需要知道协议名词就能往下走
  const dirty = steps.filter((s) => JARGON.test(s));
  ok(`${kind} 的动作不含协议黑话`, dirty.length === 0, dirty);
}
{
  const steps = cameraNextSteps("这台机的 ONVIF 可能未开启");
  ok("onvif-off 必须点名 ONVIF（否则教不了人去哪儿开）", steps.some((s) => s.includes("ONVIF")), steps);
}
{
  const all = ONVIF_SETUP_STEPS.map((g) => g.steps.join("")).join("");
  ok("品牌指引覆盖海康 / 大华 / 其他", /海康/.test(all) && /ConfigTool/.test(all) && /其他/.test(ONVIF_SETUP_STEPS.map((g) => g.brand).join()));
  ok("每个品牌的指引都是 2–3 步", ONVIF_SETUP_STEPS.every((g) => g.steps.length >= 2 && g.steps.length <= 3), ONVIF_SETUP_STEPS.map((g) => [g.brand, g.steps.length]));
}

/* ------------------------------------------------ 3. 标题与提示语不吓人、不含错误码 */

ok("标题是人话", cameraFailTitle("127.0.0.1:80 拒绝登录（HTTP 401）") === "账号或密码不对", cameraFailTitle("x 拒绝登录 401"));
ok("标题里不带 HTTP 码", !/HTTP|\d{3}/.test(cameraFailTitle("抓拍回 HTTP 500")), cameraFailTitle("抓拍回 HTTP 500"));
ok("口令那一栏的提示说明了「不用懂协议」", PASSWORD_HINT.includes("不需要知道") && PASSWORD_HINT.includes("实测"), PASSWORD_HINT);
ok("折叠区说明了参数不用填", NO_NEED_TO_KNOW.includes("不用你填"), NO_NEED_TO_KNOW);

/* ------------------------------------------------ 4. 名称建议的退化顺序 */

ok("名称建议：厂商+型号优先", suggestCameraName({ ip: "10.0.0.5", port: 80, vendor: "海康威视", hardware: "DS-2CD3T46" }) === "海康威视 DS-2CD3T46");
// 本轮要求：扫描列表显示**设备名称**而不是型号——TP-LINK 这类 hardware=MODEL、name=设备名 的机器
// 以前全显示成一排 MODEL，现场分不出哪台是哪台。
ok(
  "名称建议：设备名称优先于型号（TP-LINK hardware=MODEL 不再盖住 name）",
  suggestCameraName({ ip: "10.0.0.5", port: 80, vendor: "", name: "大门", hardware: "MODEL" }) === "大门",
  suggestCameraName({ ip: "10.0.0.5", port: 80, vendor: "", name: "大门", hardware: "MODEL" }),
);
ok(
  "名称建议：设备名称 + 厂商",
  suggestCameraName({ ip: "10.0.0.5", port: 80, vendor: "TP-LINK", name: "地磅", hardware: "MODEL" }) === "TP-LINK 地磅",
  suggestCameraName({ ip: "10.0.0.5", port: 80, vendor: "TP-LINK", name: "地磅", hardware: "MODEL" }),
);
ok(
  "名称建议：占位词 MODEL / IPC-model / TP-IPC 不当设备名也不当型号",
  suggestCameraName({ ip: "10.0.0.7", port: 80, vendor: "TP-LINK", name: "TP-IPC", hardware: "MODEL" }) === "TP-LINK",
  suggestCameraName({ ip: "10.0.0.7", port: 80, vendor: "TP-LINK", name: "TP-IPC", hardware: "MODEL" }),
);
ok(
  "名称建议：全是占位词时退回地址",
  suggestCameraName({ ip: "10.0.0.8", port: 80, name: "IPC-model", hardware: "MODEL" }) === "摄像机 10.0.0.8",
  suggestCameraName({ ip: "10.0.0.8", port: 80, name: "IPC-model", hardware: "MODEL" }),
);
ok("名称建议：只有厂商也要能认", suggestCameraName({ ip: "10.0.0.5", port: 80, vendor: "大华" }) === "大华");
ok("名称建议：什么都认不出时退回地址", suggestCameraName({ ip: "10.0.0.5", port: 80 }) === "摄像机 10.0.0.5");
ok("设备名与型号可分别取出", cameraDeviceName({ name: "大门", hardware: "MODEL" }) === "大门" && cameraModelLabel({ name: "大门", hardware: "MODEL" }) === "");
ok("型号与设备名相同时不重复展示", cameraModelLabel({ name: "TL-IPC652P-A4", hardware: "TL-IPC652P-A4" }) === "");

/* ------------------------------------------------ 5. 接线：命令注册、前端封装、驱动名回值 */

const lib = read("src-tauri/src/lib.rs");
const native = read("src/lib/native.ts");
const wizard = read("src/components/business/CameraQuickAdd.tsx");
const cameraRs = read("src-tauri/src/camera.rs");

for (const cmd of ["camera_detect_auto", "camera_detect_onvif", "camera_onvif_discover", "camera_detect", "camera_list_local"]) {
  ok(`${cmd} 已注册进 invoke_handler`, new RegExp(`${cmd},`).test(lib));
  ok(`${cmd} 有前端封装`, native.includes(`"${cmd}"`));
}
ok("向导走的是自动挑协议那一条（不是让人先选驱动）", wizard.includes("detectAuto") && !wizard.includes("detectOnvif"));
ok("向导把探到的驱动名写进台账", /driver:\s*got\.driver/.test(wizard));
// 顺序只能在 `detect_any` 这一段里判：`detect_hikvision` 的**定义**在文件里更靠前，
// 拿全文 indexOf 比会先比到定义处，得出反的结论。
const detectAny = (() => {
  const at = cameraRs.indexOf("pub fn detect_any(");
  if (at < 0) return "";
  const end = cameraRs.indexOf("\n/// 一键探测的 IPC 入口", at);
  return cameraRs.slice(at, end < 0 ? at + 3000 : end);
})();
ok("一键探测先 ONVIF 后海康（顺序写死在这一处）", detectAny.includes("onvif::detect(") && detectAny.indexOf("onvif::detect(") < detectAny.indexOf("detect_hikvision("), detectAny.slice(0, 200));
ok("两条都不通时两句原因都留", /ONVIF：\{onvif_err\}；海康 ISAPI：\{hik_err\}/.test(cameraRs));
ok("向导成功后自动勾过磅抓拍（未满 3 台）", /captureOnWeigh: true/.test(wizard) && /captureQuotaUsed < CAPTURE_QUOTA/.test(wizard));
ok("设备卡有「照这台再加一台」且不带 host", /cloneCamera/.test(read("src/pages/DevicesPage.tsx")) && /if \(k === "host" \|\| k === "captureOnWeigh"\) continue;/.test(read("src/pages/DevicesPage.tsx")));

// 换内网驱动必须把上一档的端点清掉。浏览器里实测复现过：海康 → ONVIF 之后，
// 表单里还挂着 `/ISAPI/Streaming/channels/101/picture`，照它保存就是一条 404。
const page = read("src/pages/DevicesPage.tsx");
const patchDriverBody = (() => {
  const at = page.indexOf("function patchDriver(");
  const end = page.indexOf("\n  function patchCfg", at);
  return at < 0 ? "" : page.slice(at, end < 0 ? at + 2600 : end);
})();
ok(
  "换驱动时清掉上一档的端点键",
  /for \(const k of \["snapshotUrl", "previewUrl", "rtspUrl", "rtspPort", "rtspMainUrl", "rtspMainPort", "rtspSubUrl", "rtspSubPort", "rtspChannel", "auth", "onvifPath"\]\) delete cfg\[k\];/.test(patchDriverBody),
  patchDriverBody.slice(0, 160),
);
ok("ONVIF 一档不预填任何厂商路径", /onvif: \{\}/.test(page));

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 条失败`);
process.exit(fails === 0 ? 0 : 1);
