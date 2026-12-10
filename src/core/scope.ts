/** Pure filter that keeps the VMs this deployment created. No I/O. */

export type ScopedVm = { metadata?: Record<string, string> };

/**
 * Several deployments can share one Agent37 account, so the instance list returns every
 * deployment's VMs. A VM belongs to this deployment only when its `app_id` metadata equals this
 * deployment's GitHub App id. A VM without `app_id` (created before this scoping) or with another
 * id is foreign: it is left alone, never counted, adopted, reaped or deleted here.
 */
export function ownedVms<T extends ScopedVm>(vms: readonly T[], appId: number): T[] {
  const expected = String(appId);
  return vms.filter((vm) => vm.metadata?.app_id === expected);
}
