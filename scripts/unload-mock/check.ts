/**
 * 浏览器演示（mock）与 Tauri 同口径的无头核对（设计稿 §9.2「用同一批第 3 节样例核对 mock 与 Tauri」）。
 *
 * 跑法（产物落 .scratch/）：
 *   npx esbuild scripts/unload-mock/check.ts --bundle --platform=node --format=cjs --outfile=.scratch/unload-mock-check.cjs && node .scratch/unload-mock-check.cjs
 *
 * 覆盖第 3 节四种对账场景（粮站承担 / 农户承担 / 结算重 / 自理）、U07 逐车四舍五入与汇总、
 * U12 逐车分配与补付、U13 幂等请求号、付款清单余额快照不被后续付款改写。
 * 数值与 src-tauri/tests/unload_contract.rs 的断言逐项一致。
 */
import { api } from "../../src/mock/api";

let fails = 0;
function ok(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`PASS ${name}`);
  else {
    fails++;
    console.log(`FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail));
  }
}

type Any = Record<string, any>;

async function weighedOrder(partyId: number, varietyId: number, gross: number, tare: number): Promise<Any> {
  const o = await (api as Any).createOrder({
    party_id: partyId, variety_id: varietyId, vehicle_no: "豫A12345", warehouse_id: null, slot_id: null,
    remark: null, allow_no_card: true, registered_by: 1, weight_source: "scale",
  });
  await (api as Any).capture({ order_no: o.order_no, weigh_type: "gross", weight_01kg: gross, source: "scale", operator_id: 1, has_photo: true });
  await (api as Any).capture({
    order_no: o.order_no, weigh_type: "tare", weight_01kg: tare, source: "scale", operator_id: 1, has_photo: true,
    tare_confirmed: tare === 0 ? "scene_checked" : "photo_matched",
  });
  return o;
}

function unloadInput(p: Any, otherDeductionFen: number) {
  return {
    expected_version: p.expected_version, other_deduction_fen: otherDeductionFen,
    weight_01kg: p.estimate.weight_01kg ?? 0, rate_fen_per_ton: p.rate_fen_per_ton,
    amount_fen: p.estimate.amount_fen, deduction_fen: p.estimate.deduction_fen,
  };
}

async function settleWithUnload(order: Any, priceFenPerTon: number, otherDeductionFen: number, packageDeduct01kg = 0): Promise<Any> {
  const v = await (api as Any).unloadGet(order.id);
  const p = await (api as Any).unloadPreview({
    order_id: order.id, expected_version: v.record.version,
    package_deduct_01kg: packageDeduct01kg, moisture_deduct_01kg: 0, impurity_deduct_01kg: 0,
    other_deduct_01kg: 0, other_deduction_fen: otherDeductionFen,
  });
  const u = unloadInput(p, otherDeductionFen);
  const total = otherDeductionFen + u.deduction_fen;
  const res = await (api as Any).settle({
    order_no: order.order_no, price_fen_per_ton: priceFenPerTon,
    package_deduct_01kg: packageDeduct01kg, moisture_deduct_01kg: 0, impurity_deduct_01kg: 0, other_deduct_01kg: 0,
    deduction_fee_fen: total, pay_now: false, payment_method: "", settler_id: 1, unload: u,
  });
  return { res, p, u };
}

async function main() {
  const varieties = await (api as Any).varieties();
  const parties = await (api as Any).listParties("", "farmer");
  const priceLists = await (api as Any).prices();
  const variety = varieties.find((v: Any) => priceLists.some((pl: Any) => pl.variety_id === v.id)) ?? varieties[0];
  const party = parties[0];
  const price = priceLists.find((pl: Any) => pl.variety_id === variety.id)?.price_fen_per_ton ?? 200000;

  const cfg0 = await (api as Any).unloadConfigGet();
  ok("M00 默认关闭、不产生卸货作业", cfg0.enabled === false && (await (api as Any).unloadWorkerList()).length === 0);

  await (api as Any).unloadConfigSave({ enabled: true, default_bearer: "station", weight_basis: "net", default_rate_fen_per_ton: 1200, expected_updated_at: null });
  const w1 = await (api as Any).unloadWorkerSave({ code: "M01", name: "演示班组", worker_type: "team", enabled: 1 });

  // ---- 样例 1：农户承担、净重 20 吨、其他扣款 30 → 工费 240、卸货扣款 240、合计 270
  const o1 = await weighedOrder(party.id, variety.id, 325000, 125000);
  const v1 = await (api as Any).unloadGet(o1.id);
  ok("M01 启用后新单唯一 pending unset", v1?.record?.status === "pending" && v1.record.unload_type === "unset");
  const assigned1 = await (api as Any).unloadAssign({
    order_id: o1.id, expected_version: v1.record.version, unload_type: "manual", worker_id: w1.id,
    bearer: "farmer", override_rate_fen_per_ton: null, override_reason: null, remark: null,
  });
  const p1 = await (api as Any).unloadPreview({
    order_id: o1.id, expected_version: assigned1.record.version,
    package_deduct_01kg: 0, moisture_deduct_01kg: 0, impurity_deduct_01kg: 0, other_deduct_01kg: 0, other_deduction_fen: 3000,
  });
  ok(
    "M02 农户承担 20 吨：计费重 200000、工费 240、卸货扣款 240、合计 270",
    p1.estimate.weight_01kg === 200000 && p1.estimate.amount_fen === 24000 &&
      p1.estimate.deduction_fen === 24000 && p1.estimate.total_deduction_fen === 27000,
    p1,
  );
  const u1 = unloadInput(p1, 3000);
  const s1 = await (api as Any).settle({
    order_no: o1.order_no, price_fen_per_ton: price,
    package_deduct_01kg: 0, moisture_deduct_01kg: 0, impurity_deduct_01kg: 0, other_deduct_01kg: 0,
    deduction_fee_fen: 27000, pay_now: false, payment_method: "", settler_id: 1, unload: u1,
  });
  ok(
    "M03 结算后磅单：合计 270、卸货 240、应付 = 货款 − 270",
    s1.order.deduction_fee_fen === 27000 && s1.order.unload_deduction_fen === 24000 &&
      s1.order.payable_amount_fen === s1.order.goods_amount_fen - 27000,
    { ded: s1.order.deduction_fee_fen, uded: s1.order.unload_deduction_fen, payable: s1.order.payable_amount_fen },
  );

  // ---- 样例 2：粮站承担、其他扣款 30 → 工费 240、卸货扣款 0、合计 30
  const o2 = await weighedOrder(party.id, variety.id, 325000, 125000);
  const v2 = await (api as Any).unloadGet(o2.id);
  await (api as Any).unloadAssign({
    order_id: o2.id, expected_version: v2.record.version, unload_type: "manual", worker_id: w1.id,
    bearer: "station", override_rate_fen_per_ton: null, override_reason: null, remark: null,
  });
  const s2 = await settleWithUnload(o2, price, 3000);
  ok(
    "M04 粮站承担：工费 240、卸货扣款 0、合计 30、应付 = 货款 − 30",
    s2.u.amount_fen === 24000 && s2.u.deduction_fen === 0 &&
      s2.res.order.deduction_fee_fen === 3000 && s2.res.order.unload_deduction_fen === 0 &&
      s2.res.order.payable_amount_fen === s2.res.order.goods_amount_fen - 3000,
  );

  // ---- 样例 3：按结算重量（专属价 12 元/吨、计重依据 settlement），扣量 500kg → 19.5 吨、工费 234
  await (api as Any).unloadRateSave({
    variety_id: variety.id, worker_id: w1.id, unload_type: "manual", rate_fen_per_ton: 1200,
    weight_basis: "settlement", enabled: 1,
  });
  const o3 = await weighedOrder(party.id, variety.id, 325000, 125000);
  const v3 = await (api as Any).unloadGet(o3.id);
  await (api as Any).unloadAssign({
    order_id: o3.id, expected_version: v3.record.version, unload_type: "manual", worker_id: w1.id,
    bearer: "farmer", override_rate_fen_per_ton: null, override_reason: null, remark: null,
  });
  const s3 = await settleWithUnload(o3, price, 3000, 5000);
  ok(
    "M05 结算重 19.5 吨：工费 234、卸货扣款 234、合计 264、应付 = 货款 − 264",
    s3.u.weight_01kg === 195000 && s3.u.amount_fen === 23400 && s3.u.deduction_fen === 23400 &&
      s3.res.order.deduction_fee_fen === 26400 && s3.res.order.unload_deduction_fen === 23400 &&
      s3.res.order.payable_amount_fen === s3.res.order.goods_amount_fen - 26400,
    { u: s3.u, ded: s3.res.order.deduction_fee_fen },
  );

  // ---- 样例 4：自理 → 工费 0、卸货扣款 0、其他扣款 30 保留、不进入工人汇总
  const o4 = await weighedOrder(party.id, variety.id, 325000, 125000);
  const v4 = await (api as Any).unloadGet(o4.id);
  await (api as Any).unloadAssign({
    order_id: o4.id, expected_version: v4.record.version, unload_type: "self", worker_id: null,
    bearer: "self", override_rate_fen_per_ton: null, override_reason: null, remark: null,
  });
  const s4 = await settleWithUnload(o4, price, 3000);
  const v4after = await (api as Any).unloadGet(o4.id);
  ok(
    "M06 自理：工费 0、卸货扣款 0、其他扣款 30 保留、状态 self",
    s4.u.amount_fen === 0 && s4.u.deduction_fen === 0 && s4.res.order.deduction_fee_fen === 3000 &&
      s4.res.order.unload_deduction_fen === 0 && v4after.record.status === "self",
    { u: s4.u, rec: v4after.record },
  );
  const confirmedRows = await (api as Any).unloadRecordList({ status: "confirmed" });
  ok("M07 自理不进入工人汇总", confirmedRows.rows.every((r: Any) => r.id !== v4after.record.id));

  // ---- U07：1,000.5kg × 10 元/吨 = 10.01；1,000.4kg = 10.00；汇总 20.01、重量和 20014
  await (api as Any).unloadConfigSave({ enabled: true, default_bearer: "station", weight_basis: "net", default_rate_fen_per_ton: 1000, expected_updated_at: null });
  const w2 = await (api as Any).unloadWorkerSave({ code: "M02", name: "零工", worker_type: "person", enabled: 1 });
  const beforeRounding = (await (api as Any).unloadRecordList({})).summary.amount_fen;
  const beforeWeight = (await (api as Any).unloadRecordList({})).summary.weight_01kg;
  for (const gross of [20010, 20004]) {
    const o = await weighedOrder(party.id, variety.id, gross, 10000);
    const v = await (api as Any).unloadGet(o.id);
    await (api as Any).unloadAssign({
      order_id: o.id, expected_version: v.record.version, unload_type: "manual", worker_id: w2.id,
      bearer: "station", override_rate_fen_per_ton: null, override_reason: null, remark: null,
    });
    await settleWithUnload(o, price, 0);
  }
  const afterRounding = await (api as Any).unloadRecordList({});
  ok(
    "M08 逐车四舍五入 10.01 + 10.00 = 20.01，原始重量精度保留",
    afterRounding.summary.amount_fen - beforeRounding === 2001 &&
      afterRounding.summary.weight_01kg - beforeWeight === 20014,
    { deltaAmount: afterRounding.summary.amount_fen - beforeRounding, deltaWeight: afterRounding.summary.weight_01kg - beforeWeight },
  );

  // ---- U12 / U13：三车 240、180、300，付 500 → 核销 240、180、80，剩 220；补付 220；幂等与同号异内容
  await (api as Any).unloadConfigSave({ enabled: true, default_bearer: "station", weight_basis: "net", default_rate_fen_per_ton: 1200, expected_updated_at: null });
  const w3 = await (api as Any).unloadWorkerSave({ code: "M03", name: "三车班", worker_type: "team", enabled: 1 });
  const carIds: number[] = [];
  for (const [gross, tare] of [[325000, 125000], [275000, 125000], [375000, 125000]]) {
    const o = await weighedOrder(party.id, variety.id, gross, tare);
    const v = await (api as Any).unloadGet(o.id);
    const a = await (api as Any).unloadAssign({
      order_id: o.id, expected_version: v.record.version, unload_type: "manual", worker_id: w3.id,
      bearer: "station", override_rate_fen_per_ton: null, override_reason: null, remark: null,
    });
    await settleWithUnload(o, price, 0);
    carIds.push(a.record.id);
  }
  const preview = await (api as Any).unloadPayPreview({ worker_id: w3.id, record_ids: carIds, amount_fen: 50000 });
  ok(
    "M09 逐车分配 240 / 180 / 80，第三车余 220",
    JSON.stringify(preview.lines.map((l: Any) => l.pay_amount_fen)) === JSON.stringify([24000, 18000, 8000]) &&
      preview.lines[2].balance_after_fen === 22000,
    preview.lines.map((l: Any) => [l.pay_amount_fen, l.balance_after_fen]),
  );
  const meta = preview.lines.map((l: Any) => ({
    record_id: l.record_id, expected_unpaid_fen: l.unpaid_fen, expected_pay_fen: l.pay_amount_fen,
  }));
  const pay1 = await (api as Any).unloadPay({
    worker_id: w3.id, record_ids: carIds, amount_fen: 50000, request_id: "MOCK-REQ-1",
    method: "cash", payer_account_id: null, trade_no: null, remark: null, expected_allocations: meta,
  });
  ok("M10 首笔生成一单三条核销且保留余额快照 0 / 0 / 220", pay1.details.length === 3 &&
    JSON.stringify(pay1.details.map((d: Any) => d.balance_after_fen)) === JSON.stringify([0, 0, 22000]),
    pay1.details.map((d: Any) => d.balance_after_fen));
  const again = await (api as Any).unloadPay({
    worker_id: w3.id, record_ids: carIds, amount_fen: 50000, request_id: "MOCK-REQ-1",
    method: "cash", payer_account_id: null, trade_no: null, remark: null, expected_allocations: meta,
  });
  ok("M11 同请求号同内容返回原单", again.payment.id === pay1.payment.id);
  let dupErr = "";
  try {
    await (api as Any).unloadPay({
      worker_id: w3.id, record_ids: carIds, amount_fen: 40000, request_id: "MOCK-REQ-1",
      method: "cash", payer_account_id: null, trade_no: null, remark: null, expected_allocations: [],
    });
  } catch (e) { dupErr = String((e as Error).message ?? e); }
  ok("M12 同请求号改金额被拒", dupErr.length > 0, dupErr);
  await (api as Any).unloadPay({
    worker_id: w3.id, record_ids: carIds, amount_fen: 22000, request_id: "MOCK-REQ-2",
    method: "cash", payer_account_id: null, trade_no: null, remark: null,
    expected_allocations: [{ record_id: preview.lines[2].record_id, expected_unpaid_fen: 22000, expected_pay_fen: 22000 }],
  });
  const w3Rows = await (api as Any).unloadWorkerSummary({ worker_id: w3.id });
  ok(
    "M13 补付后汇总仍为三车、应付 720、未付 0",
    w3Rows.length === 1 && w3Rows[0].car_count === 3 && w3Rows[0].amount_fen === 72000 &&
      w3Rows[0].paid_fen === 72000 && w3Rows[0].unpaid_fen === 0,
    w3Rows,
  );
  const reprinted = await (api as Any).unloadPaymentGet(pay1.payment.id);
  ok(
    "M14 补打首笔付款：余额快照仍为原时点 0 / 0 / 220",
    JSON.stringify(reprinted.details.map((d: Any) => d.balance_after_fen)) === JSON.stringify([0, 0, 22000]),
    reprinted.details.map((d: Any) => d.balance_after_fen),
  );

  // ---- U06：已确认记录不可再改、状态不可重复确认
  let settleAgainErr = "";
  try {
    const p = await (api as Any).unloadPreview({
      order_id: o1.id, expected_version: v1.record.version,
      package_deduct_01kg: 0, moisture_deduct_01kg: 0, impurity_deduct_01kg: 0, other_deduct_01kg: 0, other_deduction_fen: 3000,
    });
    ok("M15 已确认记录按旧版本预览被拒", !!p, "预期抛错却返回预览");
  } catch (e) { settleAgainErr = String((e as Error).message ?? e); }
  ok("M15 已确认记录按旧版本预览被拒", settleAgainErr.length > 0, settleAgainErr);

  // ---- 回归：登记后锁定吨价（改价目/改站点默认价不影响 pending，复称只重算重量；换工人才重新取价）
  await (api as Any).unloadConfigSave({ enabled: true, default_bearer: "station", weight_basis: "net", default_rate_fen_per_ton: 1200, expected_updated_at: null });
  const w4 = await (api as Any).unloadWorkerSave({ code: "M04", name: "锁价班", worker_type: "team", enabled: 1 });
  const w5 = await (api as Any).unloadWorkerSave({ code: "M05", name: "分页班", worker_type: "team", enabled: 1 });
  const o5 = await weighedOrder(party.id, variety.id, 325000, 125000);
  const v5 = await (api as Any).unloadGet(o5.id);
  await (api as Any).unloadAssign({
    order_id: o5.id, expected_version: v5.record.version, unload_type: "manual", worker_id: w4.id,
    bearer: "station", override_rate_fen_per_ton: null, override_reason: null, remark: null,
  });

  // 中午改站点默认价为 15 元/吨（此时 o5 尚未回皮结算）
  await (api as Any).unloadConfigSave({ enabled: true, default_bearer: "station", weight_basis: "net", default_rate_fen_per_ton: 1500, expected_updated_at: null });
  const v5After = await (api as Any).unloadGet(o5.id);
  ok(
    "M16 登记后改站点价目，待确认单仍按登记时 12 元/吨（预估 240、不变成 300）",
    v5After.rate.rate_fen_per_ton === 1200 && v5After.estimate.amount_fen === 24000,
    { rate: v5After.rate, amount: v5After.estimate.amount_fen },
  );
  const s5 = await settleWithUnload(o5, price, 0);
  ok(
    "M17 复称/结算仍按锁定价 240 元，改写后的 15 元价目不追溯",
    s5.u.rate_fen_per_ton === 1200 && s5.u.amount_fen === 24000 && s5.res.order.payable_amount_fen === s5.res.order.goods_amount_fen,
    s5.u,
  );

  // 新开一单按 12 元登记并锁定；改价目后校验仍锁定，换工人才重新取价
  await (api as Any).unloadConfigSave({ enabled: true, default_bearer: "station", weight_basis: "net", default_rate_fen_per_ton: 1200, expected_updated_at: null });
  const o6 = await weighedOrder(party.id, variety.id, 325000, 125000);
  const v6 = await (api as Any).unloadGet(o6.id);
  await (api as Any).unloadAssign({
    order_id: o6.id, expected_version: v6.record.version, unload_type: "manual", worker_id: w4.id,
    bearer: "station", override_rate_fen_per_ton: null, override_reason: null, remark: null,
  });
  await (api as Any).unloadConfigSave({ enabled: true, default_bearer: "station", weight_basis: "net", default_rate_fen_per_ton: 1500, expected_updated_at: null });
  const v6Now = await (api as Any).unloadGet(o6.id);
  // 换工人：重新取价，命中当前 15 元/吨
  const reassigned = await (api as Any).unloadAssign({
    order_id: o6.id, expected_version: v6Now.record.version, unload_type: "manual", worker_id: w2.id,
    bearer: "station", override_rate_fen_per_ton: null, override_reason: null, remark: null,
  });
  ok(
    "M18 换工人重新取价（当前 15 元/吨），版本递增",
    v6Now.rate.rate_fen_per_ton === 1200 && v6Now.estimate.amount_fen === 24000 &&
      reassigned.rate.rate_fen_per_ton === 1500 && reassigned.estimate.amount_fen === 30000 && reassigned.record.version === v6Now.record.version + 1,
    { before: v6Now.rate, rate: reassigned.rate, amount: reassigned.estimate.amount_fen },
  );
  // 同一工人再次登记（不改价）仍锁定 15，不因后续又改价目而变
  await (api as Any).unloadConfigSave({ enabled: true, default_bearer: "station", weight_basis: "net", default_rate_fen_per_ton: 1600, expected_updated_at: null });
  const sameAgain = await (api as Any).unloadAssign({
    order_id: o6.id, expected_version: reassigned.record.version, unload_type: "manual", worker_id: w2.id,
    bearer: "station", override_rate_fen_per_ton: null, override_reason: null, remark: null,
  });
  ok(
    "M19 未换工人/方式/商品且未改价时保持锁定 15 元/吨，不跟随 16 元价目漂移",
    sameAgain.rate.rate_fen_per_ton === 1500 && sameAgain.estimate.amount_fen === 30000,
    sameAgain.rate,
  );

  // ---- 回归：服务端分页、未结清筛选与升序（对应 >500 车仍能按筛选/分页找到欠款车次）
  await (api as Any).unloadConfigSave({ enabled: true, default_bearer: "station", weight_basis: "net", default_rate_fen_per_ton: 1200, expected_updated_at: null });
  const createdIds: number[] = [];
  for (const [gross, tare] of [[325000, 125000], [275000, 125000], [375000, 125000]]) {
    const o = await weighedOrder(party.id, variety.id, gross, tare);
    const v = await (api as Any).unloadGet(o.id);
    const a = await (api as Any).unloadAssign({
      order_id: o.id, expected_version: v.record.version, unload_type: "manual", worker_id: w5.id,
      bearer: "station", override_rate_fen_per_ton: null, override_reason: null, remark: null,
    });
    await settleWithUnload(o, price, 0);
    createdIds.push(a.record.id);
  }
  // 付清第一车，剩两车未结清（240 / 300）
  const pagePreview = await (api as Any).unloadPayPreview({ worker_id: w5.id, record_ids: [createdIds[0]], amount_fen: 24000 });
  await (api as Any).unloadPay({
    worker_id: w5.id, record_ids: [createdIds[0]], amount_fen: 24000, request_id: "MOCK-PAGE-1",
    method: "cash", payer_account_id: null, trade_no: null, remark: null,
    expected_allocations: pagePreview.lines.map((l: Any) => ({ record_id: l.record_id, expected_unpaid_fen: l.unpaid_fen, expected_pay_fen: l.pay_amount_fen })),
  });
  let noAllocErr = "";
  try {
    await (api as Any).unloadPay({
      worker_id: w5.id, record_ids: [createdIds[1]], amount_fen: 18000, request_id: "MOCK-NO-ALLOC",
      method: "cash", payer_account_id: null, trade_no: null, remark: null, expected_allocations: [],
    });
  } catch (e) { noAllocErr = String((e as Error).message ?? e); }
  ok("M23b 未带预览分配与每车原余额的付款被拒", noAllocErr.includes("预览"), noAllocErr);
  const pg1 = await (api as Any).unloadRecordList({ worker_id: w5.id, status: "confirmed", sort: "asc", page: 1, page_size: 2 });
  const pg2 = await (api as Any).unloadRecordList({ worker_id: w5.id, status: "confirmed", sort: "asc", page: 2, page_size: 2 });
  ok(
    "M20 分页：共 3 条，第 1 页 2 条、第 2 页 1 条，升序与创建/磅单顺序一致",
    pg1.total === 3 && pg1.rows.length === 2 && pg2.rows.length === 1 &&
      pg1.rows[0].id === createdIds[0] && pg1.rows[1].id === createdIds[1] && pg2.rows[0].id === createdIds[2],
    { total: pg1.total, p1: pg1.rows.map((r: Any) => r.id), p2: pg2.rows.map((r: Any) => r.id) },
  );
  ok(
    "M21 汇总不受分页影响：三车应付 720、已付 240、未付 480",
    pg1.summary.car_count === 3 && pg1.summary.amount_fen === 72000 && pg1.summary.paid_fen === 24000 && pg1.summary.unpaid_fen === 48000,
    pg1.summary,
  );
  const unpaid1 = await (api as Any).unloadRecordList({ worker_id: w5.id, status: "confirmed", unpaid_only: true, sort: "asc", page: 1, page_size: 1 });
  const unpaid2 = await (api as Any).unloadRecordList({ worker_id: w5.id, status: "confirmed", unpaid_only: true, sort: "asc", page: 2, page_size: 1 });
  ok(
    "M22 未结清筛选：只返回仍有余额的两车，按升序分页不遗漏",
    unpaid1.total === 2 && unpaid1.rows.length === 1 && unpaid2.rows.length === 1 &&
      unpaid1.rows[0].id === createdIds[1] && unpaid2.rows[0].id === createdIds[2] &&
      unpaid1.rows[0].unpaid_fen === 18000 && unpaid2.rows[0].unpaid_fen === 30000,
    { total: unpaid1.total, a: unpaid1.rows.map((r: Any) => [r.id, r.unpaid_fen]), b: unpaid2.rows.map((r: Any) => [r.id, r.unpaid_fen]) },
  );
  const ws5 = await (api as Any).unloadWorkerSummary({ worker_id: w5.id });
  ok(
    "M23 工人汇总（不再受 500 条单页截断）：三车、应付 720、未付 480",
    ws5.length === 1 && ws5[0].car_count === 3 && ws5[0].amount_fen === 72000 && ws5[0].unpaid_fen === 48000,
    ws5,
  );

  console.log(fails === 0 ? "\n全部通过" : `\n${fails} 条不通过`);
  process.exit(fails === 0 ? 0 : 1);
}

main().catch((e) => { console.error("ERR", e); process.exit(1); });
