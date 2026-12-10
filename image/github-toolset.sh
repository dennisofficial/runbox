#!/bin/bash
# Runs GitHub's own actions/runner-images install scripts (pinned tag) inside the image build so a
# runbox VM carries the same toolset as GitHub's ubuntu-24.04 runner. The Dockerfile clones the repo
# at RUNNER_IMAGES_TAG and copies helpers/build/toolset into /imagegeneration, then runs this file.
#
# Slice: install scripts that neither need a real VM/systemd nor pull a large SDK no Linux CI job
# here uses (Android, .NET, browsers, extra Java/Ruby/Rust/Go versions, ...). The skipped list and
# the reason for each skip are in the PR body and in the Dockerfile. The scripts are used unmodified;
# only environment variables and a no-op `invoke_tests` are provided so Pester (pwsh) is not needed.
set -euo pipefail

export HELPER_SCRIPTS=/imagegeneration/helpers
export INSTALLER_SCRIPT_FOLDER=/imagegeneration/installers
export DEBIAN_FRONTEND=noninteractive

# The scripts call `invoke_tests` (a pwsh Pester run) after each tool. In a container build we skip
# the upstream test suite; a no-op on PATH keeps the scripts unmodified.
printf '#!/bin/sh\nexit 0\n' > /usr/local/bin/invoke_tests
chmod 755 /usr/local/bin/invoke_tests

# The base image's sudo refuses root ("root is not in the sudoers file"), but the runner-images
# scripts prefix several commands with sudo. This build already runs as root, so the shim drops sudo
# and applies any leading VAR=value assignments. /usr/local/bin precedes /usr/bin on PATH.
cat > /usr/local/bin/sudo <<'EOF'
#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    [A-Za-z_]*=*) export "$1"; shift ;;
    *) break ;;
  esac
done
exec "$@"
EOF
chmod 755 /usr/local/bin/sudo

# GitHub's VM ordering: vital apt packages, then the common/cmd package sets, then tools. Each
# script is run from the copied installer folder exactly as the Packer template would.
run() {
  local script=$1
  echo "### runbox: installing ${script}"
  bash "${INSTALLER_SCRIPT_FOLDER}/${script}"
}

# Base apt configuration from configure-apt.sh, without the systemctl/apt-daily/upgrade parts a
# container cannot run. Assume-Yes lets the runner-images scripts call apt-get without -y.
cat > /etc/apt/apt.conf.d/90assumeyes <<'EOF'
APT::Get::Assume-Yes "true";
EOF
cat > /etc/apt/apt.conf.d/99-phased-updates <<'EOF'
APT::Get::Always-Include-Phased-Updates "true";
EOF
cat > /etc/apt/apt.conf.d/90-index-targets <<'EOF'
Acquire::IndexTargets::deb::DEP-11::DefaultEnabled "false";
EOF
apt-get update

# configure-dpkg.sh sets dpkg/apt install options (force-confdef, hide autoremove) and providers a
# package the rest of the toolset expects. It is generic apt config, safe in a container.
run configure-dpkg.sh

run install-apt-vital.sh
run install-apt-common.sh
run install-git.sh
run install-git-lfs.sh
run install-github-cli.sh

run install-nodejs.sh
run install-python.sh
run install-pipx-packages.sh

run install-google-cloud-cli.sh
run install-aws-tools.sh
run install-azure-cli.sh
run install-kubernetes-tools.sh

run install-yq.sh
run install-zstd.sh

# Docker is provided by the base image (static docker/dockerd + buildx). Add the CLI plugins the
# toolset pins (compose, plus a buildx refresh) from their GitHub releases, then the credential
# helper GitHub ships. This replaces install-docker.sh, which starts dockerd through systemd.
source "${HELPER_SCRIPTS}/install.sh"
source "${HELPER_SCRIPTS}/os.sh"
plugins=$(get_toolset_value '.docker.plugins[] .plugin')
for name in $plugins; do
  version=$(get_toolset_value ".docker.plugins[] | select(.plugin == \"${name}\") | .version")
  asset=$(get_toolset_value ".docker.plugins[] | select(.plugin == \"${name}\") | .asset")
  url=$(resolve_github_release_asset_url "docker/${name}" "endswith(\"${asset}\")" "${version}")
  binary_path=$(download_with_retry "${url}" "/tmp/docker-${name}")
  mkdir -p /usr/libexec/docker/cli-plugins
  install "${binary_path}" "/usr/libexec/docker/cli-plugins/docker-${name}"
done

echo "### runbox: toolset complete"
