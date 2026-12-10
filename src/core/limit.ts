/** Pure max-VMs rank decision. No I/O, no clock: the caller passes the VM list in. */

export type LimitedVm = {
  name: string;
  createdAt: number;
};

/**
 * Optimistic max-VMs enforcement for concurrent `queued` webhooks, which share no counter: each
 * counts live VMs before it creates one, so several can slip past the limit at once.
 *
 * Rank this deployment's VMs oldest-first, with the name as a stable tie-break, and keep the first
 * `maxVms`. A VM at or past that rank deletes itself. Two concurrent creates at the limit rank the
 * same snapshot the same way, so exactly one survives; the other VM goes and its job stays queued
 * for reconcile to adopt when capacity frees.
 */
export function isBeyondMaxVms(input: {
  vms: readonly LimitedVm[];
  maxVms: number;
  selfName: string;
}): boolean {
  const ordered = [...input.vms].sort(
    (a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name),
  );
  const rank = ordered.findIndex((vm) => vm.name === input.selfName);
  return rank >= input.maxVms;
}
