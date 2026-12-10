# A GitHub Actions job image for a runbox VM: the command-line tools an ubuntu-24.04 job
# expects, Docker, the GitHub runner pre-installed, and a long-running entrypoint. Ubuntu 24.04
# is the same base as GitHub's ubuntu-latest. Do not add language toolchains (Node, Python,
# Java, .NET): jobs install those with setup actions.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    GIT_TERMINAL_PROMPT=0

# The three package lists from actions/runner-images images/ubuntu/toolsets/toolset-2404.json
# (apt.vital_packages, apt.common_packages, apt.cmd_packages), plus git, git-lfs, gh, sudo and
# procps. Every name resolves on 24.04; nothing was skipped.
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

# Docker Engine, Compose and buildx from Docker's apt repo (the 24.04 codename is noble).
RUN install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc \
  && chmod a+r /etc/apt/keyrings/docker.asc \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" \
      > /etc/apt/sources.list.d/docker.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
      docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
  && rm -rf /var/lib/apt/lists/* \
  && docker --version \
  && docker compose version \
  && docker buildx version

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

# The GitHub Actions runner, the same pinned version and sha256 the controller's fallback uses
# (src/runner/bootstrap.sh). Unpacked to /opt/actions-runner so bootstrap.sh skips the ~34 s
# download. installdependencies.sh installs the runner's own runtime libraries.
ARG RUNNER_VERSION=2.338.2
RUN mkdir -p /opt/actions-runner && cd /opt/actions-runner \
  && curl -fsSL --retry 3 -o runner.tar.gz \
      "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz" \
  && echo "baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40  runner.tar.gz" | sha256sum -c - \
  && tar xzf runner.tar.gz \
  && rm -f runner.tar.gz \
  && ./bin/installdependencies.sh \
  && rm -rf /var/lib/apt/lists/* \
  && [ -x /opt/actions-runner/run.sh ] && [ -x /opt/actions-runner/config.sh ]

# A runner user like GitHub's: passwordless sudo and membership in the docker group. Jobs and
# the runner run from it; the daemon keeps its data on the persistent disk under its home.
RUN getent group docker >/dev/null || groupadd --system docker \
  && groupadd --gid 1001 runner \
  && useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash runner \
  && usermod -aG docker,sudo runner \
  && printf 'runner ALL=(ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/runner \
  && chmod 0440 /etc/sudoers.d/runner \
  && sudo -n -u runner true

# Lazy docker-in-docker: /usr/local/bin/docker shadows the real docker-ce-cli and starts the
# baked daemon through sudo on first use. Agent37 gives the VM no systemd, so the daemon is
# started by the entrypoint (or by this shim if the entrypoint's start failed).
COPY docker-shim.sh /usr/local/bin/docker
COPY entrypoint.sh /usr/local/bin/runbox-entrypoint
RUN chmod 755 /usr/local/bin/docker /usr/local/bin/runbox-entrypoint \
  && [ "$(command -v docker)" = "/usr/local/bin/docker" ] \
  && /usr/bin/docker --version

# The entrypoint is PID 1 and stays alive; Agent37 stops the instance when its main process exits.
ENTRYPOINT ["/usr/local/bin/runbox-entrypoint"]
