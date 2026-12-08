import { describe, expect, it } from 'vitest';
import {
  BYTE_UNITS,
  DEFAULT_CHUNK_INPUT,
  MAX_CHUNK_BYTES,
  algorithmInfo,
  chunkBytesFromInput,
  chunkInputFromBytes,
  unitAllowed,
  chunkCount,
  formatBytes,
  normalizeHashInput,
  parseChunkSize,
  parseKey,
  randomKeyHex,
  shortenHash,
  signedFileName,
  SIGNATURE_FORMATS,
} from './file-hash.model';
import en from '../../../legacy-renderer/components/ModuleTools/FileHash/locales/en';
import zhCN from '../../../legacy-renderer/components/ModuleTools/FileHash/locales/zh-CN';

describe('file hash model', () => {
  it('parses plain byte counts and IEC/SI sizes', () => {
    expect(parseChunkSize('4096')).toBe(4096);
    expect(parseChunkSize('1 KB')).toBe(1024);
    expect(parseChunkSize('64kb')).toBe(64 * 1024);
    expect(parseChunkSize('1.5 MiB')).toBe(1536 * 1024);
    expect(parseChunkSize(' 2,048 ')).toBe(2048);
    expect(parseChunkSize('1 GiB')).toBe(MAX_CHUNK_BYTES);
  });

  it('rejects unusable sizes', () => {
    for (const value of ['', '0', '-5', 'abc', '12 px', '2 GiB', String(MAX_CHUNK_BYTES + 1)]) {
      expect(parseChunkSize(value), value).toBeUndefined();
    }
  });

  it('converts amount + unit picks into bytes', () => {
    expect(chunkBytesFromInput({ amount: '64', unit: 'KB' })).toBe(64 * 1024);
    expect(chunkBytesFromInput({ amount: '4', unit: 'MB' })).toBe(4 * 1024 * 1024);
    expect(chunkBytesFromInput({ amount: '1', unit: 'GB' })).toBe(MAX_CHUNK_BYTES);
    expect(chunkBytesFromInput({ amount: '1.5', unit: 'MB' })).toBe(1536 * 1024);
    expect(chunkBytesFromInput({ amount: '1,024', unit: 'B' })).toBe(1024);
    for (const amount of ['', '0', '-3', 'abc', '2']) {
      expect(chunkBytesFromInput({ amount, unit: amount === '2' ? 'GB' : 'KB' }), amount).toBeUndefined();
    }
    // Only units within the 1 GiB cap are offered.
    expect(BYTE_UNITS.filter(unitAllowed)).toEqual(['B', 'KB', 'MB', 'GB']);
  });

  it('restores a picker value from byte counts', () => {
    expect(chunkInputFromBytes(4 * 1024 * 1024)).toEqual({ amount: '4', unit: 'MB' });
    expect(chunkInputFromBytes(64 * 1024)).toEqual({ amount: '64', unit: 'KB' });
    expect(chunkInputFromBytes(1536 * 1024)).toEqual({ amount: '1.5', unit: 'MB' });
    expect(chunkInputFromBytes(512)).toEqual({ amount: '512', unit: 'B' });
    expect(DEFAULT_CHUNK_INPUT).toEqual({ amount: '64', unit: 'KB' });
    // Round-trips through the picker for a range of sizes.
    for (const bytes of [1, 999, 1024, 65_536, 4_194_304, MAX_CHUNK_BYTES]) {
      expect(chunkBytesFromInput(chunkInputFromBytes(bytes)), String(bytes)).toBe(bytes);
    }
  });

  it('formats byte counts with binary units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(999)).toBe('999 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(64 * 1024)).toBe('64 KB');
    expect(formatBytes(1536 * 1024)).toBe('1.5 MB');
    expect(formatBytes(20 * 1024 * 1024)).toBe('20 MB');
    expect(formatBytes(100 * 1024)).toBe('100 KB');
    expect(formatBytes(10 * 1024)).toBe('10 KB');
  });

  it('validates keys per mode', () => {
    expect(parseKey('hex', 'AA:bb CC')).toEqual({ ok: true, bytes: new Uint8Array([0xaa, 0xbb, 0xcc]) });
    expect(parseKey('hex', 'abc')).toEqual({ ok: false, error: 'key-invalid-hex' });
    expect(parseKey('hex', 'zz')).toEqual({ ok: false, error: 'key-invalid-hex' });
    expect(parseKey('text', '')).toEqual({ ok: false, error: 'key-empty' });
    const text = parseKey('text', '密钥🔑');
    expect(text.ok && text.bytes.length).toBe(new TextEncoder().encode('密钥🔑').length);
    expect(parseKey('random', 'anything')).toEqual({ ok: false, error: 'key-mode-random' });
  });

  it('generates random keys as hex of the requested size', () => {
    const key = randomKeyHex(32);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(randomKeyHex(16)).not.toBe(randomKeyHex(16));
  });

  it('describes the algorithm table', () => {
    expect(algorithmInfo('sha256')?.digestBytes).toBe(32);
    expect(algorithmInfo('md5')?.keyed).toBe(false);
    expect(algorithmInfo('nope')).toBeUndefined();
    // HASH-… formatting is anchored on SHA-256 by the host.
    expect(SIGNATURE_FORMATS.find((entry) => entry.id === 'hash')?.live).toBe(false);
  });

  it('formats signatures and file names for display', () => {
    expect(shortenHash('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')).toBe(
      'ba7816bf8f01…f20015ad',
    );
    expect(shortenHash('abcd')).toBe('abcd');
    expect(signedFileName('report.pdf')).toBe('report.pdf.signed');
    expect(signedFileName('report.pdf.signed')).toBe('report.pdf.signed');
    expect(normalizeHashInput('AA:BB')).toBe('aabb');
    expect(normalizeHashInput('xyz')).toBeNull();
  });

  it('counts chunks like the host does', () => {
    expect(chunkCount(10, 4)).toBe(3);
    expect(chunkCount(8, 4)).toBe(2);
    expect(chunkCount(0, 4)).toBe(1);
  });

  it('keeps both module locales in sync', () => {
    expect(Object.keys(zhCN).sort()).toEqual(Object.keys(en).sort());
    for (const [key, value] of Object.entries(en)) {
      expect(value.length, key).toBeGreaterThan(0);
      expect(zhCN[key as keyof typeof zhCN].length, key).toBeGreaterThan(0);
    }
  });
});
