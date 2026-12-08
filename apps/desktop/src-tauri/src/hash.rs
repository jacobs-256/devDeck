//! Hash engines and streaming/whole-file hashing for the File HASH tool.
//!
//! Two modes:
//!
//! * **one-shot** — the whole file is hashed once, streaming through a fixed
//!   buffer so multi-gigabyte files do not have to fit in memory;
//! * **chunked** — every `size` bytes are hashed separately, the digests are
//!   concatenated, and that concatenation is hashed once more with the same
//!   algorithm.
//!
//! With a key every stage becomes an HMAC (RFC 2104), which turns the plain
//! digest into a keyed "signature". Without a key the plain digest is used.

use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use devdeck_contract::DevDeckError;
use digest::{Digest, FixedOutput, KeyInit, Update};
use hmac::SimpleHmac;
use serde::Serialize;
use sha2::Sha256;

/// Upper bound for a single chunk.
pub const MAX_CHUNK_BYTES: u64 = 1024 * 1024 * 1024;
const READ_BUFFER_BYTES: usize = 256 * 1024;

/// Hash algorithms exposed by the tool.
///
/// Crates: `md-5` (package; imported as `md5` for plain hashing and HMAC-MD5)
/// and `sha-1` (package; imported as `sha1`, avoiding the unrelated 0.11
/// `sha1` crate). Both use the digest 0.10 API also used by `sha2`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum HashAlgorithm {
    Md5,
    Sha1,
    #[default]
    Sha256,
    Sha512,
}

impl HashAlgorithm {
    pub fn label(self) -> &'static str {
        match self {
            Self::Md5 => "MD5",
            Self::Sha1 => "SHA-1",
            Self::Sha256 => "SHA-256",
            Self::Sha512 => "SHA-512",
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Md5 => "md5",
            Self::Sha1 => "sha1",
            Self::Sha256 => "sha256",
            Self::Sha512 => "sha512",
        }
    }

    /// Resolve an id (`sha256`) or a display label (`SHA-256`).
    pub fn parse(value: &str) -> Result<Self, DevDeckError> {
        let normalized = value.trim().to_ascii_lowercase().replace(['-', '_'], "");
        match normalized.as_str() {
            "md5" => Ok(Self::Md5),
            "sha1" => Ok(Self::Sha1),
            "sha256" => Ok(Self::Sha256),
            "sha512" => Ok(Self::Sha512),
            other => Err(DevDeckError::InvalidArgument(format!(
                "unknown hash algorithm '{other}' (use md5, sha1, sha256, or sha512)"
            ))),
        }
    }

    /// One-shot digest of `bytes`.
    pub fn digest(self, bytes: &[u8]) -> Vec<u8> {
        match self {
            Self::Md5 => md5::Md5::digest(bytes).to_vec(),
            Self::Sha1 => sha1::Sha1::digest(bytes).to_vec(),
            Self::Sha256 => sha2::Sha256::digest(bytes).to_vec(),
            Self::Sha512 => sha2::Sha512::digest(bytes).to_vec(),
        }
    }

    /// Fresh incremental state, keyed (HMAC) or plain.
    pub fn new_state(self, key: &[u8]) -> HashState {
        macro_rules! pick {
            ($plain:ty) => {
                if key.is_empty() {
                    HashState::Plain(Box::new(<$plain>::new()))
                } else {
                    // `SimpleHmac` accepts keys longer than the block size.
                    HashState::Keyed(Box::new(
                        <SimpleHmac<$plain> as KeyInit>::new_from_slice(key)
                            .expect("HMAC accepts keys of any length"),
                    ))
                }
            };
        }
        match self {
            Self::Md5 => pick!(md5::Md5),
            Self::Sha1 => pick!(sha1::Sha1),
            Self::Sha256 => pick!(sha2::Sha256),
            Self::Sha512 => pick!(sha2::Sha512),
        }
    }
}

/// Incremental keyed or plain hash state.
pub enum HashState {
    Plain(Box<dyn UpdateOutput>),
    Keyed(Box<dyn UpdateOutput>),
}

/// `Update` + finalize without conflicting `Update` impls.
pub trait UpdateOutput: Send {
    fn update(&mut self, bytes: &[u8]);
    fn output(self: Box<Self>) -> Vec<u8>;
}

mod blanket {
    use super::*;

    impl<T> UpdateOutput for T
    where
        T: digest::OutputSizeUser + Update + FixedOutput + Send + 'static,
    {
        fn update(&mut self, bytes: &[u8]) {
            Update::update(self, bytes);
        }

        fn output(self: Box<Self>) -> Vec<u8> {
            self.finalize_fixed().to_vec()
        }
    }
}

impl HashState {
    pub fn update(&mut self, bytes: &[u8]) {
        match self {
            Self::Plain(state) => state.update(bytes),
            Self::Keyed(state) => state.update(bytes),
        }
    }

    pub fn finish(self) -> Vec<u8> {
        match self {
            Self::Plain(state) => state.output(),
            Self::Keyed(state) => state.output(),
        }
    }
}

