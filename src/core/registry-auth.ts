/** Pure parse of the runner image's registry login, from `RUNBOX_REGISTRY_AUTH`. No I/O. */

export type RegistryAuth = { username: string; password: string };

/** Parses `username:token`. Unset or blank means the image is public, so there is no login. */
export function parseRegistryAuth(input: string | undefined): RegistryAuth | undefined {
  const value = input?.trim() ?? '';
  if (value === '') return undefined;
  const separator = value.indexOf(':');
  const username = value.slice(0, Math.max(separator, 0));
  const password = value.slice(separator + 1);
  // The message must not echo the value: it holds a token.
  if (username === '' || password === '') {
    throw new Error('RUNBOX_REGISTRY_AUTH is not username:token');
  }
  return { username, password };
}
