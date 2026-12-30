# A GitHub Actions job image for a runbox VM, based on GitHub's official runner image
# (ghcr.io/actions/actions-runner, from actions/runner images/Dockerfile). That base is Ubuntu
# 24.04 (noble) and already carries: the GitHub runner in /home/runner, git, jq, unzip, curl,
# sudo, the static Docker binaries (docker, dockerd, buildx), and a `runner` user (uid 1001).
# This file adds the ubuntu-24.04 toolset, the Docker Compose plugin, git-lfs, gh, Node.js, Python
# 3 with pip and venv, the Google Cloud CLI and kubectl, and the runbox entrypoint/shim. Node 22 and
# Python 3 are preinstalled because a job runs them before any setup action (and GitHub's
# ubuntu-24.04 image ships them). Other language toolchains (Java, .NET, Ruby) still come from setup
# actions. The digest is pinned so an upstream tag change cannot alter a build.
FROM ghcr.io/actions/actions-runner:2.338.2@sha256:6d0b2d80d80f143f77dcb676e50920100bbb547e39e883454d57f45ab8c31300

# The base image ends with USER runner. The runbox entrypoint starts dockerd and the runner as
# root (bootstrap sets RUNNER_ALLOW_RUNASROOT=1), so build and run as root.
USER root

ENV DEBIAN_FRONTEND=noninteractive \
    GIT_TERMINAL_PROMPT=0

# The three package lists from actions/runner-images images/ubuntu/toolsets/toolset-2404.json
# (apt.vital_packages, apt.common_packages, apt.cmd_packages), plus git-lfs, ca-certificates,
# gnupg, procps and zstd (actions/cache uses it instead of gzip when present). Every name resolves
# on 24.04; the base already satisfies a few, which apt leaves alone. Language toolchains are not
# here on purpose.
RUN apt-get update && apt-get install -y --no-install-recommends \
      bzip2 curl g++ gcc make jq tar unzip wget \
      autoconf automake dbus dnsutils dpkg dpkg-dev fakeroot fonts-noto-color-emoji gnupg2 \
      iproute2 iputils-ping libyaml-dev libtool libssl-dev libicu-dev libsqlite3-dev locales \
      mercurial openssh-client p7zip-rar pkg-config python-is-python3 rpm texinfo tk tree tzdata \
      upx xvfb xz-utils zstd zsync \
      acl aria2 binutils bison brotli libnss3-tools coreutils file findutils flex ftp haveged \
      lz4 m4 mediainfo netcat-openbsd net-tools p7zip-full parallel patchelf pigz pollinate rsync \
      shellcheck sphinxsearch sqlite3 ssh sshpass sudo systemd-coredump swig telnet time zip \
      git git-lfs ca-certificates gnupg procps kmod iptables \
  && rm -rf /var/lib/apt/lists/*

# The Docker Compose plugin, beside the buildx plugin the base already ships. The base has no
# `docker compose`. Placed in the CLI-plugins directory the static docker CLI searches.
ARG COMPOSE_VERSION=5.8.1
RUN mkdir -p /usr/local/lib/docker/cli-plugins \
  && curl -fsSL --retry 3 -o /usr/local/lib/docker/cli-plugins/docker-compose \
      "https://github.com/docker/compose/releases/download/v${COMPOSE_VERSION}/docker-compose-linux-x86_64" \
  && chmod 755 /usr/local/lib/docker/cli-plugins/docker-compose \
  && /usr/bin/docker compose version

# gh CLI from GitHub's apt repo.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod a+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/* \
  && gh --version

# Node.js 22 LTS system-wide. GitHub's ubuntu-24.04 image defaults to Node 22 (runner-images
# toolset-2404), and a job can run `node`, `npm` or `npx` before any setup action does. NodeSource
# tracks the latest 22.x, which is what that default image does.
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
  && apt-get install -y --no-install-recommends nodejs \
  && rm -rf /var/lib/apt/lists/* \
  && node --version \
  && npm --version

# Node 22 and 24 in the runner tool cache, so actions/setup-node with node-version 22 or 24
# resolves them with no download. The layout is exactly what @actions/tool-cache looks for:
# /opt/hostedtoolcache/node/<semver>/x64 with the official linux-x64 tarball unpacked inside and an
# empty <semver>/x64.complete marker beside it. The system Node above stays the default `node`; the
# cache is separate. Versions are the current latest of each line, resolved at build time from
# nodejs.org/dist/index.json and sha256-verified against that release's SHASUMS256.txt.
RUN set -eux; \
    mkdir -p /opt/hostedtoolcache/node; \
    index="$(curl -fsSL --retry 3 https://nodejs.org/dist/index.json)"; \
    for major in 22 24; do \
      version="$(printf '%s' "$index" | jq -r --arg m "v${major}." '[.[] | select(.version|startswith($m))][0].version')"; \
      [ -n "$version" ] && [ "$version" != "null" ]; \
      ver="${version#v}"; \
      cd /tmp; \
      curl -fsSL --retry 3 -o "node-${version}-linux-x64.tar.xz" "https://nodejs.org/dist/${version}/node-${version}-linux-x64.tar.xz"; \
      curl -fsSL --retry 3 -o SHASUMS256.txt "https://nodejs.org/dist/${version}/SHASUMS256.txt"; \
      grep " node-${version}-linux-x64.tar.xz$" SHASUMS256.txt | sha256sum -c -; \
      tar -xJf "node-${version}-linux-x64.tar.xz"; \
      mkdir -p "/opt/hostedtoolcache/node/${ver}"; \
      rm -rf "/opt/hostedtoolcache/node/${ver}/x64"; \
      mv "node-${version}-linux-x64" "/opt/hostedtoolcache/node/${ver}/x64"; \
      touch "/opt/hostedtoolcache/node/${ver}/x64.complete"; \
      rm -f "node-${version}-linux-x64.tar.xz" SHASUMS256.txt; \
      "/opt/hostedtoolcache/node/${ver}/x64/bin/node" --version; \
    done; \
    ls /opt/hostedtoolcache/node

# Bun, system-wide at /usr/local/bin/bun with a bunx symlink, so a job can run `bun` before any
# setup action. The latest stable release, resolved from the redirect on the releases/latest URL,
# and checked by running `bun --version`.
RUN set -eux; \
    tag="$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/oven-sh/bun/releases/latest)"; \
    tag="${tag##*/}"; \
    cd /tmp; \
    curl -fsSL --retry 3 -o bun.zip "https://github.com/oven-sh/bun/releases/download/${tag}/bun-linux-x64.zip"; \
    unzip -o -q bun.zip; \
    install -m 755 bun-linux-x64/bun /usr/local/bin/bun; \
    ln -sfn /usr/local/bin/bun /usr/local/bin/bunx; \
    rm -rf bun.zip bun-linux-x64; \
    bun --version

