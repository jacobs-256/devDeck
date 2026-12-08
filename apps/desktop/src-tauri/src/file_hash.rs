//! File HASH tool: keyed HMAC "signatures" over files, in one-shot or chunked
//! mode, plus verification — including files that carry the signature in a
//! footer.
//!
//! Everything is streaming and local: files are read in buffered chunks, the
//! key only lives in renderer memory (it arrives per call and is never stored),
//! and no byte is uploaded or logged.
//!
//! Signed output is the original file with an appended footer:
//!
//! ```text
//! <original bytes>
//! \0DEVHASH1 {"algorithm":"sha256","signature":"…",…}\0\n\n
//! ```
//!
//! The footer records the algorithm, chunking parameters, original size, and
//! signature, so verification can reproduce the exact computation without the
//! user re-entering any option.

use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;

use devdeck_contract::DevDeckError;
use serde::{Deserialize, Serialize};

use crate::hash::{
    file_error, hash_file_prefix, hash_reader, ChunkDigest, Chunking, HashAlgorithm, Progress,
};

/// Footer version tag; bump only if the framing changes incompatibly.
pub const FOOTER_MAGIC: &[u8] = b"\0DEVHASH1 ";
/// Trailing bytes after the JSON. Never part of the signed content.
pub const FOOTER_END: &[u8] = b"\0\n\n";
/// A real footer is a few hundred bytes; refuse to scan absurd ones.
const MAX_FOOTER_BYTES: usize = 16 * 1024;
/// Files above this size are split before copying (Windows always shrinks the
/// destination on open, so a failed split must not have destroyed the source).
const SPLIT_COPY_BYTES: u64 = 128 * 1024 * 1024;
/// How many chunk digests are returned for the preview grid.
const PREVIEW_CHUNKS: usize = 200;

/// Signature output format.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SignatureFormat {
    /// Lowercase hex.
    #[default]
    Hex,
    /// `HASH-<ALG>:<signature>:<SHA-256 of the signature>` — the digest guards
    /// the signature text itself against paste/truncation damage.
    Hash,
    /// MIME-style `-----BEGIN DEVHASH SIGNATURE-----` block.
    Block,
}

impl SignatureFormat {
    pub fn id(self) -> &'static str {
        match self {
            Self::Hex => "hex",
            Self::Hash => "hash",
            Self::Block => "block",
        }
    }

    #[allow(dead_code)]
    fn parse(value: &str) -> Result<Self, DevDeckError> {
        match value.trim().to_ascii_lowercase().as_str() {
            "" | "hex" | "plain" => Ok(Self::Hex),
            "hash" => Ok(Self::Hash),
            "block" | "pem" => Ok(Self::Block),
            other => Err(DevDeckError::InvalidArgument(format!(
                "unknown signature format '{other}' (use hex, hash, or block)"
            ))),
        }
    }
}

const HASH_FORMAT_LABEL: &str = "HASH-SHA-256";

/// Metadata appended to a signed file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Footer {
    /// Algorithm id (`sha256`).
    pub algorithm: String,
    /// Signature format (`hex`, `hash`, `block`). Informational.
    pub format: String,
    /// Original file size before the footer was appended.
    pub size: u64,
    /// 0 for one-shot hashing, otherwise the chunk size in bytes.
    pub chunk_size: u64,
    /// Number of chunk digests folded into the signature.
    pub chunks: u64,
    /// Lowercase hex signature.
    pub signature: String,
    /// Informational only; never part of the computation.
    pub created: u64,
}

impl Footer {
    pub fn algorithm(&self) -> Result<HashAlgorithm, DevDeckError> {
        HashAlgorithm::parse(&self.algorithm)
    }

    pub fn chunking(&self) -> Result<Chunking, DevDeckError> {
        Chunking::new((self.chunk_size != 0).then_some(self.chunk_size))
    }

    fn is_plausible(&self) -> bool {
        self.signature.len() >= 16
            && self.signature.chars().all(|c| c.is_ascii_hexdigit())
            && self.algorithm().is_ok()
            && self.chunking().is_ok()
    }
}

/// Result of a signing run.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignResult {
    /// Lowercase hex signature; what verification compares.
    pub signature: String,
    /// Signature rendered in the requested output format.
    pub signature_text: String,
    pub algorithm: String,
    pub size: u64,
    pub chunk_size: u64,
    pub chunks: u64,
    /// Bytes appended to the source when `insert_footer` was set.
    pub footer_bytes: u64,
    /// Where the signed copy was written, if a destination was given.
    pub save_path: Option<String>,
    /// Whether the signed content came from an existing file with a footer
    /// (that footer was replaced).
    pub embedded: bool,
    /// Chunk digests for the preview grid (chunked mode only).
    pub preview: Vec<ChunkDigest>,
    /// Total chunk count (the preview is capped).
    pub preview_total: u64,
}

