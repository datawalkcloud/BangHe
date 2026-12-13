import { invoke } from "@tauri-apps/api/core";
import type { AgencyDetail, AgencyList } from "./agency";

export const agencyApi = {
  agencyList: () => invoke<AgencyList>("agency_list"),
  agencyDetail: (id: number, full = false) => invoke<AgencyDetail>("agency_detail", { id, full }),
  agencyCreate: (method: string, lines: [number, number][]) =>
    invoke<AgencyDetail>("agency_create", { method, lines }),
  agencyChange: (id: number, action: "pay" | "cancel" | "reverse", value: string) =>
    invoke<AgencyDetail>("agency_change", { id, action, value }),
  agencyReceipt: (id: number, path: string | null) => invoke<{ dataUrl: string }>("agency_receipt", { id, path }),
  agencySave: (id: number, path: string, bytes: number[]) => invoke("agency_save_xlsx", { id, path, bytes }),
};
