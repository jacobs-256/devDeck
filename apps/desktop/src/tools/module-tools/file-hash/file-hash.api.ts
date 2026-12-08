import { invoke } from '@tauri-apps/api/core';
import type { HashAlgorithmId, SignatureFormat } from './file-hash.model';

/** Tauri commands backing the File HASH tool (`file_hash.rs`). */

export interface PickedFile {
  path: string;
  name: string;
  size: number;
}

export interface ChunkDigest {
  index: number;
  offset: number;
  length: number;
  hex: string;
}

export interface InspectResult {
  path: string;
  name: string;
  /** Total size on disk. */
  size: number;
  /** Size of the signed content (footer excluded). */
  contentSize: number;
  /** Bytes of appended footer; 0 when there is none. */
  footerBytes: number;
  algorithm: string | null;
  chunkSize: number | null;
  embeddedSignature: string | null;
  signatureText: string | null;
  /** Set when footer framing was found but cannot be used. */
  issue: string | null;
}

export interface SignResult {
  signature: string;
  signatureText: string;
  algorithm: string;
  /** Bytes of content that were signed (a previous footer is excluded). */
  size: number;
  /** 0 for one-shot mode, otherwise the chunk size in bytes. */
  chunkSize: number;
  chunks: number;
  footerBytes: number;
  savePath: string | null;
  /** Signed content came from a file that already had a footer. */
  embedded: boolean;
  preview: ChunkDigest[];
  previewTotal: number;
}

export interface VerifyResult {
  matches: boolean;
  algorithm: string;
  expected: string;
  actual: string;
  size: number;
  chunkSize: number;
  chunks: number;
  embedded: boolean;
  issue: string | null;
  source: 'embedded' | 'manual';
}

/** Native open dialog; `null` when the user cancels. */
export function pickFile(): Promise<PickedFile | null> {
  return invoke<PickedFile | null>('file_hash_pick_file');
}

/** Native save dialog; `null` when the user cancels. */
export function pickSavePath(suggestedName: string): Promise<string | null> {
  return invoke<string | null>('file_hash_pick_save_path', { suggestedName });
}

/** Look for a footer and report how much would be hashed. */
export function inspectFile(path: string): Promise<InspectResult> {
  return invoke<InspectResult>('file_hash_inspect', { path });
}

export function signFile(params: {
  path: string;
  algorithm: HashAlgorithmId;
  key: string;
  chunkSize?: number | null;
  format?: SignatureFormat;
  insertFooter: boolean;
  savePath?: string | null;
}): Promise<SignResult> {
  return invoke<SignResult>('file_hash_sign', {
    path: params.path,
    algorithm: params.algorithm,
    key: params.key,
    chunkSize: params.chunkSize ?? null,
    format: params.format ?? null,
    sourceLen: null,
    insertFooter: params.insertFooter,
    savePath: params.savePath ?? null,
  });
}

export function verifyFile(params: {
  path: string;
  signature?: string | null;
  algorithm?: HashAlgorithmId | null;
  key: string;
  chunkSize?: number | null;
}): Promise<VerifyResult> {
  return invoke<VerifyResult>('file_hash_verify', {
    path: params.path,
    signature: params.signature ?? null,
    algorithm: params.algorithm ?? null,
    key: params.key,
    chunkSize: params.chunkSize ?? null,
  });
}
