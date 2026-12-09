import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createWebhookVerifier } from '../src/github/app';

const SECRET = 'whsec_test_secret';
const BODY = JSON.stringify({ action: 'queued', workflow_job: { id: 1 } });

const sign = (body: string): string =>
  `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

describe('webhook signature', () => {
  const verify = createWebhookVerifier(SECRET);

  test('accepts a valid signature and parses the payload', async () => {
    const result = await verify({
      headers: { 'x-hub-signature-256': sign(BODY), 'x-github-event': 'workflow_job' },
      rawBody: BODY,
    });
    expect(result).toEqual({ name: 'workflow_job', payload: JSON.parse(BODY) });
  });

  test('rejects a wrong signature', async () => {
    const result = await verify({
      headers: { 'x-hub-signature-256': sign('other body'), 'x-github-event': 'workflow_job' },
      rawBody: BODY,
    });
    expect(result).toBeNull();
  });

  test('rejects a signature made with another secret', async () => {
    const otherSignature = `sha256=${createHmac('sha256', 'another').update(BODY).digest('hex')}`;
    const result = await verify({
      headers: { 'x-hub-signature-256': otherSignature, 'x-github-event': 'workflow_job' },
      rawBody: BODY,
    });
    expect(result).toBeNull();
  });

  test('rejects a request with no signature header', async () => {
    expect(
      await verify({ headers: { 'x-github-event': 'workflow_job' }, rawBody: BODY }),
    ).toBeNull();
  });

  test('rejects a request with a body changed after signing', async () => {
    const result = await verify({
      headers: { 'x-hub-signature-256': sign(BODY), 'x-github-event': 'workflow_job' },
      rawBody: `${BODY} `,
    });
    expect(result).toBeNull();
  });
});
