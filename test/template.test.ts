import { describe, expect, test } from 'bun:test';
import type { Agent37Port, Agent37Template } from '../src/agent37/client';
import { decideTemplate } from '../src/core/template';
import { ensureTemplate } from '../src/service/ensure-template';

const desired = 'ghcr.io/acme/img@sha256:aaa';

describe('decideTemplate', () => {
  test('creates when the template is missing', () => {
    expect(decideTemplate({ current: { exists: false }, desiredImage: desired })).toEqual({
      kind: 'create',
      imageRef: desired,
    });
  });

  test('updates when the image differs', () => {
    expect(
      decideTemplate({
        current: { exists: true, imageRef: 'ghcr.io/acme/img@sha256:old' },
        desiredImage: desired,
      }),
    ).toEqual({ kind: 'update', imageRef: desired });
  });

  test('does nothing when the image already matches', () => {
    expect(
      decideTemplate({ current: { exists: true, imageRef: desired }, desiredImage: desired }),
    ).toEqual({ kind: 'none' });
  });
});

type FakeTemplates = {
  stored: Agent37Template | null;
  created: string[];
  updated: string[];
};

const fakeClient = (
  initial: Agent37Template | null,
): { client: Agent37Port; state: FakeTemplates } => {
  const state: FakeTemplates = { stored: initial, created: [], updated: [] };
  const client: Agent37Port = {
    async getTemplate() {
      return state.stored;
    },
    async createTemplate({ name, imageRef }) {
      state.created.push(imageRef);
      const template = { name, revision: 1, imageRef };
      state.stored = template;
      return template;
    },
    async updateTemplate({ name, imageRef }) {
      state.updated.push(imageRef);
      const template = { name, revision: 2, imageRef };
      state.stored = template;
      return template;
    },
    async createVm() {
      throw new Error('not used');
    },
    async exec() {
      throw new Error('not used');
    },
    async deleteVm() {
      throw new Error('not used');
    },
    async startVm() {
      throw new Error('not used');
    },
    async stopVm() {
      throw new Error('not used');
    },
    async updateMetadata() {
      throw new Error('not used');
    },
    async listVms() {
      return [];
    },
  };
  return { client, state };
};

describe('ensureTemplate', () => {
  test('creates the template when absent and reads it back', async () => {
    const { client, state } = fakeClient(null);
    const result = await ensureTemplate(client, 'runbox-ubuntu', desired);
    expect(result.kind).toBe('created');
    expect(state.created).toEqual([desired]);
    expect(result.template.imageRef).toBe(desired);
  });

  test('updates the template when the image differs', async () => {
    const { client, state } = fakeClient({
      name: 'runbox-ubuntu',
      revision: 1,
      imageRef: 'ghcr.io/acme/img@sha256:old',
    });
    const result = await ensureTemplate(client, 'runbox-ubuntu', desired);
    expect(result.kind).toBe('updated');
    expect(state.updated).toEqual([desired]);
    expect(result.template.imageRef).toBe(desired);
  });

  test('leaves an up-to-date template alone', async () => {
    const { client, state } = fakeClient({ name: 'runbox-ubuntu', revision: 3, imageRef: desired });
    const result = await ensureTemplate(client, 'runbox-ubuntu', desired);
    expect(result.kind).toBe('unchanged');
    expect(state.created).toHaveLength(0);
    expect(state.updated).toHaveLength(0);
  });
});