# Python 3 with pip and venv. The base ships python3 but neither pip nor ensurepip, and every job
# that touches Python assumes `python3 -m pip` and `python3 -m venv` work.
RUN apt-get update && apt-get install -y --no-install-recommends python3-pip python3-venv \
  && rm -rf /var/lib/apt/lists/* \
  && python3 -m pip --version \
  && python3 -m venv /tmp/venv-check \
  && rm -rf /tmp/venv-check

# Google Cloud CLI (gcloud, gsutil) and the GKE auth plugin the get-gke-credentials action needs to
# write a kubeconfig. The deploy and infra jobs run `gcloud` directly; no setup action installs it.
RUN curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg \
      | gpg --dearmor -o /usr/share/keyrings/cloud.google.gpg \
  && echo "deb [signed-by=/usr/share/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main" \
      > /etc/apt/sources.list.d/google-cloud-sdk.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
      google-cloud-cli google-cloud-cli-gke-gcloud-auth-plugin \
  && rm -rf /var/lib/apt/lists/* \
  && gcloud --version

# kubectl from the official Kubernetes apt repo, at the current stable minor as GitHub's image does.
RUN minor="$(curl -fsSL --retry 3 https://dl.k8s.io/release/stable.txt | cut -d. -f1,2)" \
  && curl -fsSL --retry 3 "https://pkgs.k8s.io/core:/stable:/${minor}/deb/Release.key" \
      | gpg --dearmor -o /etc/apt/keyrings/kubernetes-apt-keyring.gpg \
  && echo "deb [signed-by=/etc/apt/keyrings/kubernetes-apt-keyring.gpg] https://pkgs.k8s.io/core:/stable:/${minor}/deb/ /" \
      > /etc/apt/sources.list.d/kubernetes.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends kubectl \
  && rm -rf /var/lib/apt/lists/* \
  && kubectl version --client

# The tools above are installed, so their apt repositories go. Each has a signing key of its own, and
# an expired one fails every `apt-get update` in a job until the image is rebuilt: the Kubernetes key
# did that in December 2026. GitHub's ubuntu-24.04 image drops the Kubernetes and Google Cloud
# sources too. The update and install at the end prove that a job can still install a package.
RUN rm /etc/apt/sources.list.d/github-cli.list \
      /etc/apt/sources.list.d/nodesource.sources \
      /etc/apt/sources.list.d/google-cloud-sdk.list \
      /etc/apt/sources.list.d/kubernetes.list \
  && apt-get update --error-on=any \
  && apt-get install -y --simulate ffmpeg \
  && rm -rf /var/lib/apt/lists/*

# Lazy docker-in-docker: /usr/local/bin/docker shadows the base's static /usr/bin/docker and
# starts the baked dockerd through sudo on first use. Agent37 gives the VM no systemd, so the
# daemon is started by the entrypoint (or by this shim if the entrypoint's start failed).
COPY docker-shim.sh /usr/local/bin/docker
COPY entrypoint.sh /usr/local/bin/runbox-entrypoint
RUN chmod 755 /usr/local/bin/docker /usr/local/bin/runbox-entrypoint \
  && [ "$(command -v docker)" = "/usr/local/bin/docker" ] \
  && /usr/bin/docker --version \
  && [ -x /home/runner/run.sh ]

# The entrypoint is PID 1 and stays alive; Agent37 stops the instance when its main process exits.
ENTRYPOINT ["/usr/local/bin/runbox-entrypoint"]