/// Result of a verification run.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyResult {
    pub matches: bool,
    pub algorithm: String,
    /// Signature the file carries or that the user supplied.
    pub expected: String,
    /// Signature recomputed from the file bytes.
    pub actual: String,
    /// Size of the verified content (footer excluded when embedded).
    pub size: u64,
    pub chunk_size: u64,
    pub chunks: u64,
    /// Whether a footer was located and excluded from the computation.
    pub embedded: bool,
    /// Problem found with an embedded footer (set even when `matches` is true
    /// for a footer-less file, e.g. a truncated footer).
    pub issue: Option<String>,
    /// Where the compared signature came from.
    pub source: String,
}

/// What the tail of a candidate file looks like.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FooterScan {
    /// No footer: hash the whole file.
    None { issue: Option<String> },
    /// A usable footer; `footer_len` bytes are excluded.
    Found { footer: Footer, footer_len: u64 },
    /// Framing found but the payload is unusable.
    Malformed {
        footer_len: u64,
        issue: String,
        partial: Option<Footer>,
    },
}

impl FooterScan {
    /// Bytes excluded from the hashed content.
    pub fn excluded(&self) -> Option<u64> {
        match self {
            Self::Found { footer_len, .. } | Self::Malformed { footer_len, .. } => {
                Some(*footer_len)
            }
            Self::None { .. } => None,
        }
    }

    pub fn issue(&self) -> Option<String> {
        match self {
            Self::None { issue } => issue.clone(),
            Self::Malformed { issue, .. } => Some(issue.clone()),
            Self::Found { .. } => None,
        }
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

/// Render a hex digest in the requested format.
pub fn format_signature(
    digest_hex: &str,
    algorithm: HashAlgorithm,
    format: SignatureFormat,
) -> String {
    match format {
        SignatureFormat::Hex => digest_hex.to_string(),
        SignatureFormat::Hash => format!(
            "{HASH_FORMAT_LABEL}:{digest_hex}:{}",
            crate::hash::sha256_hex(digest_hex.as_bytes())
        ),
        SignatureFormat::Block => format!(
            "-----BEGIN DEVHASH SIGNATURE-----\nAlgorithm: {}\n\n{}\n-----END DEVHASH SIGNATURE-----",
            algorithm.label(),
            digest_hex
        ),
    }
}

/// Extract the hex signature from hex, `HASH-` formatted, or block input.
pub fn parse_signature(text: &str) -> Result<String, DevDeckError> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(DevDeckError::InvalidArgument(
            "signature is empty".to_string(),
        ));
    }
    let mut hex_digest: Option<String> = None;
    let mut bare_lines: Vec<String> = Vec::new();
    for line in trimmed.lines() {
        let line = line.trim();
        if line.is_empty()
            || line.starts_with("-----")
            || line.starts_with("Algorithm:")
            || line.starts_with('#')
        {
            continue;
        }
        if let Some(rest) = line.strip_prefix("HASH-") {
            // HASH-<ALG>:<HEX>:<SHA256 of the hex string>
            let parts: Vec<&str> = rest.split(':').collect();
            if parts.len() != 3 {
                return Err(DevDeckError::InvalidArgument(
                    "malformed HASH signature (expected HASH-<ALG>:<HEX>:<DIGEST>)".to_string(),
                ));
            }
            let raw_hex = parts[1].trim();
            match crate::hash::unhex_compact(raw_hex) {
                Some(bytes) => {
                    let expected_hash = crate::hash::sha256_hex(raw_hex.as_bytes());
                    if !expected_hash.eq_ignore_ascii_case(parts[2].trim()) {
                        return Err(DevDeckError::InvalidArgument(
                            "HASH signature integrity check failed (the digest does not match)"
                                .to_string(),
                        ));
                    }
                    hex_digest = Some(hex(&bytes));
                }
                None => {
                    return Err(DevDeckError::InvalidArgument(
                        "HASH signature carries an invalid hex digest".to_string(),
                    ))
                }
            }
            continue;
        }
        bare_lines.push(line.to_string());
    }

    if hex_digest.is_none() && !bare_lines.is_empty() {
        // Join wrapped lines so labels copied by hand still parse.
        let compact: String = bare_lines
            .iter()
            .flat_map(|line| line.chars())
            .filter(|c| !c.is_whitespace() && *c != ':')
            .collect();
        if compact.chars().all(|c| c.is_ascii_hexdigit()) && compact.len().is_multiple_of(2) {
            hex_digest = Some(hex(&unhex(&compact)?));
        } else {
            use base64::Engine;
            for engine in [
                &base64::engine::general_purpose::STANDARD,
                &base64::engine::general_purpose::STANDARD_NO_PAD,
                &base64::engine::general_purpose::URL_SAFE,
                &base64::engine::general_purpose::URL_SAFE_NO_PAD,
            ] {
                if let Ok(bytes) = engine.decode(&compact) {
                    hex_digest = Some(hex(&bytes));
                    break;
                }
            }
        }
    }
    hex_digest.ok_or_else(|| {
        DevDeckError::InvalidArgument(
            "signature is neither hex, Base64, nor HASH- formatted".to_string(),
        )
    })
}

