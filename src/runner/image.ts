/**
 * The pinned runbox runner image every VM boots from. It is a digest, not a tag, so an image
 * cannot change under a running deployment: a new image lands as a PR that updates this digest,
 * and merging it rolls the Agent37 template on the next deploy (scripts/ensure-template.ts).
 *
 * Bump the digest after .github/workflows/image.yml publishes a new image.
 */
export const RUNNER_IMAGE =
  'ghcr.io/dennisofficial/runbox-runner@sha256:0000000000000000000000000000000000000000000000000000000000000000';
