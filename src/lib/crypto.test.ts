import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret } from './crypto.js';

const key = 'a'.repeat(64);

describe('secret encryption', () => {
  it('round-trips', () => {
    const enc = encryptSecret('garmin-api-key', key);
    expect(enc).not.toContain('garmin-api-key');
    expect(decryptSecret(enc, key)).toBe('garmin-api-key');
  });

  it('fails with a tampered payload', () => {
    const [iv, tag, data] = encryptSecret('secret', key).split('.');
    const tampered = [iv, tag, Buffer.from('x' + data).toString('base64url')].join('.');
    expect(() => decryptSecret(tampered, key)).toThrow();
  });
});
