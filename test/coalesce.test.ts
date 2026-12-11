import { describe, expect, test } from 'bun:test';
import { coalesce } from '../src/service/coalesce';

const gate = () => {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
};

describe('coalesce', () => {
  test('runs once more after the run in flight, however many calls arrive meanwhile', async () => {
    const once = coalesce<number, number>();
    const first = gate();
    let runs = 0;
    const run = async () => {
      runs += 1;
      if (runs === 1) await first.promise;
      return runs;
    };

    const a = once(7, run);
    const b = once(7, run);
    const c = once(7, run);
    expect(runs).toBe(1);
    first.open();

    expect(await a).toBe(1);
    expect(await b).toBe(2);
    expect(await c).toBe(2);
    expect(runs).toBe(2);
  });

  test('keys run independently', async () => {
    const once = coalesce<number, string>();
    const results = await Promise.all([once(1, async () => 'one'), once(2, async () => 'two')]);
    expect(results).toEqual(['one', 'two']);
  });

  test('a failed run does not block the next one', async () => {
    const once = coalesce<number, string>();
    await expect(
      once(1, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await once(1, async () => 'ok')).toBe('ok');
  });
});
