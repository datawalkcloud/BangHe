/**
 * RBAC 权限矩阵的原生通道（`src-tauri/src/rbac.rs`）。
 *
 * 桌面端读写 SQLite `role_permission`；浏览器预览回落 mock 内存矩阵。
 * 方法名与 mock 同名（`rbacMatrix` / `saveRbacMatrix`），由 `tests/mock_coverage_contract.rs` 对账。
 */
import { runningInTauri } from "@/lib/native";
import type { RbacMatrix } from "@/lib/rbac-defaults";
import { api as mock } from "@/mock/api";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : `${cmd} 调用失败`);
  }
}

export const rbacApi = {
  rbacMatrix: (): Promise<RbacMatrix> => (runningInTauri() ? call<RbacMatrix>("rbac_matrix_get") : mock.rbacMatrix()),
  saveRbacMatrix: (grants: Record<string, string[]>): Promise<RbacMatrix> =>
    runningInTauri()
      ? call<RbacMatrix>("rbac_matrix_set", { input: { grants } })
      : mock.saveRbacMatrix(grants),
};
