import { useCallback, useEffect, useMemo, useState } from 'react';
import { VscCheck, VscClose, VscCopy } from 'react-icons/vsc';
import { useI18n, getModuleLocale } from '../../../legacy-renderer/i18n';
import styles from './FileHash.module.css';
import {
  inspectFile,
  pickFile,
  pickSavePath,
  signFile,
  verifyFile,
  type InspectResult,
  type SignResult,
  type VerifyResult,
} from './file-hash.api';
import {
  BYTE_UNITS,
  DEFAULT_CHUNK_INPUT,
  HASH_ALGORITHMS,
  RANDOM_KEY_BYTES,
  SIGNATURE_FORMATS,
  algorithmInfo,
  chunkBytesFromInput,
  chunkCount,
  chunkInputFromBytes,
  formatBytes,
  parseKey,
  randomKeyHex,
  signedFileName,
  unitAllowed,
  type ByteUnit,
  type ChunkSizeInput,
  type HashAlgorithmId,
  type KeyMode,
  type SignatureFormat,
} from './file-hash.model';

type Pane = 'sign' | 'verify';

/** Editable parameters; the host falls back to the footer's copies when auto. */
interface VerifyOptions {
  algorithm: HashAlgorithmId | 'auto';
  /** `null` keeps the footer's chunk size. */
  chunk: ChunkSizeInput | null;
}

/** Errors the user is not waiting on (dialog pickers) still go to the console. */
function reportError(reason: unknown): void {
  console.error(reason);
}

function siblingPath(path: string, name: string): string {
  const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\\\'));
  return `${separator >= 0 ? path.slice(0, separator + 1) : ''}${name}`;
}
type KeyInputProps = {
  id: string;
  value: string;
  onChange: (value: string) => void;
  mode: KeyMode;
  onModeChange: (mode: KeyMode) => void;
  label: string;
  textLabel: string;
  hexLabel: string;
  placeholder: string;
  /** Highlights the input and shows the reason as a native tooltip. */
  invalid?: boolean;
  invalidHint?: string;
};

