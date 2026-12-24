/**
 * 称重那一捕的闸门（02 §F1.4、05 §4 ②、issue #5 回皮人工核对）。
 *
 * 两条：
 *  - **捕皮重（回皮）之前磅单上必须有单价**（价闸）
 *  - **捕皮重（回皮）之前必须经磅员人工核对车牌**（回皮核对闸，issue #5 从提示升级为硬闸）
 *
 * 为什么价闸落在回皮而不是毛重：农产品按质论价，毛重那一刻货还没卸完、化验没出，价常常定不下来——
 * 收进来先过毛重，卸货化验之后价才谈得准。所以硬闸挪到回皮：空车再上磅之前，价必须已落在单上
 * （制单带出的挂牌价、或磅房现场 `order_set_price` 定的价），否则回皮这一捕被拦下。毛重那一捕不设
 * 这道闸：那是重车多重，质量未定，价本就不该卡住收粮。一次/二次称重顺序自由（02 §F1.2），先捕皮重
 * 的车，那一捕照样要有价。
 *
 * 判定只有一份：`WeighPanel`（手点 / 手录）与 `useIcWorkflow`（刷卡推进）两条路都调这里。
 * 服务端 `orders.rs::capture` 与 mock `api.capture` 另有同一句话的硬闸兜底（两处文案逐字一致），
 * 前端这道只是"让操作员当场知道该干什么"，不是唯一一道。
 */
import type { WeighOrder } from "@/mock/types";

/**
 * 读数本身的闸门（与 Rust `orders.rs::capture`、mock `api.capture`、Excel 导入同一口径）：
 *  - **手录皮重允许为 0**：线下/历史单有很多只给净重、没有毛重皮重，按「毛重列填净重、
 *    皮重手录 0」落库，净重 = 毛重 − 0；
 *  - **自动捕获（地磅 / 刷卡）的毛重、皮重都不可为 0**：秤上读 0 就是没上磅；
 *  - 手录毛重仍须大于 0（净重必须为正）。
 *
 * 拦下回人话，放行回 `null`。
 */
export function weightValueGateOf(
  type: "gross" | "tare",
  source: "scale" | "manual",
  value01kg: number,
): string | null {
  if (value01kg > 0) return null;
  if (value01kg === 0 && type === "tare" && source === "manual") return null;
  if (source === "scale") {
    return "自动捕获的重量必须大于 0：请确认车辆已上磅、读数稳定；只有净重的单可在皮重格手录 0";
  }
  return "毛重必须大于 0；只有净重、没有皮重的单请把净重填进毛重，皮重手录 0";
}

/**
 * 这一捕该不该被价闸拦下：拦下回人话，放行回 `null`。
 *
 * `type` 是**这一捕要捕的类型**（毛重 / 皮重）：按质论价，毛重那一捕不设价闸（质量未定、先过磅收进来），
 * 回皮（捕皮重）之前必须有价——复称皮重同样走这道闸（回皮就是这一车结算重量要定了）。
 */
export function priceGateOf(order: WeighOrder, type: "gross" | "tare"): string | null {
  if (type !== "tare") return null;
  if (order.price_fen_per_ton != null) return null;
  // 文案与 Rust `orders.rs::capture`、mock `api.capture` 逐字一致：三处说的是同一条规矩
  return "本单还没有单价：请先在称重区把单价填好（定价 / 改价），再刷卡或录入皮重";
}

/**
 * 回皮核对确认的来源（与 Rust `CaptureInput::tare_confirmed`、mock `api.capture` 同一取值域）：
 *  - `photo_matched`＝本单有首次毛重抓拍，磅员比对了历史画面与当前实况后确认；
 *  - `scene_checked`＝本单没有可对照的历史抓拍（相机离线 / 没勾抓拍 / 抓拍失败），磅员现场目视核对后确认。
 * 两者都算「已人工核对」，放行；缺省 / 空＝未核对，这一捕（回皮）被拦下。
 */
export type TareConfirmSource = "photo_matched" | "scene_checked";

/** 回皮核对闸拦下时的那句人话——与 Rust `orders.rs::capture`、mock `api.capture` 逐字一致 */
export const TARE_CONFIRM_MSG = "回皮须先人工核对车牌：请比对首次称重画面并确认后，再捕获皮重";

/**
 * 回皮核对闸（issue #5）：捕皮重（回皮）这一捕之前，必须带一个「已人工核对」凭据。
 *
 * 为什么只拦皮重：毛重是这车粮第一次上磅，没有更早的画面可比；回皮才是「卸完货的空车再上磅」，
 * 这一刻最该确认上磅的还是同一辆车、中途没换车。判定只有这一份：`WeighPanel`（手点 / 手录）与
 * `useIcWorkflow`（刷卡）两条路都据此决定「先弹核对框、确认后才落库」；服务端 `orders.rs::capture`
 * 与 mock `api.capture` 另有同一句话的硬闸兜底——前端只是让人当场知道该干什么，不是唯一一道。
 *
 * `confirmed` 是**这一捕拿到的核对凭据**（用户在核对框里勾出来的来源）；未核对传 `null` / 缺省。
 */
export function tareGateOf(confirmed: TareConfirmSource | null | undefined): string | null {
  if (confirmed === "photo_matched" || confirmed === "scene_checked") return null;
  return TARE_CONFIRM_MSG;
}
