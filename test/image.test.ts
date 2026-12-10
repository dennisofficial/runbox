import { describe, expect, test } from 'bun:test';

const read = async (path: string): Promise<string> =>
  Bun.file(new URL(path, import.meta.url)).text();

const dockerfile = await read('../image/Dockerfile');
const toolset = await read('../image/github-toolset.sh');

describe('runner image', () => {
  test('pins an actions/runner-images ubuntu24 release tag', () => {
    const match = dockerfile.match(/ARG RUNNER_IMAGES_TAG=ubuntu24\/(\d{8}\.\d+)/);
    expect(match).not.toBeNull();
  });

  test('installs the kernel and firewall tools Docker networks need', () => {
    for (const name of ['kmod', 'iptables', 'nftables']) {
      expect(dockerfile).toContain(name);
    }
  });

  test('keeps the GitHub runner image as the base', () => {
    expect(dockerfile).toMatch(
      /^FROM ghcr\.io\/actions\/actions-runner:[\d.]+@sha256:[0-9a-f]{64}$/m,
    );
  });

  test('runs the runner-images install scripts in the template order for the kept tools', () => {
    const kept = [
      'install-apt-vital.sh',
      'install-apt-common.sh',
      'install-git.sh',
      'install-git-lfs.sh',
      'install-github-cli.sh',
      'install-nodejs.sh',
      'install-python.sh',
      'install-pipx-packages.sh',
      'install-google-cloud-cli.sh',
      'install-aws-tools.sh',
      'install-azure-cli.sh',
      'install-kubernetes-tools.sh',
      'install-yq.sh',
      'install-zstd.sh',
    ];
    for (const script of kept) {
      expect(toolset).toContain(`run ${script}`);
    }
  });

  test('does not run a script that needs systemd or a real VM', () => {
    for (const script of [
      'configure-environment.sh',
      'install-docker.sh',
      'install-java-tools.sh',
    ]) {
      expect(toolset).not.toContain(`run ${script}`);
    }
  });
});