pub use crate::hash::hex;

/// Lowercase hex from mixed-case hex with optional separators.
pub fn unhex(value: &str) -> Result<Vec<u8>, DevDeckError> {
    let cleaned: String = value
        .chars()
        .filter(|c| !c.is_whitespace() && *c != ':' && *c != '-')
        .collect();
    if !cleaned.len().is_multiple_of(2) || !cleaned.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(DevDeckError::InvalidArgument(
            "signature must be hexadecimal".to_string(),
        ));
    }
    Ok((0..cleaned.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&cleaned[index..index + 2], 16).unwrap_or_default())
        .collect())
}

/// Frame a footer as bytes to append.
pub fn encode_footer(footer: &Footer) -> Result<Vec<u8>, DevDeckError> {
    let json = serde_json::to_vec(footer)?;
    let mut out = Vec::with_capacity(json.len() + FOOTER_MAGIC.len() + FOOTER_END.len());
    out.extend_from_slice(FOOTER_MAGIC);
    out.extend_from_slice(&json);
    out.extend_from_slice(FOOTER_END);
    Ok(out)
}

/// Look for a footer in the last 16 KiB of `path`.
pub fn scan_footer(path: &Path) -> Result<FooterScan, DevDeckError> {
    let mut file = File::open(path).map_err(|err| file_error("open", path, err))?;
    let length = file.metadata()?.len();
    let window = length.min(MAX_FOOTER_BYTES as u64) as usize;
    if window < FOOTER_MAGIC.len() + FOOTER_END.len() {
        return Ok(FooterScan::None { issue: None });
    }
    let mut tail = vec![0u8; window];
    file.seek(SeekFrom::Start(length - window as u64))?;
    file.read_exact(&mut tail)?;

    let Some(position) = find_last(&tail, FOOTER_MAGIC) else {
        return Ok(FooterScan::None { issue: None });
    };
    let after_magic = &tail[position + FOOTER_MAGIC.len()..];
    let relative_end = find_last(after_magic, FOOTER_END);
    let Some(end) = relative_end else {
        return Ok(FooterScan::None {
            issue: Some("a footer start marker was found but the footer is truncated".to_string()),
        });
    };
    let footer_len = (tail.len() - position) as u64;
    if end + FOOTER_END.len() != after_magic.len() {
        // Marker bytes appear after the terminator; not a footer we wrote.
        return Ok(FooterScan::None {
            issue: Some(
                "a footer marker was found but it is not at the end of the file".to_string(),
            ),
        });
    }
    match serde_json::from_slice::<Footer>(&after_magic[..end]) {
        Ok(footer) if footer.is_plausible() => Ok(FooterScan::Found { footer, footer_len }),
        Ok(footer) => Ok(FooterScan::Malformed {
            footer_len,
            issue: "the embedded footer has invalid parameters".to_string(),
            partial: Some(footer),
        }),
        Err(err) => Ok(FooterScan::Malformed {
            footer_len,
            issue: format!("the embedded footer is unreadable: {err}"),
            partial: None,
        }),
    }
}

fn find_last(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.len() > haystack.len() {
        return None;
    }
    (0..=haystack.len() - needle.len())
        .rev()
        .find(|&index| haystack[index..index + needle.len()] == *needle)
}

fn map_open(path: &Path, err: std::io::Error) -> DevDeckError {
    match err.kind() {
        std::io::ErrorKind::NotFound => {
            DevDeckError::NotFound(format!("'{}' does not exist", path.display()))
        }
        std::io::ErrorKind::PermissionDenied => DevDeckError::denied(format!(
            "'{}' cannot be read (no permission)",
            path.display()
        )),
        _ => file_error("read", path, err),
    }
}

fn open_source(path: &Path) -> Result<(File, u64), DevDeckError> {
    let file = File::open(path).map_err(|err| map_open(path, err))?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(DevDeckError::InvalidArgument(format!(
            "'{}' is not a regular file",
            path.display()
        )));
    }
    Ok((file, metadata.len()))
}

fn display_path(path: &Path) -> String {
    path.display().to_string()
}

