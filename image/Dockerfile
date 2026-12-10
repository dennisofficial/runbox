# A GitHub Actions job image for a runbox VM. It starts from GitHub's official runner image
# (ghcr.io/actions/actions-runner) which is Ubuntu 24.04 (noble) and already carries the GitHub
# runner in /home/runner, git, jq, unzip, curl, sudo, the static Docker binaries (docker, dockerd,
# buildx) and a `runner` user (uid 1001). On top of that it runs GitHub's own actions/runner-images
# install scripts at a pinned tag (image/github-toolset.sh), so a runbox VM has the same toolset as
# GitHub's `ubuntu-24.04` (`ubuntu-latest`) runner instead of a hand-picked list of tools.
#
# What is left out on purpose (Agent37 caps a template image at about 15 GB, and no Linux job here
# uses these): Android SDK, .NET, extra Java versions, Swift, Haskell, Julia, Kotlin, Rust, Go,
# browsers and drivers, PowerShell modules, extra Ruby versions, MS SQL, Azure DevOps/Bicep/azcopy,
# and the VM/systemd-only configure scripts. The skipped scripts are listed in the PR body.
#
# The digest is pinned so an upstream tag change cannot alter a build.
FROM ghcr.io/actions/actions-runner:2.338.2@sha256:6d0b2d80d80f143f77dcb676e50920100bbb547e39e883454d57f45ab8c31300

# The base image ends with USER runner. The runbox entrypoint starts dockerd and the runner as
# root (bootstrap sets RUNNER_ALLOW_RUNASROOT=1), so build and run as root.
USER root

ENV DEBIAN_FRONTEND=noninteractive \
    GIT_TERMINAL_PROMPT=0 \
    ImageOS=ubuntu24 \
    ImageVersion=20261129.29

# Prerequisites for the install scripts themselves (git to clone runner-images, jq for the toolset
# reader, lsb-release for OS detection, software-properties-common for add-apt-repository, sudo
# because the scripts call it), plus the kernel/network tooling whose absence broke Docker networks:
# `kmod` provides modprobe, and iptables/nftables are the frontends dockerd needs for bridge NAT.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git jq lsb-release wget unzip bzip2 tar \
      gnupg sudo software-properties-common apt-transport-https \
      kmod iptables nftables \
  && rm -rf /var/lib/apt/lists/*

# actions/runner-images at the pinned ubuntu24 release. The scripts are used unmodified: helpers and
# installers are copied to the folders the Packer template uses, and the toolset is the same JSON.
ARG RUNNER_IMAGES_TAG=ubuntu24/20261129.29
RUN git clone --depth 1 --branch "${RUNNER_IMAGES_TAG}" \
      https://github.com/actions/runner-images.git /tmp/runner-images \
  && mkdir -p /imagegeneration/helpers /imagegeneration/installers \
  && cp -a /tmp/runner-images/images/ubuntu/scripts/helpers/. /imagegeneration/helpers/ \
  && cp -a /tmp/runner-images/images/ubuntu/scripts/build/. /imagegeneration/installers/ \
  && cp /tmp/runner-images/images/ubuntu/toolsets/toolset-2404.json /imagegeneration/installers/toolset.json

COPY github-toolset.sh /tmp/github-toolset.sh
RUN bash /tmp/github-toolset.sh \
  && rm -rf /tmp/github-toolset.sh /tmp/runner-images /imagegeneration /var/lib/apt/lists/*

# Environment variables GitHub's ubuntu-24.04 image sets for the runner and setup-* actions. The
# toolcache path is where setup-node/setup-python/setup-go expect pre-installed versions.
ENV RUNNER_TOOL_CACHE=/opt/hostedtoolcache \
    AGENT_TOOLSDIRECTORY=/opt/hostedtoolcache
RUN mkdir -p /opt/hostedtoolcache && chmod 777 /opt/hostedtoolcache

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
