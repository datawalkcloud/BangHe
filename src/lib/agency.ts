export interface AgencyOrder {
  order_no: string;
  business_date: string;
  variety: string;
  weight: number;
  price: number;
  goods: number; // 0.1kg、分/吨、分
}
export interface AgencyItem {
  settlement_id: number;
  settle_no: string;
  party_id: number;
  party_name: string;
  bank_account_name: string;
  bank_name: string;
  account: string;
  amount_fen: number;
  orders: AgencyOrder[];
}
export interface AgencyHead {
  id: number;
  agency_no: string;
  method_code: string;
  payee_name: string;
  bank_account_name: string;
  bank_name: string;
  account: string;
  total_fen: number;
  farmer_count: number;
  settlement_count: number;
  order_count: number;
  status: import("./constants").AgencyStatus;
  has_receipt: boolean;
  trade_no: string;
  paid_at: string;
  created_at: string;
  cancel_reason: string;
}
export interface AgencyDetail {
  head: AgencyHead;
  items: AgencyItem[];
}
export const agencyStatus = { pending: "待汇款", paid: "已代付", cancelled: "已作废", reversed: "已冲销" };
export interface AgencyCandidate extends AgencyItem {
  method_code: string;
  method_name: string;
  payee_name: string;
  ready: boolean;
  business_date: string;
}
export interface AgencyList {
  candidates: AgencyCandidate[];
  batches: AgencyHead[];
}