/// Hash `path` (one-shot or chunked) with an optional HMAC key.
pub fn hash_path(
    path: &Path,
    algorithm: HashAlgorithm,
    key: &[u8],
    chunking: &Chunking,
    progress: Option<Progress<'_>>,
) -> Result<(Vec<u8>, u64, u64), DevDeckError> {
    let (file, length) = open_source(path)?;
    let (digest, chunks) = hash_reader(file, length, algorithm, key, chunking, progress)?;
    Ok((digest, chunks, length))
}

/// Sign a file (or a prefix of it), optionally copying it with a footer.
///
/// `source_len` lets callers drop a previously appended footer before signing.
/// When `insert_footer` is set next to `save_path`, the destination receives
/// `[content][footer]`; when the destination is the source, the existing footer
/// (if any) is overwritten in place.
#[allow(clippy::too_many_arguments)]
pub fn sign(
    path: &Path,
    algorithm: HashAlgorithm,
    key: &str,
    chunking: &Chunking,
    format: SignatureFormat,
    source_len: Option<u64>,
    insert_footer: bool,
    save_path: Option<&Path>,
    progress: Option<Progress<'_>>,
) -> Result<SignResult, DevDeckError> {
    let (_, length) = open_source(path)?;
    // A footer this tool appended earlier is not part of the content: re-signing
    // a signed file replaces its footer instead of stacking a new one.
    let existing = scan_footer(path)?.excluded().unwrap_or(0);
    let footer_only = source_len.is_none() && existing > 0;
    let content_len = source_len
        .unwrap_or_else(|| length.saturating_sub(existing))
        .min(length);
    let key_bytes = key.as_bytes();
    let (digest, chunks) =
        hash_file_prefix(path, content_len, algorithm, key_bytes, chunking, progress)?;
    let signature = hex(&digest);
    let render_as = if format == SignatureFormat::Hash {
        SignatureFormat::Hex
    } else {
        format
    };
    let signature_text = format_signature(&signature, algorithm, render_as);
    let mut footer_bytes = 0u64;
    let mut saved = None;

    if insert_footer {
        let footer = Footer {
            algorithm: algorithm.id().to_string(),
            format: format.id().to_string(),
            size: content_len,
            chunk_size: chunking.chunk_size(),
            chunks,
            signature: signature.clone(),
            created: now_secs(),
        };
        let encoded = encode_footer(&footer)?;
        footer_bytes = encoded.len() as u64;
        let destination = save_path.unwrap_or(path);
        if destination == path {
            if footer_only {
                // Same size as the new footer: overwrite in place.
                let mut file = OpenOptions::new()
                    .write(true)
                    .open(path)
                    .map_err(|err| file_error("write", path, err))?;
                file.seek(SeekFrom::Start(content_len))?;
                file.write_all(&encoded)?;
                file.sync_all().ok();
            } else {
                let in_place = copy_with_footer(path, content_len, &encoded)?;
                footer_bytes = in_place;
            }
            saved = Some(display_path(path));
        } else {
            footer_bytes = copy_with_footer_to(path, content_len, &encoded, destination)?;
            saved = Some(display_path(destination));
        }
    } else if let Some(destination) = save_path {
        if destination != path {
            footer_bytes = write_range(path, content_len, destination)?;
            saved = Some(display_path(destination));
        } else {
            footer_bytes = existing;
            saved = Some(display_path(path));
        }
    }

    let preview = if matches!(chunking, Chunking::Chunked { .. }) {
        crate::hash::chunk_digests(path, algorithm, chunking.chunk_size(), PREVIEW_CHUNKS)?
    } else {
        Vec::new()
    };
    let preview_total = if preview.len() == PREVIEW_CHUNKS {
        chunks
    } else {
        preview.len() as u64
    };

    Ok(SignResult {
        signature,
        signature_text,
        algorithm: algorithm.label().to_string(),
        size: content_len,
        chunk_size: chunking.chunk_size(),
        chunks,
        footer_bytes,
        save_path: saved,
        embedded: existing > 0,
        preview,
        preview_total,
    })
}

