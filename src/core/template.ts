/** Pure decision for keeping the Agent37 runner template in step with the pinned image. No I/O. */

export type CurrentTemplate = { exists: false } | { exists: true; imageRef: string | null };

export type TemplateAction =
  | { kind: 'create'; imageRef: string }
  | { kind: 'update'; imageRef: string }
  | { kind: 'none' };

/**
 * The template must exist and point at the pinned image. Create it when absent, update it when
 * its image differs, and do nothing otherwise. `imageRef` is a fully qualified, digest-pinned
 * reference, so comparing it as a string is exact.
 */
export const decideTemplate = (args: {
  current: CurrentTemplate;
  desiredImage: string;
}): TemplateAction => {
  if (!args.current.exists) return { kind: 'create', imageRef: args.desiredImage };
  if (args.current.imageRef !== args.desiredImage) {
    return { kind: 'update', imageRef: args.desiredImage };
  }
  return { kind: 'none' };
};
