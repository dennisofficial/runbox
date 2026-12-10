/**
 * The pinned runbox runner image every VM boots from. It is a digest, not a tag, so an image
 * cannot change under a running deployment: a new image lands as a PR that updates this digest,
 * and merging it rolls the Agent37 template on the next deploy (scripts/ensure-template.ts).
 *
 * Bump the digest after .github/workflows/image.yml publishes a new image.
 */
export const RUNNER_IMAGE =
  'ghcr.io/dennisofficial/runbox-runner@sha256:99f85eb74bc4dbc0b1a595d16f02388cc3e3eac96a791e1ab8a7600ef3af7ad2';
