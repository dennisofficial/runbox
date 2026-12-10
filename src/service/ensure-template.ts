import type { Agent37Port, Agent37Template } from '../agent37/client';
import { decideTemplate } from '../core/template';

export type EnsureResult = {
  kind: 'created' | 'updated' | 'unchanged';
  template: Agent37Template;
};

/**
 * Brings the Agent37 template in line with the pinned image: creates it when absent, updates it
 * when its image differs, and leaves it alone otherwise. Reads the template back so a write that
 * did not take is an error, not a silent drift. Throws on any Agent37 failure.
 */
export async function ensureTemplate(
  agent37: Agent37Port,
  name: string,
  desiredImage: string,
): Promise<EnsureResult> {
  const current = await agent37.getTemplate(name);
  const action = decideTemplate({
    current: current === null ? { exists: false } : { exists: true, imageRef: current.imageRef },
    desiredImage,
  });

  if (action.kind === 'none') {
    if (current === null) throw new Error(`template ${name} vanished between reads`);
    return { kind: 'unchanged', template: current };
  }

  if (action.kind === 'create') {
    await agent37.createTemplate({ name, imageRef: action.imageRef });
  } else {
    await agent37.updateTemplate({ name, imageRef: action.imageRef });
  }

  const readBack = await agent37.getTemplate(name);
  if (readBack === null || readBack.imageRef !== desiredImage) {
    throw new Error(
      `template ${name} reads back as ${readBack?.imageRef ?? 'missing'}, expected ${desiredImage}`,
    );
  }
  return { kind: action.kind === 'create' ? 'created' : 'updated', template: readBack };
}