function KeyInput({
  id,
  value,
  onChange,
  mode,
  onModeChange,
  label,
  textLabel,
  hexLabel,
  placeholder,
  invalid,
  invalidHint,
}: KeyInputProps) {
  return (
    <div className={`${styles.fhKey}`}>
      <span className={`field-label`}>{label}</span>
      <div className={`${styles.fhKeyRow}`}>
        <input
          id={id}
          type="text"
          aria-invalid={invalid || undefined}
          title={invalidHint}
          className={invalid ? 'mono invalid' : 'mono'}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        <div className={`segmented`} role="group" aria-label={label}>
          <button
            type="button"
            className={mode === 'text' ? 'active' : ''}
            onClick={() => onModeChange('text')}
          >
            {textLabel}
          </button>
          <button
            type="button"
            className={mode === 'hex' ? 'active' : ''}
            onClick={() => onModeChange('hex')}
          >
            {hexLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Small copy control shared by the signature, chunk and verify rows. */
function CopyAction({ label, onClick, compact }: { label: string; onClick: () => void; compact?: boolean }) {
  return (
    <button
      type="button"
      className={compact ? `ghost ${styles.fhCopyCompact}` : 'ghost'}
      title={label}
      aria-label={label}
      onClick={onClick}
    >
      <VscCopy aria-hidden />
      {compact ? null : label}
    </button>
  );
}

/**
 * Copy like the other tools: the async Clipboard API with a textarea fallback
 * for WebViews that block it.
 */
async function writeClipboard(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

function errorText(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === 'string') return reason;
  if (typeof reason === 'string') return reason;
  if (reason && typeof reason === 'object' && 'message' in reason) {
    return String((reason as { message: unknown }).message);
  }
  return String(reason);
}

/** Locale dictionary for this module (`locales/en.ts`, `locales/zh-CN.ts`). */
type Translator = (key: string, vars?: Record<string, string | number>) => string;

export default function FileHashTool() {
  const { locale } = useI18n();
  const dictionary = getModuleLocale(locale, 'FileHash') ?? {};
  // Module strings live in locales/*.ts (auto-loaded); interpolate {name} here.
  const t: Translator = (key, vars) => {
    const template = dictionary[key] ?? key;
    if (!vars) return template;
    return template.replace(/\{(\w+)\}/g, (match, name: string) =>
      Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
    );
  };
  const [pane, setPane] = useState<Pane>('sign');

  // Signer
  const [algorithm, setAlgorithm] = useState<HashAlgorithmId>('sha1');
  const [keyMode, setKeyMode] = useState<KeyMode>('text');
  const [key, setKey] = useState('');
  const [randomBytes, setRandomBytes] = useState<number>(RANDOM_KEY_BYTES[2]);
  const [file, setFile] = useState<InspectResult | null>(null);
  const [chunkMode, setChunkMode] = useState<'one-shot' | 'chunked'>('one-shot');
  const [chunkInput, setChunkInput] = useState<ChunkSizeInput>(DEFAULT_CHUNK_INPUT);
  const [insertFooter, setInsertFooter] = useState(true);
  const [format, setFormat] = useState<SignatureFormat>('hex');
  const [savePath, setSavePath] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<SignResult | null>(null);
  const [copied, setCopied] = useState(false);

  // Verifier
  const [vKeyMode, setVKeyMode] = useState<KeyMode>('text');
  const [vKey, setVKey] = useState('');
  const [vFile, setVFile] = useState<InspectResult | null>(null);
  const [vSignature, setVSignature] = useState('');
  const [verifyOptions, setVerifyOptions] = useState<VerifyOptions>({ algorithm: 'auto', chunk: null });
  const { algorithm: vAlgorithm, chunk: vChunk } = verifyOptions;
  const [vBusy, setVBusy] = useState(false);
  const [vError, setVError] = useState('');
  const [vResult, setVResult] = useState<VerifyResult | null>(null);

  const algorithmMeta = algorithmInfo(algorithm);
  const keyed = algorithmMeta?.keyed ?? false;
  const parsedKey = useMemo(() => {
    if (!keyed) return key ? { ok: true as const, bytes: new TextEncoder().encode(key) } : null;
    return key ? parseKey(keyMode, key) : null;
  }, [key, keyMode, keyed]);
  const keyBytes = parsedKey?.ok ? parsedKey.bytes.length : 0;
  const keyError = keyed && key && parsedKey && !parsedKey.ok ? parsedKey.error : null;

  const footerPresent = Boolean(file && file.footerBytes > 0);
  const chunkBytes = chunkBytesFromInput(chunkInput);
  const chunkAmountEmpty = !chunkInput.amount.trim();
  const chunkSize = footerPresent || chunkMode === 'one-shot' ? null : (chunkBytes ?? null);
  // A chunk larger than the file still hashes the whole file once per definition.
  const effectiveChunk =
    chunkMode === 'chunked' && file && chunkBytes !== undefined && !footerPresent
      ? Math.min(chunkBytes, Math.max(file.contentSize, 1))
      : null;

  const formatDisabled = (id: SignatureFormat) => id === 'hash' && algorithm !== 'sha256';
  const resolvedFormat: SignatureFormat = formatDisabled(format) ? 'hex' : format;
  const suggestedName = file ? signedFileName(file.name) : '';
  const defaultDestination = file ? siblingPath(file.path, suggestedName) : '';
  const destination = insertFooter ? (savePath ?? defaultDestination) : '';

  const canSign =
    Boolean(file) &&
    !busy &&
    (!keyed || (parsedKey?.ok ?? false)) &&
    (chunkSize === null || chunkSize !== undefined);

  const canVerify = Boolean(vFile) && Boolean(vKey) && !vBusy;
  const chunkInvalidText = t('chunkInvalid');

  const loadSignFile = useCallback(async () => {
    try {
      const picked = await pickFile();
      if (!picked) return;
      setFile(await inspectFile(picked.path));
      setSavePath(null);
      setResult(null);
      setError('');
    } catch (reason) {
      setError(errorText(reason));
    }
  }, []);

  const loadVerifyFile = useCallback(async () => {
    setVResult(null);
    setVError('');
    try {
      const picked = await pickFile();
      if (!picked) return;
      setVFile(await inspectFile(picked.path));
    } catch (reason) {
      setVError(errorText(reason));
    }
  }, []);

  const generateKey = useCallback(() => {
    setKeyMode('hex');
    setKey(randomKeyHex(randomBytes));
  }, [randomBytes]);

  const runSign = useCallback(async () => {
    if (!file) return;
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      const signed = await signFile({
        path: file.path,
        algorithm,
        key,
        chunkSize,
        format: resolvedFormat,
        insertFooter,
        savePath: insertFooter ? (savePath ?? defaultDestination) : null,
      });
      setResult(signed);
      // The file on disk changed when the footer was written in place.
      setFile(await inspectFile(file.path));
    } catch (reason) {
      setResult(null);
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }, [algorithm, chunkSize, defaultDestination, file, insertFooter, key, resolvedFormat, savePath]);

  const runVerify = useCallback(async () => {
    if (!vFile) return;
    const chunk = vChunk ? chunkBytesFromInput(vChunk) : null;
    setVBusy(true);
    setVError('');
    setVResult(null);
    if (vChunk && chunk === undefined) {
      setVError(chunkInvalidText);
      setVBusy(false);
      return;
    }
    try {
      const verified = await verifyFile({
        path: vFile.path,
        signature: vSignature.trim() || null,
        algorithm: vAlgorithm === 'auto' ? null : vAlgorithm,
        key: vKey,
        chunkSize: chunk ?? null,
      });
      setVResult(verified);
    } catch (reason) {
      setVError(errorText(reason));
    } finally {
      setVBusy(false);
    }
  }, [chunkInvalidText, vAlgorithm, vChunk, vFile, vKey, vSignature]);

  // `copyId` marks which value was copied last so only that button confirms.
  const [copyId, setCopyId] = useState<string | null>(null);
  const copy = useCallback((value: string, id: string) => {
    void writeClipboard(value).then((ok) => {
      if (!ok) {
        reportError(new Error('clipboard copy failed'));
        return;
      }
      setCopied(true);
      setCopyId(id);
      window.setTimeout(() => {
        setCopied(false);
        setCopyId(null);
      }, 1200);
    });
  }, []);

  // Same copy pattern as the other tools: the clicked control confirms it.
  const copyLabel = (id: string) =>
    copyId === id ? (copied ? t('resultCopiedDone') : t('resultCopied')) : t('copyValue');

  const moveToVerify = useCallback(() => {
    if (!result || !file) return;
    setVFile(file);
    setVSignature(result.signatureText || result.signature);
    setVKey(key);
    setVKeyMode(keyMode);
    setVerifyOptions({
      algorithm: 'auto',
      chunk: result.chunkSize ? chunkInputFromBytes(result.chunkSize) : null,
    });
    setVResult(null);
    setPane('verify');
  }, [file, key, keyMode, result]);

  // Options changed after a run: the shown signature is stale.
  useEffect(() => {
    setResult(null);
  }, [algorithm, chunkSize, insertFooter, savePath, resolvedFormat]);

  const chunkLocked = footerPresent;
  const signFootprint = file ? formatBytes(file.contentSize) : '—';

  /** Read-only summary of the current signer settings, shown above the action. */
  const signSummary = [
    `${algorithmMeta?.label ?? algorithm}${keyed ? ' HMAC' : ''}`,
    chunkSize ? `${t('chunkModeChunked')} · ${formatBytes(chunkSize)}` : t('chunkModeOneShot'),
    insertFooter ? t('footerShort') : t('footerShortNone'),
  ];

  return (
    <div className={`tool-body ${styles.toolFh}`}>
      <div className={`${styles.fhHead}`}>
        <div className={`segmented`} role="tablist" aria-label={t('tablistLabel')}>
          <button
            type="button"
            role="tab"
            aria-selected={pane === 'sign'}
            className={pane === 'sign' ? 'active' : ''}
            onClick={() => setPane('sign')}
          >
            {t('signTab')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={pane === 'verify'}
            className={pane === 'verify' ? 'active' : ''}
            onClick={() => setPane('verify')}
          >
            {t('verifyTab')}
          </button>
        </div>
        <p className={`muted small ${styles.fhNote}`}>{t('explanation')}</p>
      </div>

      {pane === 'sign' ? (
        <div className={`${styles.fhSplit}`}>
          <div className={`${styles.fhConfig}`}>
            <div className={`${styles.fhPaneHeader}`}>
              <span>{t('configTitle')}</span>
            </div>
            <div className={`${styles.fhConfigBody}`}>
              <section className={`${styles.fhCard}`} aria-labelledby="fh-file-title">
                <header className={`${styles.fhCardHead}`}>
                  <h2 id="fh-file-title" className={`${styles.fhCardTitle}`}>
                    {t('fileTitle')}
                  </h2>
                  <button type="button" className={file ? '' : 'primary'} onClick={() => void loadSignFile()}>
                    {file ? t('fileChange') : t('fileChoose')}
                  </button>
                </header>
                <div className={`${styles.fhCardBody}`}>
                  {file ? (
                    <div className={`${styles.fhFile}`} title={file.path}>
                      <span className={`${styles.fhFileName} mono`}>{file.name}</span>
                      <span className={`${styles.fhFileSize} muted small`}>
                        {t('fileContentSize', { size: formatBytes(file.contentSize) })}
                      </span>
                    </div>
                  ) : (
                    <div className={`${styles.fhFile} ${styles.fhFileEmpty}`}>{t('fileNone')}</div>
                  )}
                  {footerPresent && file ? (
                    <p className={`${styles.fhHintLine} muted small`}>
                      <span className={`badge ok`}>{t('fileFooterBadge')}</span>{' '}
                      {t('fileFooterDetected', { size: formatBytes(file.footerBytes) })}
                    </p>
                  ) : null}
                  {file?.issue ? (
                    <p className={`notice-inline`}>{t('fileFooterBroken', { issue: file.issue })}</p>
                  ) : null}
                </div>
              </section>
              <section className={`${styles.fhCard}`} aria-labelledby="fh-key-title">
                <header className={`${styles.fhCardHead}`}>
                  <h2 id="fh-key-title" className={`${styles.fhCardTitle}`}>
                    {t('keyTitle')}
                  </h2>
                </header>
                <div className={`${styles.fhCardBody}`}>
                  <KeyInput
                    id="fh-key"
                    value={key}
                    onChange={setKey}
                    mode={keyMode}
                    onModeChange={setKeyMode}
                    label={t('keyInputLabel')}
                    textLabel={t('keyModeText')}
                    hexLabel={t('keyModeHex')}
                    placeholder={keyMode === 'hex' ? t('keyPlaceholderHex') : t('keyPlaceholderText')}
                    invalid={Boolean(keyError)}
                    invalidHint={keyError ? t(keyError) : undefined}
                  />
                  {/* Random key controls stay on one compact line. */}
                  <div className={`${styles.fhKeyActions}`}>
                    <div className={`segmented`} role="group" aria-label={t('keyRandomSize')}>
                      {RANDOM_KEY_BYTES.map((bytes) => (
                        <button
                          key={bytes}
                          type="button"
                          className={randomBytes === bytes ? 'active' : ''}
                          onClick={() => setRandomBytes(bytes)}
                        >
                          {bytes * 8} bit
                        </button>
                      ))}
                    </div>
                    <button type="button" className={`ghost`} onClick={generateKey}>
                      {key ? t('keyRegenerate') : t('keyGenerate')}
                    </button>
                  </div>
                  {keyed ? null : <p className={`muted small`}>{t('algorithmMd5Unkeyed')}</p>}
                </div>
              </section>
              <section className={`${styles.fhCard}`} aria-labelledby="fh-alg-title">
                <header className={`${styles.fhCardHead}`}>
                  <h2 id="fh-alg-title" className={`${styles.fhCardTitle}`}>
                    {t('algorithmTitle')}
                  </h2>
                </header>
                <div className={`${styles.fhCardBody}`}>
                  <div className={`${styles.fhOptions}`} role="radiogroup" aria-label={t('algorithmLabel')}>
                    {HASH_ALGORITHMS.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        role="radio"
                        aria-checked={algorithm === entry.id}
                        className={`${styles.fhOption}${algorithm === entry.id ? ` ${styles.fhOptionActive}` : ''}`}
                        onClick={() => setAlgorithm(entry.id)}
                      >
                        <span className={`${styles.fhOptionLabel}`}>{entry.label}</span>
                        <span className={`tag`}>
                          {entry.keyed ? t('algorithmKeyed') : t('algorithmUnkeyed')}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </section>
              <section className={`${styles.fhCard}`} aria-labelledby="fh-chunk-title">
                <header className={`${styles.fhCardHead}`}>
                  <h2 id="fh-chunk-title" className={`${styles.fhCardTitle}`}>
                    {t('chunkTitle')}
                  </h2>
                </header>
                <div className={`${styles.fhCardBody}`}>
                  {/* Mode, amount and unit share one row to save vertical space. */}
                  <div className={`${styles.fhChunkRow}`}>
                    <div className={`segmented`} role="group" aria-label={t('chunkModeLabel')}>
                      <button
                        type="button"
                        className={chunkMode === 'one-shot' ? 'active' : ''}
                        disabled={chunkLocked}
                        onClick={() => setChunkMode('one-shot')}
                      >
                        {t('chunkModeOneShot')}
                      </button>
                      <button
                        type="button"
                        className={chunkMode === 'chunked' ? 'active' : ''}
                        disabled={chunkLocked}
                        onClick={() => setChunkMode('chunked')}
                      >
                        {t('chunkModeChunked')}
                      </button>
                    </div>
                    <label className={`${styles.fhSizeField}`} htmlFor="fh-chunk-amount">
                      <span className={`${styles.fhSrOnly}`}>{t('chunkSizeLabel')}</span>
                      <div className={`${styles.fhSizeInput}`}>
                        <input
                          id="fh-chunk-amount"
                          className={`mono`}
                          inputMode="decimal"
                          value={chunkInput.amount}
                          disabled={chunkMode === 'one-shot' || chunkLocked}
                          placeholder={t('chunkAmountPlaceholder')}
                          onChange={(event) =>
                            setChunkInput((current) => ({ ...current, amount: event.target.value }))
                          }
                        />
                        <select
                          className={`mono`}
                          value={chunkInput.unit}
                          disabled={chunkMode === 'one-shot' || chunkLocked}
                          aria-label={t('chunkUnitLabel')}
                          onChange={(event) =>
                            setChunkInput((current) => ({
                              ...current,
                              unit: event.target.value as ByteUnit,
                            }))
                          }
                        >
                          {BYTE_UNITS.map((unit) => (
                            <option key={unit} value={unit} disabled={!unitAllowed(unit)}>
                              {unit}
                            </option>
                          ))}
                        </select>
                      </div>
                    </label>
                  </div>
                  {chunkLocked ? (
                    <p className={`muted small`}>{t('chunkFooterFixed')}</p>
                  ) : chunkMode === 'one-shot' ? (
                    <p className={`muted small`}>{t('chunkSummaryOneShot')}</p>
                  ) : chunkBytes === undefined ? (
                    <p className={`error-text`}>
                      {chunkAmountEmpty ? t('chunkAmountEmpty') : t('chunkInvalid')}
                    </p>
                  ) : (
                    <>
                      <p className={`muted small`}>
                        {t('chunkSummaryChunked', {
                          count: file ? chunkCount(file.contentSize, chunkBytes) : 0,
                          size: formatBytes(chunkBytes),
                        })}
                      </p>
                      {file ? (
                        chunkBytes >= file.contentSize ? (
                          <p className={`muted small`}>{t('chunkSizeMatchesFile')}</p>
                        ) : effectiveChunk !== null && effectiveChunk < chunkBytes ? (
                          <p className={`muted small`}>
                            {t('chunkEffectiveSize', { size: formatBytes(effectiveChunk) })}
                          </p>
                        ) : null
                      ) : null}
                      <p className={`muted small`}>{t('chunkyWarning')}</p>
                    </>
                  )}
                </div>
              </section>
            </div>
          </div>

          <div className={`${styles.fhResultPane}`}>
            <div className={`${styles.fhPaneHeader}`}>
              <span>{t('resultTitle')}</span>
              <div className={`${styles.fhHeaderActions}`}>
                <button
                  type="button"
                  disabled={!result}
                  onClick={() => result && copy(result.signatureText || result.signature, 'signature')}
                >
                  {copyLabel('signature')}
                </button>
                <button type="button" disabled={!result} onClick={moveToVerify}>
                  {t('verifyTab')}
                </button>
              </div>
            </div>
            <div className={`${styles.fhResultBody}`}>
              <dl className={`kv ${styles.fhKv} ${styles.fhSummary} ${styles.fhSummaryInline}`}>
                <dt>{t('signSummaryTarget')}</dt>
                <dd className={`mono`} title={file?.path}>
                  {file?.name ?? t('fileNone')}
                </dd>
                <dt>{t('signSummaryKey')}</dt>
                <dd>
                  {keyed
                    ? keyBytes > 0
                      ? t('keyBytesShort', { count: keyBytes })
                      : t('keyMissing')
                    : t('algorithmUnkeyed')}
                </dd>
                <dt>{t('signSummaryPlan')}</dt>
                <dd>{signSummary.join(' · ')}</dd>
                <dt>{t('signSummaryContent')}</dt>
                <dd>{signFootprint}</dd>
              </dl>
              <section className={`${styles.fhSaveBlock}`} aria-labelledby="fh-output-title">
                <h2 id="fh-output-title" className={`${styles.fhBlockTitle}`}>
                  {t('outputTitle')}
                </h2>
                {/* Footer toggle and signature format share one line. */}
                <div className={`${styles.fhSaveRow}`}>
                  <label className={`checkbox`}>
                    <input
                      type="checkbox"
                      checked={insertFooter}
                      onChange={(event) => {
                        setInsertFooter(event.target.checked);
                        if (!event.target.checked) setSavePath(null);
                      }}
                    />
                    {t('footerToggle')}
                  </label>
                  <div className={`segmented`} role="group" aria-label={t('footerFormatLabel')}>
                    {SIGNATURE_FORMATS.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        className={resolvedFormat === entry.id ? 'active' : ''}
                        disabled={formatDisabled(entry.id)}
                        title={entry.id === 'hash' ? t('formatHashOnly') : undefined}
                        onClick={() => setFormat(entry.id)}
                      >
                        {entry.id === 'hex'
                          ? t('formatHex')
                          : entry.id === 'hash'
                            ? t('formatHash')
                            : t('formatBlock')}
                      </button>
                    ))}
                  </div>
                </div>
                {resolvedFormat === 'block' ? <p className={`muted small`}>{t('formatBlockHint')}</p> : null}

                {insertFooter ? (
                  <div className={`${styles.fhDestination}`}>
                    <span className={`${styles.fhFileName} mono`} title={destination}>
                      {suggestedName || '—'}
                    </span>
                    <div className={`${styles.fhFileActions}`}>
                      <button
                        type="button"
                        disabled={!file}
                        onClick={() => {
                          if (!suggestedName) return;
                          void pickSavePath(suggestedName)
                            .then((path) => {
                              if (path) setSavePath(path);
                            })
                            .catch(reportError);
                        }}
                      >
                        {t('choosePath')}
                      </button>
                      {savePath ? (
                        <button type="button" className={`ghost`} onClick={() => setSavePath(null)}>
                          {t('resetPath')}
                        </button>
                      ) : null}
                    </div>
                    <p className={`muted small ${styles.fhHintLine}`}>
                      {savePath ? t('saveConfirmFooter') : t('footerHint', { name: suggestedName || '—' })}
                    </p>
                  </div>
                ) : (
                  <p className={`muted small`}>{t('signPlaceholderFooter')}</p>
                )}
              </section>
              <div className={`${styles.fhSignAction}`}>
                <button
                  type="button"
                  className={`primary ${styles.fhSignButton}`}
                  disabled={!canSign}
                  onClick={() => void runSign()}
                >
                  {busy ? t('signing') : t('signButton')}
                </button>
                {error ? <p className={`error-text`}>{error}</p> : null}
              </div>

              {result ? (
                <>
                  <div className={`${styles.fhOutputRow}`}>
                    <pre className={`result ${styles.fhSignature}`}>
                      {result.signatureText || result.signature}
                    </pre>
                    <button
                      type="button"
                      className={`ghost ${styles.fhCopyCompact}`}
                      title={copyLabel('signature')}
                      aria-label={copyLabel('signature')}
                      onClick={() => copy(result.signatureText || result.signature, 'signature')}
                    >
                      <VscCopy aria-hidden />
                    </button>
                  </div>
                  <dl className={`kv ${styles.fhKv}`}>
                    <dt>{t('resultAlgorithm')}</dt>
                    <dd>{result.algorithm}</dd>
                    <dt>{t('resultSize')}</dt>
                    <dd>{formatBytes(result.size)}</dd>
                    <dt>{t('resultMode')}</dt>
                    <dd>
                      {result.chunkSize
                        ? `${t('chunkModeChunked')} · ${formatBytes(result.chunkSize)}`
                        : t('chunkModeOneShot')}
                    </dd>
                    <dt>{t('resultChunks')}</dt>
                    <dd>{result.chunks}</dd>
                    <dt>{t('resultFooter')}</dt>
                    <dd>
                      {result.footerBytes > 0
                        ? t('resultFooterValue', { size: formatBytes(result.footerBytes) })
                        : t('footerShortNone')}
                    </dd>
                    <dt>{t('resultSaved')}</dt>
                    <dd className={`mono`}>{result.savePath ?? '—'}</dd>
                  </dl>
                  {result.preview.length > 0 ? (
                    <div className={`${styles.fhPreview}`}>
                      <div className={`${styles.fhPreviewHead}`}>
                        <span className={`field-label`}>{t('previewTitle')}</span>
                        <span className={`muted small`}>
                          {result.previewTotal > result.preview.length
                            ? t('previewNote', { shown: result.preview.length, total: result.previewTotal })
                            : t('previewNoteAll', { count: result.previewTotal })}
                        </span>
                        <CopyAction
                          label={copyLabel('chunks')}
                          onClick={() => copy(result.preview.map((chunk) => chunk.hex).join('\n'), 'chunks')}
                        />
                      </div>
                      <div className={`${styles.fhPreviewScroll}`}>
                        <table className={`data-table`}>
                          <thead>
                            <tr>
                              <th>{t('previewChunk')}</th>
                              <th>{t('previewOffset')}</th>
                              <th>{t('previewLength')}</th>
                              <th>{t('previewDigest')}</th>
                              <th aria-label={t('copyValue')} />
                            </tr>
                          </thead>
                          <tbody>
                            {result.preview.map((chunk) => (
                              <tr key={chunk.index}>
                                <td className={`mono`}>{chunk.index + 1}</td>
                                <td className={`mono`}>{formatBytes(chunk.offset)}</td>
                                <td className={`mono`}>{formatBytes(chunk.length)}</td>
                                <td className={`mono ${styles.fhDigest}`}>{chunk.hex}</td>
                                <td className={`${styles.fhCopyCell}`}>
                                  <CopyAction
                                    compact
                                    label={copyLabel(`chunk-${chunk.index}`)}
                                    onClick={() => copy(chunk.hex, `chunk-${chunk.index}`)}
                                  />
                                </td>
                              </tr>
                            ))}
                            <tr className={`${styles.fhFinalRow}`}>
                              <td colSpan={3}>{t('previewFinal')}</td>
                              <td className={`mono ${styles.fhDigest}`}>{result.signature}</td>
                              <td className={`${styles.fhCopyCell}`}>
                                <CopyAction
                                  compact
                                  label={copyLabel('final')}
                                  onClick={() => copy(result.signature, 'final')}
                                />
                              </td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ) : null}
                </>
              ) : null}

              {result ? null : <div className={`${styles.fhResultBlank}`}>{t('resultPlaceholder')}</div>}
            </div>
          </div>
        </div>
      ) : (
        <div className={`${styles.fhSplit}`}>
          <div className={`${styles.fhConfig}`}>
            <div className={`${styles.fhPaneHeader}`}>
              <span>{t('verifyConfigTitle')}</span>
            </div>
            <div className={`${styles.fhConfigBody}`}>
              <section className={`${styles.fhCard}`} aria-labelledby="fh-vfile-title">
                <header className={`${styles.fhCardHead}`}>
                  <h2 id="fh-vfile-title" className={`${styles.fhCardTitle}`}>
                    {t('verifyFileTitle')}
                  </h2>
                  <button
                    type="button"
                    className={vFile ? '' : 'primary'}
                    onClick={() => void loadVerifyFile()}
                  >
                    {vFile ? t('fileChange') : t('fileChoose')}
                  </button>
                </header>
                <div className={`${styles.fhCardBody}`}>
                  {vFile ? (
                    <div className={`${styles.fhFile}`} title={vFile.path}>
                      <span className={`${styles.fhFileName} mono`}>{vFile.name}</span>
                      <span className={`${styles.fhFileSize} muted small`}>
                        {t('fileContentSize', { size: formatBytes(vFile.contentSize) })}
                      </span>
                    </div>
                  ) : (
                    <div className={`${styles.fhFile} ${styles.fhFileEmpty}`}>{t('fileNone')}</div>
                  )}
                  {vFile && vFile.footerBytes > 0 ? (
                    <p className={`${styles.fhHintLine}`}>
                      <span className={`badge ok`}>{t('verifyEmbedded')}</span>
                    </p>
                  ) : vFile ? (
                    <p className={`muted small`}>{t('verifyNoFooter')}</p>
                  ) : null}
                  {vFile?.issue ? (
                    <p className={`notice-inline`}>{t('fileFooterBroken', { issue: vFile.issue })}</p>
                  ) : null}
                </div>
              </section>
              <section className={`${styles.fhCard}`} aria-labelledby="fh-vsig-title">
                <header className={`${styles.fhCardHead}`}>
                  <h2 id="fh-vsig-title" className={`${styles.fhCardTitle}`}>
                    {t('verifySignatureLabel')}
                  </h2>
                  {vFile && vFile.footerBytes > 0 ? (
                    <span className={`badge ok`} title={t('verifyAuto')}>
                      {t('verifyAutoChip')}
                    </span>
                  ) : null}
                </header>
                <div className={`${styles.fhCardBody}`}>
                  <textarea
                    className={`mono ${styles.fhSignatureInput}`}
                    rows={4}
                    spellCheck={false}
                    placeholder={t('verifySignaturePlaceholder')}
                    aria-label={t('verifySignatureLabel')}
                    value={vSignature}
                    onChange={(event) => setVSignature(event.target.value)}
                  />
                  <p className={`muted small`}>{t('verifySignatureHint')}</p>
                </div>
              </section>
              <section className={`${styles.fhCard}`} aria-labelledby="fh-vkey-title">
                <header className={`${styles.fhCardHead}`}>
                  <h2 id="fh-vkey-title" className={`${styles.fhCardTitle}`}>
                    {t('verifyKeyTitle')}
                  </h2>
                </header>
                <div className={`${styles.fhCardBody}`}>
                  <KeyInput
                    id="fh-vkey"
                    value={vKey}
                    onChange={setVKey}
                    mode={vKeyMode}
                    onModeChange={setVKeyMode}
                    label={t('keyInputLabel')}
                    textLabel={t('keyModeText')}
                    hexLabel={t('keyModeHex')}
                    placeholder={vKeyMode === 'hex' ? t('keyPlaceholderHex') : t('keyPlaceholderText')}
                  />
                  <div className={`${styles.fhParamRow}`}>
                    <label className={`field ${styles.fhParamField}`}>
                      <span className={`field-label`}>{t('verifyAlgorithmLabel')}</span>
                      <select
                        value={vAlgorithm}
                        onChange={(event) =>
                          setVerifyOptions((current) => ({
                            ...current,
                            algorithm: event.target.value as HashAlgorithmId | 'auto',
                          }))
                        }
                      >
                        <option value="auto">{t('verifyAuto')}</option>
                        {HASH_ALGORITHMS.map((entry) => (
                          <option key={entry.id} value={entry.id}>
                            {entry.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className={`field ${styles.fhSizeField}`}>
                      <span className={`field-label`}>{t('verifyChunkLabel')}</span>
                      <div className={`${styles.fhSizeInput}`}>
                        <input
                          className={`mono`}
                          inputMode="decimal"
                          value={vChunk?.amount ?? ''}
                          placeholder={t('chunkAutoPlaceholder')}
                          onChange={(event) =>
                            setVerifyOptions((current) => ({
                              ...current,
                              chunk: { amount: event.target.value, unit: current.chunk?.unit ?? 'KB' },
                            }))
                          }
                        />
                        <select
                          className={`mono`}
                          value={vChunk?.unit ?? 'KB'}
                          aria-label={t('chunkUnitLabel')}
                          onChange={(event) =>
                            setVerifyOptions((current) => ({
                              ...current,
                              chunk: {
                                amount: current.chunk?.amount ?? '',
                                unit: event.target.value as ByteUnit,
                              },
                            }))
                          }
                        >
                          {BYTE_UNITS.map((unit) => (
                            <option key={unit} value={unit} disabled={!unitAllowed(unit)}>
                              {unit}
                            </option>
                          ))}
                        </select>
                      </div>
                    </label>
                  </div>
                  <p className={`muted small`}>
                    {vChunk && chunkBytesFromInput(vChunk) === undefined
                      ? t('chunkInvalid')
                      : t('verifyChunkFromSignature')}
                  </p>
                </div>
              </section>
            </div>
          </div>

          <div className={`${styles.fhResultPane}`}>
            <div className={`${styles.fhPaneHeader}`}>
              <span>{t('verifyInfo')}</span>
              <div className={`${styles.fhHeaderActions}`}>
                <button
                  type="button"
                  className={`primary`}
                  disabled={!canVerify}
                  onClick={() => void runVerify()}
                >
                  {vBusy ? t('verifying') : t('verifyButton')}
                </button>
              </div>
            </div>
            <div className={`${styles.fhResultBody}`}>
              {vResult ? (
                <>
                  <div className={`${styles.fhVerdict} ${vResult.matches ? 'ok' : 'bad'}`}>
                    <span className={`${styles.fhVerdictIcon}`} aria-hidden>
                      {vResult.matches ? <VscCheck /> : <VscClose />}
                    </span>
                    {vResult.matches ? t('verifyMatch') : t('verifyMismatch')}
                  </div>
                  <dl className={`kv ${styles.fhKv}`}>
                    <dt>{t('verifySourceLabel')}</dt>
                    <dd>
                      {vResult.source === 'embedded' ? t('verifySourceFooter') : t('verifySourceManual')}
                    </dd>
                    <dt>{t('resultAlgorithm')}</dt>
                    <dd>{vResult.algorithm}</dd>
                    <dt>{t('resultMode')}</dt>
                    <dd>
                      {vResult.chunkSize
                        ? `${t('chunkModeChunked')} · ${formatBytes(vResult.chunkSize)}`
                        : t('chunkModeOneShot')}
                    </dd>
                    <dt>{t('resultChunks')}</dt>
                    <dd>{vResult.chunks}</dd>
                    <dt>{t('resultSize')}</dt>
                    <dd>{formatBytes(vResult.size)}</dd>
                    <dt>{t('verifyExpected')}</dt>
                    <dd className={`mono ${styles.fhDigest}`}>
                      {vResult.expected}
                      <CopyAction
                        compact
                        label={copyLabel('expected')}
                        onClick={() => copy(vResult.expected, 'expected')}
                      />
                    </dd>
                    <dt>{t('verifyActual')}</dt>
                    <dd className={`mono ${styles.fhDigest}`}>
                      {vResult.actual}
                      <CopyAction
                        compact
                        label={copyLabel('actual')}
                        onClick={() => copy(vResult.actual, 'actual')}
                      />
                    </dd>
                  </dl>
                  {vResult.issue ? (
                    <p className={`notice-inline`}>{t('verifyIssue', { issue: vResult.issue })}</p>
                  ) : null}
                </>
              ) : (
                <div className={`${styles.fhResultBlank}`}>{vBusy ? t('verifying') : t('verifyReady')}</div>
              )}
              {vError ? <p className={`error-text`}>{vError}</p> : null}
              {vFile && vFile.footerBytes === 0 && !vSignature.trim() ? (
                <p className={`notice-inline`}>{t('verifySignatureRequired')}</p>
              ) : null}
              {vFile && !vKey ? <p className={`notice-inline`}>{t('verifyMissingKey')}</p> : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