/// Verify a file, with or without an embedded footer.
///
/// * `signature` set — compare against the user-supplied signature (hex,
///   Base64, `HASH-…`, or block format). An embedded footer only excludes its
///   bytes from the hashed content.
/// * `signature` empty — use the embedded footer's parameters and signature.
///   Files without a footer cannot be verified this way.
pub fn verify(
    path: &Path,
    signature: &str,
    algorithm: Option<HashAlgorithm>,
    key: &str,
    chunking: Option<Chunking>,
    progress: Option<Progress<'_>>,
) -> Result<VerifyResult, DevDeckError> {
    let (_, length) = open_source(path)?;
    let scan = scan_footer(path)?;
    let excluded = scan.excluded().unwrap_or(0);
    let content_len = length.saturating_sub(excluded).min(length);
    let embedded_issue = scan.issue();

    let (expected_hex, algo, mode, chunks_expected, source) = if signature.trim().is_empty() {
        match &scan {
            FooterScan::Found { footer, .. } => (
                footer.signature.to_lowercase(),
                footer.algorithm()?,
                footer.chunking()?,
                Some(footer.chunks),
                "embedded".to_string(),
            ),
            _ => {
                return Err(DevDeckError::InvalidArgument(
                    embedded_issue.clone().unwrap_or_else(|| {
                        "this file has no footer: enter the signature to compare against"
                            .to_string()
                    }),
                ))
            }
        }
    } else {
        (
            parse_signature(signature)?,
            algorithm.unwrap_or_default(),
            chunking.unwrap_or_default(),
            None,
            "manual".to_string(),
        )
    };

    // A footer records the size it signed; if it does not match the content we
    // are about to hash, the file changed after signing.
    let mut issue = embedded_issue;
    if let FooterScan::Found { footer, .. } = &scan {
        if footer.size != content_len && issue.is_none() {
            issue = Some(format!(
                "the footer expects {} bytes but the file holds {}",
                footer.size, content_len
            ));
        }
    }

    let (digest, chunks) =
        hash_file_prefix(path, content_len, algo, key.as_bytes(), &mode, progress)?;
    let actual = hex(&digest);

    Ok(VerifyResult {
        matches: actual == expected_hex,
        algorithm: algo.label().to_string(),
        expected: expected_hex,
        actual,
        size: content_len,
        chunk_size: mode.chunk_size(),
        chunks: chunks_expected.unwrap_or(chunks),
        embedded: excluded > 0,
        issue,
        source,
    })
}

/// Copy `src[..len]` plus `footer` to `dst` and return the footer length.
fn copy_with_footer_to(
    src: &Path,
    len: u64,
    footer: &[u8],
    dst: &Path,
) -> Result<u64, DevDeckError> {
    if dst.exists() && dst.is_dir() {
        return Err(DevDeckError::InvalidArgument(format!(
            "'{}' is a directory",
            dst.display()
        )));
    }
    write_range(src, len, dst)?;
    let mut file = OpenOptions::new()
        .append(true)
        .open(dst)
        .map_err(|err| file_error("write", dst, err))?;
    file.write_all(footer)?;
    file.sync_all().ok();
    Ok(footer.len() as u64)
}

