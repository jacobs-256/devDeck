import { EditorView } from '@codemirror/view';
import type { Extension } from '@codemirror/state';

/**
 * Tauri hashes the built HTML and adds a style-src nonce. Once a nonce is
 * present, browsers ignore 'unsafe-inline', so CodeMirror's runtime <style>
 * tags are dropped. The gutter then stacks above the text and the native
 * focus ring draws the blue bars. Pass the page nonce through when it exists.
 */
export function codemirrorCspNonce(): Extension {
  const nonce = readStyleNonce();
  return nonce ? EditorView.cspNonce.of(nonce) : [];
}

function readStyleNonce(): string {
  const styles = document.querySelectorAll('style');
  for (const style of styles) {
    const nonce = style.nonce || style.getAttribute('nonce') || '';
    if (nonce && nonce !== '__TAURI_STYLE_NONCE__') return nonce;
  }
  return '';
}
