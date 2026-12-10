#!/bin/sh
# PID 1 for a runbox VM. Agent37 gives the VM no init system and stops the instance when its main
# process exits, so this script starts dockerd against the persistent disk and then stays alive.
# Docker's data root lives under $HOME because the writable root is an overlay, which cannot hold
# pulled images. The runner image is already at /opt/actions-runner; bootstrap.sh starts it.
set -u

DATA_ROOT="${HOME:-/root}/docker"
LOG=/var/log/runbox-dockerd.log

# The Agent37 kernel ships bridge, veth and netfilter as modules that nothing loads, so dockerd
# fails with "operation not supported" until they are loaded. A kernel without them keeps the
# bridgeless daemon, where containers need --network host.
load_network_modules() {
  for module in bridge veth br_netfilter nf_tables nft_chain_nat nft_compat xt_MASQUERADE \
    xt_conntrack xt_addrtype nf_nat; do
    modprobe "$module" || return 1
  done
}

mkdir -p "$DATA_ROOT"
if ! /usr/bin/docker info >/dev/null 2>&1; then
  if load_network_modules >>"$LOG" 2>&1; then
    nohup dockerd --data-root "$DATA_ROOT" >>"$LOG" 2>&1 &
  else
    nohup dockerd --data-root "$DATA_ROOT" --bridge=none --iptables=false --ip6tables=false \
      --userland-proxy=false >>"$LOG" 2>&1 &
  fi
fi

# The single-tenant VM serves one job; opening the socket to every local user is not an escalation
# and lets the non-root runner user reach the daemon.
for _ in $(seq 1 30); do
  if [ -S /var/run/docker.sock ]; then
    chmod 0666 /var/run/docker.sock 2>/dev/null || true
    break
  fi
  sleep 1
done

exec sleep infinity
