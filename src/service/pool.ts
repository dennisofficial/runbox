import type { Agent37Vm } from '../agent37/client';
import type { PoolVm } from '../core/pool';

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
  };
}

/** A fresh unused pool VM name. Agent37 enforces unique names, so a collision just fails the create. */
export const newPoolVmName = (): string =>
  `runbox-pool-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
