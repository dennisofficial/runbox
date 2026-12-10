import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createWebhookVerifier } from '../src/github/app';
import { receiveWebhook, type WebhookHandlers } from '../src/service/webhook';

const SECRET = 'whsec_test_secret';

const sign = (body: string): string =>
  `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

const delivery = (action: string, job: Record<string, unknown> = {}) =>
  JSON.stringify({
    action,
    installation: { id: 7 },
    repository: { name: 'widgets', private: true, owner: { login: 'acme' } },
    workflow_job: {
      id: 42,
      run_id: 900,
      labels: ['self-hosted', 'runbox'],
      status: action,
      runner_name: null,
      head_repository: { full_name: 'acme/widgets' },
      ...job,
    },
  });

const setup = () => {
  const calls: string[] = [];
  const scheduled: Array<() => Promise<void>> = [];
  const never = new Promise<never>(() => {});
  const handlers: WebhookHandlers = {
    verify: createWebhookVerifier(SECRET),
    // The work never settles: the response must not wait for it.
    queued: async (event) => {
      calls.push(`queued ${event.job.id} ${event.repo} fork-head=${event.headRepoFullName}`);
      return never;
    },
    inProgress: async (event) => {
      calls.push(`in_progress ${event.jobId} ${event.runnerName}`);
      return never;
    },
    completed: async (event) => {
      calls.push(`completed ${event.installationId} ${event.runnerName}`);
      return never;
    },
    runAfterResponse: (task) => {
      scheduled.push(task);
    },
  };
  return { calls, scheduled, handlers };
};

const request = (body: string, event = 'workflow_job', signature = sign(body)) => ({
  headers: { 'x-hub-signature-256': signature, 'x-github-event': event },
  rawBody: body,
});

describe('receiveWebhook', () => {
  test('answers a queued delivery at once and starts the work after the response', async () => {
    const { calls, scheduled, handlers } = setup();
    const response = await receiveWebhook(handlers, request(delivery('queued')));

    expect(response).toEqual({ status: 202, body: { accepted: 'queued', job: 42 } });
    expect(calls).toEqual([]);
    expect(scheduled).toHaveLength(1);

    void scheduled[0]?.();
    expect(calls).toEqual(['queued 42 acme/widgets fork-head=acme/widgets']);
  });

  test('hands in_progress and completed to their handlers after the response', async () => {
    const { calls, scheduled, handlers } = setup();
    await receiveWebhook(handlers, request(delivery('in_progress', { runner_name: 'runbox-41' })));
    await receiveWebhook(handlers, request(delivery('completed', { runner_name: 'runbox-41' })));

    for (const task of scheduled) void task();
    expect(calls).toEqual(['in_progress 42 runbox-41', 'completed 7 runbox-41']);
  });

  test('rejects a bad signature and schedules nothing', async () => {
    const { scheduled, handlers } = setup();
    const response = await receiveWebhook(
      handlers,
      request(delivery('queued'), 'workflow_job', sign('other')),
    );
    expect(response.status).toBe(401);
    expect(scheduled).toEqual([]);
  });

  test('ignores other events and other actions without scheduling work', async () => {
    const { scheduled, handlers } = setup();
    expect(await receiveWebhook(handlers, request('{}', 'ping'))).toEqual({
      status: 200,
      body: { ignored: 'ping' },
    });
    expect(await receiveWebhook(handlers, request(delivery('waiting')))).toEqual({
      status: 200,
      body: { ignored: 'waiting' },
    });
    expect(scheduled).toEqual([]);
  });

  test('rejects an invalid payload', async () => {
    const { scheduled, handlers } = setup();
    const response = await receiveWebhook(handlers, request(JSON.stringify({ action: 'queued' })));
    expect(response.status).toBe(400);
    expect(scheduled).toEqual([]);
  });

  test('a failing handler is logged, not thrown, after the response', async () => {
    const { scheduled, handlers } = setup();
    handlers.queued = async () => {
      throw new Error('agent37 down');
    };
    await receiveWebhook(handlers, request(delivery('queued')));
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.join(' '));
    };
    try {
      await scheduled[0]?.();
    } finally {
      console.error = original;
    }
    expect(String(errors[0])).toContain('agent37 down');
  });
});