/// Write `[content][footer]` back to `src` itself.
///
/// Opening a file for writing shrinks it first. For typical files the content
/// is buffered in memory, so a failed write cannot lose data. Larger files are
/// first copied to a hidden sibling and atomically renamed into place.
fn copy_with_footer(src: &Path, len: u64, footer: &[u8]) -> Result<u64, DevDeckError> {
    if len <= SPLIT_COPY_BYTES {
        let mut content = Vec::with_capacity(len as usize + footer.len());
        let reader = File::open(src).map_err(|err| map_open(src, err))?;
        reader
            .take(len)
            .read_to_end(&mut content)
            .map_err(|err| file_error("read", src, err))?;
        content.extend_from_slice(footer);
        std::fs::write(src, &content).map_err(|err| file_error("write", src, err))?;
        return Ok(footer.len() as u64);
    }

    let parent = src
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let name = src
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file");
    let temp = parent.join(format!(".{name}.devhash-{}.tmp", std::process::id()));
    let result = copy_with_footer_to(src, len, footer, &temp).and_then(|bytes| {
        std::fs::rename(&temp, src)
            .map_err(|err| file_error("replace", src, err))
            .map(|()| bytes)
    });
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

/// Copy exactly `len` bytes of `src` into `dst`.
fn write_range(src: &Path, len: u64, dst: &Path) -> Result<u64, DevDeckError> {
    let reader = File::open(src).map_err(|err| map_open(src, err))?;
    let mut writer =
        BufWriter::new(File::create(dst).map_err(|err| file_error("create", dst, err))?);
    let copied = std::io::copy(&mut reader.take(len), &mut writer)?;
    writer.flush()?;
    Ok(copied)
}

/// Native open/save dialogs plus the Tauri commands the renderer calls.
pub mod commands {
    use std::path::PathBuf;

    use devdeck_contract::DevDeckError;
    use serde::Serialize;
    use tauri::AppHandle;
    use tauri_plugin_dialog::DialogExt;

    use super::{hash_path, sign, verify, Chunking, HashAlgorithm, SignatureFormat};

    /// A file chosen in the native open dialog.
    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct PickedFile {
        pub path: String,
        pub name: String,
        pub size: u64,
    }

    async fn pick_file(app: AppHandle, title: String) -> Result<Option<PathBuf>, DevDeckError> {
        tauri::async_runtime::spawn_blocking(move || {
            app.dialog()
                .file()
                .set_title(title)
                .blocking_pick_file()
                .and_then(|file| file.into_path().ok())
        })
        .await
        .map_err(|err| DevDeckError::Internal(format!("file dialog failed: {err}")))
    }

    fn describe(path: PathBuf) -> Result<PickedFile, DevDeckError> {
        let metadata = std::fs::metadata(&path).map_err(|err| {
            DevDeckError::InvalidArgument(format!("failed to inspect '{}': {err}", path.display()))
        })?;
        Ok(PickedFile {
            path: path.display().to_string(),
            name: path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("file")
                .to_string(),
            size: metadata.len(),
        })
    }

    /// Show the native open dialog; `Ok(None)` when the user cancels.
    #[tauri::command]
    pub async fn file_hash_pick_file(app: AppHandle) -> Result<Option<PickedFile>, DevDeckError> {
        match pick_file(app, "Select a file to hash".to_string()).await? {
            Some(path) => describe(path).map(Some),
            None => Ok(None),
        }
    }

    /// Show the native save dialog; `Ok(None)` when the user cancels.
    #[tauri::command]
    pub async fn file_hash_pick_save_path(
        app: AppHandle,
        suggested_name: String,
    ) -> Result<Option<String>, DevDeckError> {
        let path = tauri::async_runtime::spawn_blocking(move || {
            app.dialog()
                .file()
                .set_title("Save signed file".to_string())
                .set_file_name(suggested_name)
                .blocking_save_file()
                .and_then(|file| file.into_path().ok())
        })
        .await
        .map_err(|err| DevDeckError::Internal(format!("file dialog failed: {err}")))?;
        Ok(path.map(|path| path.display().to_string()))
    }

    /// Inspect a candidate file: does it carry a usable footer, and how many
    /// bytes would be hashed? Also returns the footer metadata (never the key).
    #[tauri::command]
    pub async fn file_hash_inspect(path: String) -> Result<super::InspectResult, DevDeckError> {
        tauri::async_runtime::spawn_blocking(move || {
            let path = PathBuf::from(path);
            let metadata = std::fs::metadata(&path).map_err(|err| {
                DevDeckError::InvalidArgument(format!(
                    "failed to inspect '{}': {err}",
                    path.display()
                ))
            })?;
            let scan = super::scan_footer(&path)?;
            let excluded = scan.excluded().unwrap_or(0);
            Ok(super::InspectResult {
                path: path.display().to_string(),
                name: path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("file")
                    .to_string(),
                size: metadata.len(),
                content_size: metadata.len().saturating_sub(excluded),
                footer_bytes: excluded,
                algorithm: match &scan {
                    super::FooterScan::Found { footer, .. } => Some(footer.algorithm.clone()),
                    _ => None,
                },
                chunk_size: match &scan {
                    super::FooterScan::Found { footer, .. } => Some(footer.chunk_size),
                    _ => None,
                },
                embedded_signature: match &scan {
                    super::FooterScan::Found { footer, .. } => Some(footer.signature.clone()),
                    _ => None,
                },
                signature_text: match &scan {
                    super::FooterScan::Found { footer, .. } => Some(super::format_signature(
                        &footer.signature,
                        footer.algorithm().unwrap_or_default(),
                        super::SignatureFormat::Hex,
                    )),
                    _ => None,
                },
                issue: scan.issue(),
            })
        })
        .await
        .map_err(|err| DevDeckError::Internal(format!("inspection task failed: {err}")))?
    }

    /// SHA-256 of a file (used to confirm an in-place rewrite).
    #[tauri::command]
    pub async fn file_hash_digest(
        path: String,
        algorithm: Option<String>,
        key: Option<String>,
        chunk_size: Option<u64>,
    ) -> Result<super::HashSummary, DevDeckError> {
        tauri::async_runtime::spawn_blocking(move || {
            let algorithm = match algorithm {
                Some(value) => HashAlgorithm::parse(&value)?,
                None => HashAlgorithm::default(),
            };
            let chunking = Chunking::new(chunk_size)?;
            let key = key.unwrap_or_default();
            let (digest, chunks, size) = hash_path(
                PathBuf::from(path).as_path(),
                algorithm,
                key.as_bytes(),
                &chunking,
                None,
            )?;
            Ok(super::HashSummary {
                signature: super::hex(&digest),
                algorithm: algorithm.label().to_string(),
                size,
                chunk_size: chunking.chunk_size(),
                chunks,
            })
        })
        .await
        .map_err(|err| DevDeckError::Internal(format!("hashing task failed: {err}")))?
    }

    /// Sign (and optionally save) a file.
    #[allow(clippy::too_many_arguments)]
    #[tauri::command]
    pub async fn file_hash_sign(
        path: String,
        algorithm: String,
        key: String,
        chunk_size: Option<u64>,
        format: Option<SignatureFormat>,
        source_len: Option<u64>,
        insert_footer: bool,
        save_path: Option<String>,
    ) -> Result<super::SignResult, DevDeckError> {
        tauri::async_runtime::spawn_blocking(move || {
            let algorithm = HashAlgorithm::parse(&algorithm)?;
            let chunking = Chunking::new(chunk_size)?;
            let save = save_path.map(PathBuf::from);
            sign(
                PathBuf::from(path).as_path(),
                algorithm,
                &key,
                &chunking,
                format.unwrap_or_default(),
                source_len,
                insert_footer,
                save.as_deref(),
                None,
            )
        })
        .await
        .map_err(|err| DevDeckError::Internal(format!("signing task failed: {err}")))?
    }

    /// Verify a file against a supplied or embedded signature.
    #[tauri::command]
    pub async fn file_hash_verify(
        path: String,
        signature: Option<String>,
        algorithm: Option<String>,
        key: String,
        chunk_size: Option<u64>,
    ) -> Result<super::VerifyResult, DevDeckError> {
        tauri::async_runtime::spawn_blocking(move || {
            let algorithm = algorithm
                .map(|value| HashAlgorithm::parse(&value))
                .transpose()?;
            let chunking = match chunk_size {
                Some(size) => Some(Chunking::new(Some(size))?),
                None => None,
            };
            verify(
                PathBuf::from(path).as_path(),
                signature.as_deref().unwrap_or_default(),
                algorithm,
                &key,
                chunking,
                None,
            )
        })
        .await
        .map_err(|err| DevDeckError::Internal(format!("verification task failed: {err}")))?
    }
}

/// What a candidate file looks like before signing or verifying.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectResult {
    pub path: String,
    pub name: String,
    /// Total size on disk.
    pub size: u64,
    /// Size of the content (footer excluded).
    pub content_size: u64,
    /// Bytes of appended footer, 0 when there is none.
    pub footer_bytes: u64,
    pub algorithm: Option<String>,
    pub chunk_size: Option<u64>,
    pub embedded_signature: Option<String>,
    /// Signature rendered as hex text for display.
    pub signature_text: Option<String>,
    pub issue: Option<String>,
}

