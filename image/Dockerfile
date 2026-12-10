# A GitHub Actions job image for a runbox VM, based on GitHub's official runner image
# (ghcr.io/actions/actions-runner, from actions/runner images/Dockerfile). That base is Ubuntu
# 24.04 (noble) and already carries: the GitHub runner in /home/runner, git, jq, unzip, curl,
# sudo, the static Docker binaries (docker, dockerd, buildx), and a `runner` user (uid 1001).
# This file adds the ubuntu-24.04 toolset, the Docker Compose plugin, git-lfs, gh, and the
# runbox entrypoint/shim. Do not add language toolchains (Node, Python, Java, .NET): jobs install
# those with setup actions. The digest is pinned so an upstream tag change cannot alter a build.
FROM ghcr.io/actions/actions-runner:2.338.2@sha256:6d0b2d80d80f143f77dcb676e50920100bbb547e39e883454d57f45ab8c31300

# The base image ends with USER runner. The runbox entrypoint starts dockerd and the runner as
# root (bootstrap sets RUNNER_ALLOW_RUNASROOT=1), so build and run as root.
USER root

ENV DEBIAN_FRONTEND=noninteractive \
    GIT_TERMINAL_PROMPT=0

# The three package lists from actions/runner-images images/ubuntu/toolsets/toolset-2404.json
# (apt.vital_packages, apt.common_packages, apt.cmd_packages), plus git-lfs, ca-certificates,
# gnupg and procps. Every name resolves on 24.04; the base already satisfies a few, which apt
# leaves alone. Language toolchains are not here on purpose.
RUN apt-get update && apt-get install -y --no-install-recommends \
      bzip2 curl g++ gcc make jq tar unzip wget \
      autoconf automake dbus dnsutils dpkg dpkg-dev fakeroot fonts-noto-color-emoji gnupg2 \
      iproute2 iputils-ping libyaml-dev libtool libssl-dev libicu-dev libsqlite3-dev locales \
      mercurial openssh-client p7zip-rar pkg-config python-is-python3 rpm texinfo tk tree tzdata \
      upx xvfb xz-utils zsync \
      acl aria2 binutils bison brotli libnss3-tools coreutils file findutils flex ftp haveged \
      lz4 m4 mediainfo netcat-openbsd net-tools p7zip-full parallel patchelf pigz pollinate rsync \
      shellcheck sphinxsearch sqlite3 ssh sshpass sudo systemd-coredump swig telnet time zip \
      git git-lfs ca-certificates gnupg procps \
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
