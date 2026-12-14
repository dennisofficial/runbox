import { describe, expect, test } from 'bun:test';
import {
  createRateLimitGate,
  type GithubRequester,
  guardRequest,
  rateLimitResetMs,
} from '../src/github/app';

/** A fake octokit whose request either returns or throws a scripted error. */
const failingRequester = (error: unknown): GithubRequester & { calls: number } => {
  const state = {
    calls: 0,
    async request(): Promise<{ data: unknown }> {
      state.calls += 1;
      throw error;
    },
  };
  return state;
};

const rateError = (status: number, headers: Record<string, string>, message = 'API rate limit') =>
  Object.assign(new Error(message), { status, response: { headers } });

describe('rateLimitResetMs', () => {
  const now = 1_800_000_000_000;

  test('reads x-ratelimit-reset (epoch seconds) from a 403 with remaining 0', () => {
    const resetSec = Math.floor(now / 1000) + 600;
    const error = rateError(403, {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(resetSec),
    });
    expect(rateLimitResetMs(error, now)).toBe(resetSec * 1000);
  });

  test('reads retry-after (seconds) from a 429', () => {
    const error = rateError(429, { 'retry-after': '120' });
    expect(rateLimitResetMs(error, now)).toBe(now + 120_000);
  });

  test('returns null for a permission 403 that is not rate limiting', () => {
    const error = rateError(403, { 'x-ratelimit-remaining': '4999' }, 'Resource not accessible');
    expect(rateLimitResetMs(error, now)).toBeNull();
  });

  test('returns null for a non-403/429 status', () => {
    expect(rateLimitResetMs(rateError(500, {}), now)).toBeNull();
    expect(rateLimitResetMs(new Error('boom'), now)).toBeNull();
  });
});

describe('guardRequest', () => {
  test('observes a rate-limit error, then fails fast without calling GitHub until reset', async () => {
    const now = 1_800_000_000_000;
    const resetSec = Math.floor(now / 1000) + 600;
    const inner = failingRequester(
      rateError(403, {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(resetSec),
      }),
    );
    let clock = now;
    const gate = createRateLimitGate();
    const guarded = guardRequest(inner, gate, () => clock);

    // The first call reaches GitHub, fails, and arms the gate.
    await expect(guarded.request('GET /x')).rejects.toThrow();
    expect(inner.calls).toBe(1);

    // A second call within the window is refused locally: no GitHub call.
    await expect(guarded.request('GET /x')).rejects.toThrow();
    expect(inner.calls).toBe(1);

    // Past the reset the gate reopens and the call reaches GitHub again.
    clock = resetSec * 1000 + 1;
    await expect(guarded.request('GET /x')).rejects.toThrow();
    expect(inner.calls).toBe(2);
  });

  test('passes a non-rate-limit error through without arming the gate', async () => {
    const inner = failingRequester(rateError(404, {}, 'Not Found'));
    const gate = createRateLimitGate();
    const guarded = guardRequest(inner, gate, () => Date.now());

    await expect(guarded.request('GET /x')).rejects.toThrow('Not Found');
    await expect(guarded.request('GET /x')).rejects.toThrow('Not Found');
    expect(inner.calls).toBe(2);
  });
});
