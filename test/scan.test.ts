import { describe, expect, test } from 'bun:test';
import { decideScan } from '../src/core/scan';

const MINUTE = 60_000;
const NOW = 1_800_000_000_000;

describe('decideScan', () => {
  test('runs a full scan when no full scan has run in this process', () => {
    expect(
      decideScan({
        active: ['acme/widgets'],
        lastFullScanAt: null,
        now: NOW,
        fullIntervalMs: 15 * MINUTE,
      }),
    ).toEqual({ full: true });
  });

  test('runs a full scan once the interval has elapsed, even with active repos', () => {
    expect(
      decideScan({
        active: ['acme/widgets'],
        lastFullScanAt: NOW - 15 * MINUTE,
        now: NOW,
        fullIntervalMs: 15 * MINUTE,
      }),
    ).toEqual({ full: true });
  });

  test('scans only the active repos inside the interval', () => {
    expect(
      decideScan({
        active: ['acme/widgets', 'acme/api'],
        lastFullScanAt: NOW - MINUTE,
        now: NOW,
        fullIntervalMs: 15 * MINUTE,
      }),
    ).toEqual({ full: false, repos: ['acme/widgets', 'acme/api'] });
  });

  test('scans nothing inside the interval when no repo is active', () => {
    expect(
      decideScan({
        active: [],
        lastFullScanAt: NOW - MINUTE,
        now: NOW,
        fullIntervalMs: 15 * MINUTE,
      }),
    ).toEqual({ full: false, repos: [] });
  });
});
