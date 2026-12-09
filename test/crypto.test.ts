import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { decrypt, encrypt, parseEncryptionKey } from '../src/core/crypto';

describe('crypto', () => {
  const key = randomBytes(32);

  test('round trips a secret', () => {
    const ciphertext = encrypt('sk_live_abc123', key);
    expect(ciphertext.startsWith('v1:')).toBe(true);
    expect(ciphertext).not.toContain('sk_live_abc123');
    expect(decrypt(ciphertext, key)).toBe('sk_live_abc123');
  });

  test('uses a fresh nonce per call', () => {
    expect(encrypt('same', key)).not.toBe(encrypt('same', key));
  });

  test('rejects a tampered ciphertext', () => {
    const ciphertext = encrypt('secret', key);
    const parts = ciphertext.split(':');
    const tampered = [parts[0], parts[1], parts[2], Buffer.from('other').toString('base64')].join(
      ':',
    );
    expect(() => decrypt(tampered, key)).toThrow();
  });

  test('rejects a different key', () => {
    const ciphertext = encrypt('secret', key);
    expect(() => decrypt(ciphertext, randomBytes(32))).toThrow();
  });

  test('rejects a foreign payload shape', () => {
    expect(() => decrypt('not-a-payload', key)).toThrow('v1');
  });

  test('parses a base64 32-byte key and rejects other lengths', () => {
    expect(parseEncryptionKey(randomBytes(32).toString('base64')).length).toBe(32);
    expect(() => parseEncryptionKey(randomBytes(16).toString('base64'))).toThrow();
    expect(() => parseEncryptionKey('')).toThrow();
  });
});
