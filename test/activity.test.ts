import { describe, expect, test } from 'bun:test';
import { ACTIVITY_WINDOW_MS, ActivityWindow } from '../src/service/activity';

const NOW = 1_800_000_000_000;

describe('ActivityWindow', () => {
  test('reports a repo noted for its installation inside the window', () => {
    const window = new ActivityWindow();
    window.note(7, 'acme/widgets', NOW);
    expect(window.repos(7, NOW)).toEqual(['acme/widgets']);
  });

  test('separates installations', () => {
    const window = new ActivityWindow();
    window.note(7, 'acme/widgets', NOW);
    window.note(8, 'acme/api', NOW);
    expect(window.repos(7, NOW)).toEqual(['acme/widgets']);
    expect(window.repos(8, NOW)).toEqual(['acme/api']);
  });

  test('drops a repo once its last webhook is older than the window', () => {
    const window = new ActivityWindow();
    window.note(7, 'acme/widgets', NOW);
    expect(window.repos(7, NOW + ACTIVITY_WINDOW_MS + 1)).toEqual([]);
  });

  test('keeps one entry per repo no matter how many webhooks it sends', () => {
    const window = new ActivityWindow();
    window.note(7, 'acme/widgets', NOW);
    window.note(7, 'acme/widgets', NOW + 1_000);
    expect(window.repos(7, NOW + 2_000)).toEqual(['acme/widgets']);
  });
});