/// How file bytes are fed into the hash.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Chunking {
    /// Hash the whole file once.
    #[default]
    Whole,
    /// Hash every `size` bytes, concatenate the digests, hash the result again.
    Chunked { size: u64 },
}

impl Chunking {
    /// `chunk_size` is in bytes; `None`/`0` means one-shot hashing.
    pub fn new(chunk_size: Option<u64>) -> Result<Self, DevDeckError> {
        match chunk_size {
            None | Some(0) => Ok(Self::Whole),
            Some(size) if size > MAX_CHUNK_BYTES => Err(DevDeckError::InvalidArgument(
                "chunk size is larger than 1 GiB".to_string(),
            )),
            Some(size) => Ok(Self::Chunked { size }),
        }
    }

    pub fn chunk_size(&self) -> u64 {
        match self {
            Self::Whole => 0,
            Self::Chunked { size } => *size,
        }
    }
}

/// Progress callback: bytes processed so far.
pub type Progress<'a> = &'a mut dyn FnMut(u64);

/// Number of chunk digests a file of `length` bytes produces.
pub fn chunk_count(length: u64, chunking: &Chunking) -> u64 {
    match chunking {
        Chunking::Whole => 1,
        Chunking::Chunked { size } => length.div_ceil(*size),
    }
}

/// Hash `length` bytes from `reader` in the requested mode.
///
/// Returns `(digest, chunk count)`.
pub fn hash_reader(
    reader: impl Read,
    length: u64,
    algorithm: HashAlgorithm,
    key: &[u8],
    chunking: &Chunking,
    mut progress: Option<Progress<'_>>,
) -> Result<(Vec<u8>, u64), DevDeckError> {
    let mut reader = BufReader::with_capacity(READ_BUFFER_BYTES, reader);
    let mut buffer = vec![0u8; READ_BUFFER_BYTES];
    let mut processed: u64 = 0;

    let digest = match chunking {
        Chunking::Whole => {
            let mut state = algorithm.new_state(key);
            loop {
                let read = reader.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                state.update(&buffer[..read]);
                processed += read as u64;
                if let Some(report) = progress.as_deref_mut() {
                    report(processed);
                }
            }
            state.finish()
        }
        Chunking::Chunked { size } => {
            let chunk = *size as usize;
            let mut joined: Vec<u8> = Vec::new();
            let mut filled = 0usize;
            let mut state = algorithm.new_state(key);
            loop {
                let want = (chunk - filled).min(buffer.len());
                let read = reader.read(&mut buffer[..want])?;
                if read == 0 {
                    break;
                }
                state.update(&buffer[..read]);
                filled += read;
                processed += read as u64;
                if filled == chunk {
                    joined.extend_from_slice(&state.finish());
                    state = algorithm.new_state(key);
                    filled = 0;
                }
                if let Some(report) = progress.as_deref_mut() {
                    report(processed);
                }
            }
            if filled > 0 {
                joined.extend_from_slice(&state.finish());
            }
            // Hash the concatenated digests once more, keyed the same way.
            let mut final_state = algorithm.new_state(key);
            final_state.update(&joined);
            final_state.finish()
        }
    };

    Ok((digest, chunk_count(length, chunking)))
}

/// Hash the first `length` bytes of the file at `path`.
pub fn hash_file_prefix(
    path: &Path,
    length: u64,
    algorithm: HashAlgorithm,
    key: &[u8],
    chunking: &Chunking,
    progress: Option<Progress<'_>>,
) -> Result<(Vec<u8>, u64), DevDeckError> {
    let file = File::open(path).map_err(|err| file_error("open", path, err))?;
    hash_reader(
        file.take(length),
        length,
        algorithm,
        key,
        chunking,
        progress,
    )
}

pub fn file_error(action: &str, path: &Path, err: std::io::Error) -> DevDeckError {
    DevDeckError::InvalidArgument(format!("failed to {action} '{}': {err}", path.display()))
}

/// One chunk digest for the preview grid.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkDigest {
    pub index: u64,
    pub offset: u64,
    pub length: u64,
    pub hex: String,
}

/// First `limit` chunk digests of the file at `path` (plain digests, display only).
pub fn chunk_digests(
    path: &Path,
    algorithm: HashAlgorithm,
    chunk_size: u64,
    limit: usize,
) -> Result<Vec<ChunkDigest>, DevDeckError> {
    let mut file = File::open(path).map_err(|err| file_error("open", path, err))?;
    let mut buffer = vec![0u8; READ_BUFFER_BYTES];
    let mut out = Vec::new();
    let mut offset = 0u64;
    while out.len() < limit {
        let mut collected: Vec<u8> = Vec::with_capacity(READ_BUFFER_BYTES);
        let mut filled = 0u64;
        while filled < chunk_size {
            let want = buffer.len().min((chunk_size - filled) as usize);
            let read = file.read(&mut buffer[..want])?;
            if read == 0 {
                break;
            }
            collected.extend_from_slice(&buffer[..read]);
            filled += read as u64;
        }
        if collected.is_empty() {
            break;
        }
        out.push(ChunkDigest {
            index: out.len() as u64,
            offset,
            length: collected.len() as u64,
            hex: hex(&algorithm.digest(&collected)),
        });
        offset += collected.len() as u64;
    }
    Ok(out)
}

