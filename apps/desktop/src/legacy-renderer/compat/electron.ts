// @ts-nocheck
/**
 * Compatibility bridge for the legacy (main-branch) tool components.
 *
 * The original renderer called `window.electronAPI`; those calls now map to the
 * Tauri host commands or browser primitives. Only the methods used by the
 * restored tool pages are implemented.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

type Listener = (...args: any[]) => void;
const channels = new Map<string, Set<Listener>>();

function on(channel: string, cb: Listener): Listener {
  const set = channels.get(channel) ?? new Set();
  set.add(cb);
  channels.set(channel, set);
  return cb;
}

function off(channel: string, cb?: Listener): void {
  if (!cb) {
    channels.delete(channel);
    return;
  }
  channels.get(channel)?.delete(cb);
}

function emit(channel: string, ...args: any[]): void {
  channels.get(channel)?.forEach((cb) => cb(...args));
}

function readFile(file: File, encoding: 'utf8' | 'base64'): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('failed to read file'));
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== 'string') {
        resolve('');
        return;
      }
      resolve(encoding === 'base64' ? (result.split(',')[1] ?? '') : result);
    };
    if (encoding === 'base64') reader.readAsDataURL(file);
    else reader.readAsText(file);
  });
}

function pickFile(filters?: { extensions: string[] }[], encoding: 'utf8' | 'base64' = 'utf8') {
  return new Promise<{ filePath: string; name: string; content: string } | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    const extensions = (filters ?? []).flatMap((filter) => filter.extensions ?? []);
    const accepted = extensions.filter((ext) => ext && ext !== '*');
    if (accepted.length) input.accept = accepted.map((ext) => `.${ext}`).join(',');
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(null);
        return;
      }
      resolve({
        filePath: file.name,
        name: file.name,
        content: await readFile(file, encoding),
      });
    };
    input.click();
  });
}

function download(name: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name || 'download.txt';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function subjectFrom(params: any) {
  return {
    commonName: params.commonName ?? '',
    organization: params.organization ?? '',
    organizationalUnit: params.organizationalUnit ?? '',
    country: params.country ?? '',
    state: params.state ?? '',
    locality: params.locality ?? '',
  };
}

const mqttSessions = new Map<string, string>();
let mqttBridge: Promise<void> | null = null;

function ensureMqttBridge() {
  if (mqttBridge) return mqttBridge;
  mqttBridge = listen<any>('tool-mqtt', (event) => {
    const payload = event.payload ?? {};
    const legacyId =
      payload.connectionId ||
      [...mqttSessions.entries()].find(([, sid]) => sid === payload.sessionId)?.[0];
    if (!legacyId) return;
    if (payload.event === 'connected') emit('mqtt', legacyId, 'connected', {});
    else if (payload.event === 'disconnected') emit('mqtt', legacyId, 'close', {});
    else if (payload.event === 'error') emit('mqtt', legacyId, 'error', { message: payload.message });
    else if (payload.event === 'message') {
      emit('mqtt', legacyId, 'message', {
        topic: payload.topic ?? '',
        payload: payload.payload ?? '',
        qos: payload.qos ?? 0,
        retain: Boolean(payload.retain),
      });
    }
  }).then(() => undefined);
  return mqttBridge;
}

let pingBridge: Promise<void> | null = null;
let pingLineCount = 0;

function ensurePingBridge() {
  if (pingBridge) return pingBridge;
  pingBridge = listen<{ line: string }>('tool-ping', (event) => {
    pingLineCount += 1;
    emit('ping:data', `${event.payload.line ?? ''}\n`);
  }).then(() => undefined);
  return pingBridge;
}

async function pingStart(target: string, count = 4) {
  pingLineCount = 0;
  emit('ping:data', `Pinging ${target.trim()}...\n`);
  try {
    await ensurePingBridge();
    const report = await invoke<any>('system_ping', { host: target.trim(), count });
    if (pingLineCount === 0 && report.output) {
      emit('ping:data', `${report.output}\n`);
    }
    if (report.exitCode !== 0 && pingLineCount === 0) {
      emit('ping:error', `ping exited with code ${report.exitCode}`);
    }
    emit('ping:done');
  } catch (error) {
    emit('ping:error', error instanceof Error ? error.message : String(error));
    emit('ping:done');
  }
}

let tracertBridge: Promise<void> | null = null;
let tracertLineCount = 0;

function ensureTracertBridge() {
  if (tracertBridge) return tracertBridge;
  tracertBridge = listen<{ line: string }>('tool-traceroute', (event) => {
    tracertLineCount += 1;
    emit('tracert:data', `${event.payload.line ?? ''}\n`);
  }).then(() => undefined);
  return tracertBridge;
}

async function tracertStart(target: string, maxHops = 30) {
  tracertLineCount = 0;
  emit('tracert:data', `Tracing route to ${target.trim()}...\n`);
  try {
    await ensureTracertBridge();
    const report = await invoke<any>('traceroute', { host: target.trim(), maxHops });
    if (tracertLineCount === 0 && report.output) {
      emit('tracert:data', `${report.output}\n`);
    }
    emit('tracert:done');
  } catch (error) {
    emit('tracert:error', error instanceof Error ? error.message : String(error));
    emit('tracert:done');
  }
}

let wsBridge: Promise<void> | null = null;

function ensureWsBridge() {
  if (wsBridge) return wsBridge;
  wsBridge = listen<unknown>('ws-server', (event) => emit('ws-server', event.payload)).then(() => undefined);
  return wsBridge;
}

const api = {
  openFile: (filters?: any[], encoding: 'utf8' | 'base64' = 'utf8') => pickFile(filters, encoding),
  saveFile: (name: string, content: string) => {
    download(String(name).split(/[\\/]/).pop() ?? 'download.txt', content);
    return Promise.resolve(true);
  },
  saveFileAs: (name: string, content: string) => {
    download(name, content);
    return Promise.resolve(true);
  },
  confirmOverwrite: () => Promise.resolve(true),
  getLocale: async () => ({ setting: 'auto', locale: undefined }),
  setLocale: async () => undefined,
  onLocaleChanged: () => undefined,
  offLocaleChanged: () => undefined,
  getTheme: async () => ({ setting: 'auto', theme: undefined }),
  setTheme: async () => undefined,
  onThemeChanged: () => undefined,
  offThemeChanged: () => undefined,

  generateRSAKeyPair: async (params: any) => {
    try {
      const algorithm = params?.keySize === 4096 ? 'rsa4096' : 'rsa2048';
      const material = await invoke<any>('cert_generate_key', { algorithm });
      return {
        success: true,
        privateKey: material.privateKeyPem,
        publicKey: material.publicKeyPem,
        algorithm: material.algorithm,
        keySize: params?.keySize,
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  generateCA: async (params: any) => {
    try {
      const material = await invoke<any>('cert_generate_ca', {
        subject: subjectFrom(params),
        days: params.validityDays ?? 365,
        algorithm: params.keySize === 4096 ? 'rsa4096' : 'rsa2048',
      });
      return { success: true, privateKey: material.privateKeyPem, certificate: material.certificatePem };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  generateCSR: async (params: any) => {
    try {
      const material = await invoke<any>('cert_generate_csr', {
        subject: subjectFrom(params),
        algorithm: params.keySize === 4096 ? 'rsa4096' : 'rsa2048',
      });
      return { success: true, csr: material.csrPem, privateKey: material.privateKeyPem };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  generateClientCert: async (params: any) => {
    try {
      let csr = params.csrPem;
      let privateKey = '';
      if (!csr) {
        const material = await invoke<any>('cert_generate_csr', {
          subject: subjectFrom(params),
          algorithm: params.keySize === 4096 ? 'rsa4096' : 'rsa2048',
        });
        csr = material.csrPem;
        privateKey = material.privateKeyPem;
      }
      const certificate = await invoke<string>('cert_issue', {
        caCertificatePem: params.caCertPem,
        caPrivateKeyPem: params.caKeyPem,
        csrPem: csr,
        days: params.validityDays ?? 365,
        clientAuth: true,
      });
      return { success: true, certificate, privateKey, csr };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  parseCert: async (pem: string) => {
    try {
      const info = await invoke<any>('cert_parse', { pem });
      return {
        success: true,
        info: {
          subject: info.subject ? { CN: info.subject } : {},
          issuer: info.issuer ? { CN: info.issuer } : {},
          serialNumber: info.serial ?? '',
          validFrom: info.notBefore ? new Date(info.notBefore * 1000).toISOString() : '',
          validTo: info.notAfter ? new Date(info.notAfter * 1000).toISOString() : '',
          publicKey: { algorithm: info.keyAlgorithm ?? 'Unknown', size: 'N/A' },
          fingerprint256: info.fingerprintSha256 ?? '',
          fingerprint: '',
          extensions: [],
          isCA: Boolean(info.isCa),
          raw: pem,
        },
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },

  pingStart,
  pingStop: () => emit('ping:done'),
  onPingData: (cb: Listener) => on('ping:data', cb),
  onPingError: (cb: Listener) => on('ping:error', cb),
  onPingDone: (cb: Listener) => on('ping:done', cb),
  offPingListeners: (data?: Listener, error?: Listener, done?: Listener) => {
    off('ping:data', data);
    off('ping:error', error);
    off('ping:done', done);
  },
  tracertStart,
  tracertStop: () => emit('tracert:done'),
  onTracertData: (cb: Listener) => on('tracert:data', cb),
  onTracertError: (cb: Listener) => on('tracert:error', cb),
  onTracertDone: (cb: Listener) => on('tracert:done', cb),
  offTracertListeners: (data?: Listener, error?: Listener, done?: Listener) => {
    off('tracert:data', data);
    off('tracert:error', error);
    off('tracert:done', done);
  },

  mqttConnect: async (params: any) => {
    try {
      await ensureMqttBridge();
      const protocol = params.protocol ?? 'mqtt://';
      const websocket = protocol === 'ws://' || protocol === 'wss://';
      const path = params.path && params.path !== '/' ? params.path : '';
      // The connection form stores `/mqtt` for websocket brokers. mqtt/mqtts
      // URLs must not include that path, or the host rejects the address.
      const broker = websocket
        ? `${protocol}${params.host}:${params.port}${path}`
        : `${protocol}${params.host}:${params.port}`;
      const missing = (name?: string, pem?: string, encoded?: string) =>
        Boolean(name) && !pem && !encoded;
      if (missing(params.caFile, params.caPem, params.caDataB64)) {
        throw new Error('CA 文件已选择，但内容没有保存。请重新选择证书文件。');
      }
      if (missing(params.clientCert, params.clientCertPem, params.clientCertDataB64)) {
        throw new Error('客户端证书已选择，但内容没有保存。请重新选择证书文件。');
      }
      if (missing(params.clientKey, params.clientKeyPem, params.clientKeyDataB64)) {
        throw new Error('客户端私钥已选择，但内容没有保存。请重新选择 key 文件。');
      }
      const sessionId = await invoke<string>('mqtt_connect', {
        broker,
        clientId: params.clientId || null,
        username: params.username || null,
        password: params.password || null,
        keepAlive: params.keepAlive ?? 60,
        connectionId: params.id || null,
        connectTimeout: params.connectTimeout ?? 10,
        cleanSession: params.cleanStart !== false,
        sslSecure: params.sslSecure !== false,
        alpn: params.alpn || null,
        caPem: params.caPem || null,
        clientCertPem: params.clientCertPem || null,
        clientKeyPem: params.clientKeyPem || null,
        caDataB64: params.caDataB64 || null,
        clientCertDataB64: params.clientCertDataB64 || null,
        clientKeyDataB64: params.clientKeyDataB64 || null,
      });
      mqttSessions.set(params.id, sessionId);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
    }
  },
  mqttDisconnect: async (id: string) => {
    const sessionId = mqttSessions.get(id);
    if (!sessionId) return { ok: true };
    mqttSessions.delete(id);
    await invoke('mqtt_disconnect', { sessionId });
    return { ok: true };
  },
  mqttSubscribe: async (id: string, topic: string, qos: number) => {
    const sessionId = mqttSessions.get(id);
    if (!sessionId) return { ok: false };
    await invoke('mqtt_subscribe', { sessionId, topic, qos });
    return { ok: true };
  },
  mqttUnsubscribe: async () => ({ ok: true }),
  mqttPublish: async (id: string, topic: string, payload: string, qos: number, retain: boolean) => {
    const sessionId = mqttSessions.get(id);
    if (!sessionId) return { ok: false };
    await invoke('mqtt_publish', { sessionId, topic, payload, qos, retain });
    return { ok: true };
  },
  onMqttEvent: (cb: Listener) => {
    void ensureMqttBridge();
    return on('mqtt', cb);
  },
  offMqttEvent: (cb?: Listener) => off('mqtt', cb),

  httpRequest: async (params: any) => {
    try {
      const response = await fetch(params.url, {
        method: params.method ?? 'GET',
        headers: params.headers,
        body: params.body,
      });
      const data =
        params.responseType === 'json'
          ? await response.json()
          : params.responseType === 'arrayBuffer'
            ? await response.arrayBuffer()
            : await response.text();
      return { ok: true, status: response.status, headers: {}, data };
    } catch (error) {
      return {
        ok: false,
        error: { code: 'network_error', message: error instanceof Error ? error.message : String(error) },
      };
    }
  },

  wsServerStatus: () => invoke<any>('ws_server_status'),
  wsServerStart: (options: any) =>
    invoke('ws_server_start', {
      host: options.host,
      port: Number(options.port),
      path: options.path || '/',
      tls: Boolean(options.tls),
    }),
  wsServerStop: () => invoke('ws_server_stop'),
  wsServerSend: (options: any) =>
    invoke('ws_server_send', {
      clientId: options.clientId ?? null,
      broadcast: Boolean(options.broadcast),
      data: String(options.data ?? ''),
    }),
  wsServerKick: (options: any) => invoke('ws_server_kick', { clientId: options.clientId }),
  wsServerStressStart: () => invoke('ws_server_stress_start'),
  wsServerStressStop: () => invoke('ws_server_stress_stop'),
  onWsServerEvent: (cb: Listener) => {
    void ensureWsBridge();
    return on('ws-server', cb);
  },
  offWsServerEvent: (cb?: Listener) => off('ws-server', cb),
};

(window as any).electronAPI = api;
export {};
