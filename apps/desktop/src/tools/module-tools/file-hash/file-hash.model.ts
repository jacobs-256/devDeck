/**
 * Pure helpers for the File HASH tool.
 *
 * The heavy lifting (streaming hashing, HMAC, footer handling) lives in the
 * Rust host (`file_hash.rs` / `hash.rs`); this module only holds the algorithm
 * table, input parsing, and display formatting so both the UI and the tests
 * share one definition.
 */

export type HashAlgorithmId = 'md5' | 'sha1' | 'sha256' | 'sha512';

export interface HashAlgorithmInfo {
  id: HashAlgorithmId;
  /** Display label; also accepted by the host parser. */
  label: string;
  /** HMAC block size in bytes (RFC 2104). */
  blockBytes: number;
  /** Digest length in bytes. */
  digestBytes: number;
  /** Keyed mode (HMAC) is offered. MD5 HMAC is legacy-only, so it is hidden. */
  keyed: boolean;
  /** Recommended for new signatures. */
  recommended: boolean;
}

export const HASH_ALGORITHMS: HashAlgorithmInfo[] = [
  { id: 'md5', label: 'MD5', blockBytes: 64, digestBytes: 16, keyed: false, recommended: false },
  {
    id: 'sha1',
    label: 'SHA-1',
    blockBytes: 64,
    digestBytes: 20,
    keyed: true,
    recommended: false,
  },
  {
    id: 'sha256',
    label: 'SHA-256',
    blockBytes: 64,
    digestBytes: 32,
    keyed: true,
    recommended: true,
  },
  {
    id: 'sha512',
    label: 'SHA-512',
    blockBytes: 128,
    digestBytes: 64,
    keyed: true,
    recommended: false,
  },
];

export function algorithmInfo(id: string): HashAlgorithmInfo | undefined {
  return HASH_ALGORITHMS.find((entry) => entry.id === id);
}

/** Output rendering of the signature. */
export type SignatureFormat = 'hex' | 'hash' | 'block';

export const SIGNATURE_FORMATS: Array<{
  id: SignatureFormat;
  /** Whether the format works for any digest length. */
  live: boolean;
}> = [
  { id: 'hex', live: true },
  // HASH-… is anchored on SHA-256 by the host and rejected for other digests.
  { id: 'hash', live: false },
  { id: 'block', live: true },
];

/** Key input modes offered in the signature panel. */
export type KeyMode = 'text' | 'hex' | 'random';

/** Random key sizes in bytes for the generator. */
export const RANDOM_KEY_BYTES = [16, 24, 32, 64] as const;

export const MAX_CHUNK_BYTES = 1024 * 1024 * 1024;
const READ_UNIT_BYTES = 1024;

/** Units offered by the chunk-size picker (1024-based, like file sizes above). */
export type ByteUnit = 'B' | 'KB' | 'MB' | 'GB';

export const BYTE_UNITS: ByteUnit[] = ['B', 'KB', 'MB', 'GB'];

const BYTE_FACTORS: Record<ByteUnit, number> = {
  B: 1,
  KB: READ_UNIT_BYTES,
  MB: READ_UNIT_BYTES ** 2,
  GB: READ_UNIT_BYTES ** 3,
};

/** A chunk size as typed in the UI: an amount plus a unit. */
export interface ChunkSizeInput {
  amount: string;
  unit: ByteUnit;
}

/** Larger units cannot express sizes above the 1 GiB cap. */
export function unitAllowed(unit: ByteUnit): boolean {
  return BYTE_FACTORS[unit] <= MAX_CHUNK_BYTES;
}