/// Lowercase hex, no separators.
pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Parse compact hex into bytes; `None` when it is not valid hex.
pub fn unhex_compact(value: &str) -> Option<Vec<u8>> {
    let cleaned: String = value
        .chars()
        .filter(|c| !c.is_whitespace() && *c != ':' && *c != '-')
        .collect();
    if !cleaned.len().is_multiple_of(2) || !cleaned.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = Vec::with_capacity(cleaned.len() / 2);
    let bytes = cleaned.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let pair = std::str::from_utf8(&bytes[index..index + 2]).ok()?;
        out.push(u8::from_str_radix(pair, 16).ok()?);
        index += 2;
    }
    Some(out)
}

/// SHA-256 of arbitrary bytes, lowercase hex.
pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn chunked(size: u64) -> Chunking {
        Chunking::new(Some(size)).unwrap()
    }

    #[test]
    fn streaming_hash_matches_one_shot() {
        let data: Vec<u8> = (0..10_000u32).map(|i| (i % 251) as u8).collect();
        for algorithm in [
            HashAlgorithm::Md5,
            HashAlgorithm::Sha1,
            HashAlgorithm::Sha256,
            HashAlgorithm::Sha512,
        ] {
            let (streamed, chunks) = hash_reader(
                Cursor::new(&data),
                data.len() as u64,
                algorithm,
                b"",
                &Chunking::Whole,
                None,
            )
            .unwrap();
            assert_eq!(streamed, algorithm.digest(&data), "{}", algorithm.label());
            assert_eq!(chunks, 1);
        }
    }

    #[test]
    fn known_vectors() {
        assert_eq!(
            hex(&HashAlgorithm::Md5.digest(b"")),
            "d41d8cd98f00b204e9800998ecf8427e"
        );
        assert_eq!(
            hex(&HashAlgorithm::Sha1.digest(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(
            hex(&HashAlgorithm::Sha256.digest(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn chunked_mode_hashes_the_concatenated_digests() {
        let data = b"abcdefghij"; // 10 bytes, 4-byte chunks => 3 chunks
        let (actual, count) = hash_reader(
            Cursor::new(data),
            data.len() as u64,
            HashAlgorithm::Sha256,
            b"",
            &chunked(4),
            None,
        )
        .unwrap();
        assert_eq!(count, 3);
        let mut joined = Vec::new();
        for slice in data.chunks(4) {
            joined.extend_from_slice(&Sha256::digest(slice));
        }
        assert_eq!(actual, Sha256::digest(&joined).to_vec());
    }

    #[test]
    fn keyed_hashing_is_hmac() {
        let data = b"payload";
        let key = b"secret-key";
        let mut mac = <SimpleHmac<Sha256> as KeyInit>::new_from_slice(key).unwrap();
        digest::Mac::update(&mut mac, data);
        let expected = digest::Mac::finalize(mac).into_bytes().to_vec();
        let (actual, _) = hash_reader(
            Cursor::new(data),
            data.len() as u64,
            HashAlgorithm::Sha256,
            key,
            &Chunking::Whole,
            None,
        )
        .unwrap();
        assert_eq!(actual, expected);
    }

    #[test]
    fn long_keys_fall_back_to_simple_hmac() {
        // 200-byte key exceeds the 128-byte block: SimpleHmac must still work.
        let key = vec![7u8; 200];
        let (digest, _) = hash_reader(
            Cursor::new(b"x"),
            1,
            HashAlgorithm::Sha1,
            &key,
            &Chunking::Whole,
            None,
        )
        .unwrap();
        assert_eq!(digest.len(), 20);
    }

    #[test]
    fn chunking_rejects_absurd_sizes() {
        assert_eq!(Chunking::new(None).unwrap(), Chunking::Whole);
        assert_eq!(Chunking::new(Some(0)).unwrap(), Chunking::Whole);
        assert!(Chunking::new(Some(MAX_CHUNK_BYTES + 1)).is_err());
        assert_eq!(chunk_count(10, &chunked(4)), 3);
        assert_eq!(chunk_count(8, &chunked(4)), 2);
        assert_eq!(chunk_count(0, &chunked(4)), 0);
    }

    #[test]
    fn algorithm_parsing_accepts_ids_and_labels() {
        assert_eq!(
            HashAlgorithm::parse("SHA-256").unwrap(),
            HashAlgorithm::Sha256
        );
        assert_eq!(HashAlgorithm::parse("sha1").unwrap(), HashAlgorithm::Sha1);
        assert!(HashAlgorithm::parse("crc32").is_err());
    }
}
