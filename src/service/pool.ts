import type { Agent37Vm } from '../agent37/client';
import type { PoolVm } from '../core/pool';
import { isVmType } from '../core/vm-type';

/** Maps an Agent37 instance to the shape the pure pool decisions read. */

export const isPoolVm = (vm: Agent37Vm): boolean => vm.metadata?.pool === '1';

export function toPoolVm(vm: Agent37Vm): PoolVm {
  const jobId = vm.metadata?.job_id;
  return {
    id: vm.id,
    name: vm.name,
    status: vm.status,
    createdAt: vm.createdAt,
    label: vm.metadata?.label ?? '',
    image: vm.metadata?.image ?? '',
    claimed: vm.metadata?.state === 'claimed',
    jobId: jobId === undefined || jobId === '' ? null : Number(jobId),
    // A pool VM created before the A/B split has no type: it ran as `vm`.
    vmType: isVmType(vm.metadata?.vm_type) ? vm.metadata.vm_type : 'vm',
  };
}

/** A fresh unused pool VM name. Agent37 enforces unique names, so a collision just fails the create. */
export const newPoolVmName = (): string =>
  `runbox-pool-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