/// Compact digest description (preview / confirmation).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HashSummary {
    pub signature: String,
    pub algorithm: String,
    pub size: u64,
    pub chunk_size: u64,
    pub chunks: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn write(dir: &Path, name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    }

    fn footer_of(signature: &str, size: u64, chunk_size: u64) -> Footer {
        Footer {
            algorithm: HashAlgorithm::Sha256.id().to_string(),
            format: SignatureFormat::Hex.id().to_string(),
            size,
            chunk_size,
            chunks: if chunk_size == 0 {
                1
            } else {
                size.div_ceil(chunk_size)
            },
            signature: signature.to_string(),
            created: 0,
        }
    }

    #[test]
    fn footer_round_trip_and_tail_detection() {
        let dir = tempfile::tempdir().unwrap();
        let footer = footer_of("aabbccddeeff00112233445566778899", 1234, 4096);
        let encoded = encode_footer(&footer).unwrap();
        assert!(encoded.starts_with(FOOTER_MAGIC));
        assert!(encoded.ends_with(FOOTER_END));

        let path = write(
            dir.path(),
            "signed.bin",
            &[b"payload".as_slice(), &encoded].concat(),
        );
        match scan_footer(&path).unwrap() {
            FooterScan::Found {
                footer: found,
                footer_len,
            } => {
                assert_eq!(found, footer);
                assert_eq!(footer_len, encoded.len() as u64);
            }
            other => panic!("expected a footer, got {other:?}"),
        }

        let truncated = write(
            dir.path(),
            "truncated.bin",
            &[
                b"payload".as_slice(),
                FOOTER_MAGIC,
                b"{\"algorithm\":\"sha256",
            ]
            .concat(),
        );
        match scan_footer(&truncated).unwrap() {
            FooterScan::None { issue: Some(_) } => {}
            other => panic!("expected a noted issue, got {other:?}"),
        }

        let plain = write(dir.path(), "plain.bin", b"just payload");
        assert_eq!(
            scan_footer(&plain).unwrap(),
            FooterScan::None { issue: None }
        );
    }

    #[test]
    fn signing_appends_a_footer_and_verifies() {
        let dir = tempfile::tempdir().unwrap();
        let path = write(dir.path(), "doc.txt", b"hello devdeck");
        let result = sign(
            &path,
            HashAlgorithm::Sha256,
            "key",
            &Chunking::Whole,
            SignatureFormat::Hex,
            None,
            true,
            None,
            None,
        )
        .unwrap();
        assert!(result.footer_bytes > 0);
        // `result.size` is the signed content length; the file on disk is
        // content + footer.
        assert_eq!(result.size, 13);
        assert_eq!(
            std::fs::read(&path).unwrap().len() as u64,
            result.footer_bytes + result.size
        );

        let verified = verify(&path, "", None, "key", None, None).unwrap();
        assert!(verified.matches);
        assert!(verified.embedded);
        assert_eq!(verified.size, result.size);
        assert_eq!(verified.expected, result.signature);

        let wrong_key = verify(&path, "", None, "other", None, None).unwrap();
        assert!(!wrong_key.matches);
    }

    #[test]
    fn resigning_replaces_the_old_footer() {
        let dir = tempfile::tempdir().unwrap();
        let path = write(dir.path(), "doc.txt", b"abc");
        let first = sign(
            &path,
            HashAlgorithm::Sha1,
            "k",
            &Chunking::Whole,
            SignatureFormat::Hex,
            None,
            true,
            None,
            None,
        )
        .unwrap();
        assert_eq!(first.size, 3);
        let once = std::fs::read(&path).unwrap();
        assert_eq!(once.len() as u64, first.footer_bytes + 3);

        // Signing again must replace the old footer, not stack a new one.
        let second = sign(
            &path,
            HashAlgorithm::Sha256,
            "k",
            &Chunking::Whole,
            SignatureFormat::Hex,
            None,
            true,
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            second.size, 3,
            "the previous footer must be excluded from the signed content"
        );
        let twice = std::fs::read(&path).unwrap();
        assert_eq!(twice.len() as u64, second.footer_bytes + second.size);
        assert!(twice.starts_with(b"abc"));

        let verified = verify(&path, "", None, "k", None, None).unwrap();
        assert!(verified.matches);
        assert_eq!(verified.algorithm, "SHA-256");
        assert_eq!(verified.expected, second.signature);
    }

    #[test]
    fn saving_to_another_path_leaves_the_source_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = write(dir.path(), "doc.txt", b"hello");
        let out = dir.path().join("doc.signed");
        sign(
            &path,
            HashAlgorithm::Sha256,
            "k",
            &Chunking::Whole,
            SignatureFormat::Block,
            None,
            true,
            Some(&out),
            None,
        )
        .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"hello");
        assert!(std::fs::metadata(&out).unwrap().len() > 5);
        assert!(verify(&out, "", None, "k", None, None).unwrap().matches);
    }

    #[test]
    fn chunked_signatures_reproduce_for_manual_verification() {
        let dir = tempfile::tempdir().unwrap();
        let path = write(dir.path(), "doc.bin", b"0123456789");
        let result = sign(
            &path,
            HashAlgorithm::Sha256,
            "k",
            &Chunking::new(Some(4)).unwrap(),
            SignatureFormat::Hex,
            None,
            false,
            None,
            None,
        )
        .unwrap();
        assert_eq!(result.chunks, 3);
        assert_eq!(result.preview.len(), 3);
        let verified = verify(
            &path,
            &result.signature,
            Some(HashAlgorithm::Sha256),
            "k",
            Chunking::new(Some(4)).ok(),
            None,
        )
        .unwrap();
        assert!(verified.matches);
        assert!(!verified.embedded);
        // Different chunking changes the signature.
        let other = verify(
            &path,
            &result.signature,
            Some(HashAlgorithm::Sha256),
            "k",
            None,
            None,
        )
        .unwrap();
        assert!(!other.matches);
    }

    #[test]
    fn formatted_signatures_are_accepted() {
        let digest = "0123456789abcdef0123456789abcdef";
        assert_eq!(parse_signature(digest).unwrap(), digest);
        assert_eq!(
            parse_signature(&format_signature(
                digest,
                HashAlgorithm::Sha256,
                SignatureFormat::Block
            ))
            .unwrap(),
            digest
        );
        assert_eq!(
            parse_signature(&format_signature(
                digest,
                HashAlgorithm::Sha512,
                SignatureFormat::Hash
            ))
            .unwrap(),
            digest
        );
        assert_eq!(parse_signature("AA:BB\nCCDD").unwrap(), "aabbccdd");
        assert!(parse_signature("nonsense!").is_err());
        let tampered = format_signature(digest, HashAlgorithm::Sha256, SignatureFormat::Hash)
            .replace('0', "1");
        assert!(parse_signature(&tampered).is_err());
    }

    #[test]
    fn malformed_footer_is_reported_not_trusted() {
        let dir = tempfile::tempdir().unwrap();
        let bytes = [
            b"payload".as_slice(),
            FOOTER_MAGIC,
            b"{not json",
            FOOTER_END,
        ]
        .concat();
        let path = write(dir.path(), "bad.bin", &bytes);
        match scan_footer(&path).unwrap() {
            FooterScan::Malformed { .. } => {}
            other => panic!("expected malformed, got {other:?}"),
        }
        assert!(verify(&path, "", None, "k", None, None).is_err());
    }
}