/** Convert the picker's amount + unit into bytes; `undefined` when unusable. */
export function chunkBytesFromInput(input: ChunkSizeInput): number | undefined {
  const amount = Number.parseFloat(input.amount.trim().replace(/[,，\s]/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const bytes = Math.floor(amount * BYTE_FACTORS[input.unit]);
  if (!Number.isFinite(bytes) || bytes < 1 || bytes > MAX_CHUNK_BYTES) return undefined;
  return bytes;
}

/** Split a byte count into the largest pickable unit (64 KB, 4 MB, …). */
export function chunkInputFromBytes(bytes: number): ChunkSizeInput {
  const safe = Math.max(1, Math.floor(bytes));
  const unit =
    safe >= BYTE_FACTORS.GB ? 'GB' : safe >= BYTE_FACTORS.MB ? 'MB' : safe >= BYTE_FACTORS.KB ? 'KB' : 'B';
  const factor = BYTE_FACTORS[unit];
  const amount =
    safe % factor === 0 ? String(safe / factor) : (safe / factor).toFixed(2).replace(/\.?0+$/, '');
  return { amount, unit };
}

export const DEFAULT_CHUNK_INPUT: ChunkSizeInput = { amount: '64', unit: 'KB' };

export type KeyParseResult = { ok: true; bytes: Uint8Array } | { ok: false; error: string };

/** Normalize a key typed by the user into raw bytes. */
export function parseKey(mode: KeyMode, value: string): KeyParseResult {
  if (mode === 'random') return { ok: false, error: 'key-mode-random' };
  if (mode === 'hex') {
    const compact = value.replace(/[\s:-]/g, '');
    if (!compact) return { ok: false, error: 'key-empty' };
    if (!/^[0-9a-fA-F]+$/.test(compact) || compact.length % 2 !== 0) {
      return { ok: false, error: 'key-invalid-hex' };
    }
    const bytes = new Uint8Array(compact.length / 2);
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Number.parseInt(compact.slice(index * 2, index * 2 + 2), 16);
    }
    return { ok: true, bytes };
  }
  if (!value) return { ok: false, error: 'key-empty' };
  return { ok: true, bytes: new TextEncoder().encode(value) };
}

/** Cryptographically random key bytes, rendered as hex. */
export function randomKeyHex(bytes: number): string {
  const buffer = new Uint8Array(Math.max(1, bytes));
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Accept either a plain byte count (`1048576`) or an IEC/SI value with a unit
 * (`64 KB`, `2 MiB`, `1.5MB`). Returns bytes, or `undefined` when unusable.
 */
export function parseChunkSize(value: string): number | undefined {
  const text = value.trim().replace(/[,，]/g, '');
  if (!text) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]*)$/.exec(text);
  const digits = match?.[1];
  if (digits === undefined) return undefined;
  const amount = Number.parseFloat(digits);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const unit = (match?.[2] ?? '').toLowerCase();
  const factors: Record<string, number> = {
    '': 1,
    b: 1,
    k: READ_UNIT_BYTES,
    kb: READ_UNIT_BYTES,
    kib: READ_UNIT_BYTES,
    m: READ_UNIT_BYTES ** 2,
    mb: READ_UNIT_BYTES ** 2,
    mib: READ_UNIT_BYTES ** 2,
    g: READ_UNIT_BYTES ** 3,
    gb: READ_UNIT_BYTES ** 3,
    gib: READ_UNIT_BYTES ** 3,
  };
  const factor = factors[unit] as number | undefined;
  if (factor === undefined) return undefined;
  const bytes = Math.floor(amount * factor);
  if (bytes < 1 || bytes > MAX_CHUNK_BYTES) return undefined;
  return bytes;
}

/** Human readable byte count with both SI and mantissa-only forms. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < READ_UNIT_BYTES) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes / READ_UNIT_BYTES;
  let unitIndex = 0;
  while (value >= READ_UNIT_BYTES && unitIndex < units.length - 1) {
    value /= READ_UNIT_BYTES;
    unitIndex += 1;
  }
  const fixed = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2);
  const trimmed = fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
  return `${trimmed} ${units[unitIndex]}`;
}

/** Compact digest preview (`ba7816bf…015ad`). */
export function shortenHash(hash: string, head = 12, tail = 8): string {
  if (hash.length <= head + tail + 1) return hash;
  return `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

/** Suffix used for a copy carrying an in-file footer. */
export const FOOTER_SUFFIX = '.signed';

export function signedFileName(name: string): string {
  if (!name || name.endsWith(FOOTER_SUFFIX)) return name || 'signed';
  return `${name}${FOOTER_SUFFIX}`;
}

/** Lowercase hex digest or `null` when the text is not a full digest. */
export function normalizeHashInput(value: string): string | null {
  const compact = value.replace(/[\s:-]/g, '').toLowerCase();
  if (!compact || !/^[0-9a-f]+$/.test(compact) || compact.length % 2 !== 0) return null;
  return compact;
}

/** Whether the file is small enough to split into per-chunk hashes. */
export function chunkCount(size: number, chunkBytes: number): number {
  if (size <= 0 || chunkBytes <= 0) return 1;
  return Math.ceil(size / chunkBytes);
}
