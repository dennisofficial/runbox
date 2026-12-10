/**
 * The pinned runbox runner image every VM boots from. It is a digest, not a tag, so an image
 * cannot change under a running deployment: a new image lands as a PR that updates this digest,
 * and merging it rolls the Agent37 template on the next deploy (scripts/ensure-template.ts).
 *
 * Bump the digest after .github/workflows/image.yml publishes a new image.
 */
export const RUNNER_IMAGE =
  'ghcr.io/dennisofficial/runbox-runner@sha256:f7d121b25cc42dad2e9bb326ed016aa8ca92dfdf6c4e09a1a8e768928dc74e64';
