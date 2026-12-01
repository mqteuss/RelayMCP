import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync, {constants as fsConstants} from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {parseCloudflaredLine} from './tunnel-parser.ts';
import {McpToolCache, type CacheSnapshotStats} from './mcp-cache.ts';
import {readCollabBoard, type CollabBoardState} from './collab-store.ts';

export type TunnelStatus = 'disconnected' | 'starting' | 'connected' | 'error';

export interface TunnelLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface McpRequestLog {
  id: string;
  timestamp: string;
  method: string;
  toolName?: string;
  cacheHit?: boolean;
  source: 'local' | 'tunnel';
  statusCode: number;
  durationMs: number;
}

export interface TunnelStateSnapshot {
  status: TunnelStatus;
  url: string | null;
  mcpUrl: string | null;
  location: string | null;
  protocol: string | null;
  connectorId: string | null;
  pid: number | null;
  startedAt: string | null;
  error: string | null;
  binaryReady: boolean;
  logs: TunnelLogEntry[];
}

interface PersistedStateFile {
  targetPort?: string;
  tunnel: Omit<TunnelStateSnapshot, 'binaryReady' | 'logs'>;
  mcpAuth: {
    requireToken: boolean;
    token: string;
  };
}

interface InternalStore {
  manualStop: boolean;
  targetPort: string;
  workspaceDir: string | null;
  lastDiskSyncAt: number;
  tunnel: Omit<TunnelStateSnapshot, 'binaryReady'>;
  mcpAuth: {
    requireToken: boolean;
    token: string;
  };
  mcpLogs: McpRequestLog[];
  mcpCache: McpToolCache;
}

const CLOUDFLARED_FALLBACK_BIN_PATH = path.join(os.tmpdir(), 'cloudflared');
const DISK_SYNC_THROTTLE_MS = 1000;

const globalForTunnel = globalThis as typeof globalThis & {
  __tunnelMcpStore?: InternalStore;
};

export function resolveTargetPort(portOverride?: string | number): string {
  const raw = String(
    portOverride ??
      globalForTunnel.__tunnelMcpStore?.targetPort ??
      process.env.TUNNEL_TARGET_PORT ??
      process.env.TUNNEL_MCP_PORT ??
      process.env.PORT ??
      process.env.DEFAULT_APP_PORT ??
      '3000',
  ).trim();
  return /^\d+$/.test(raw) ? raw : '3000';
}

export function getPortScopedPaths(port: string | number): {
  statePath: string;
  logPath: string;
} {
  const safePort = String(port).replace(/[^0-9]/g, '') || '3000';
  return {
    statePath: path.join(os.tmpdir(), `relay-mcp-state-${safePort}.json`),
    logPath: path.join(os.tmpdir(), `cloudflared-${safePort}.log`),
  };
}

export function resolveCloudflaredDownloadUrl(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === 'linux') {
    const map: Record<string, string> = {
      x64: 'cloudflared-linux-amd64',
      arm64: 'cloudflared-linux-arm64',
      arm: 'cloudflared-linux-arm',
      ia32: 'cloudflared-linux-386',
    };
    const asset = map[arch];
    return asset
      ? `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`
      : null;
  }
  return null;
}

async function findSystemCloudflared(): Promise<string | null> {
  const binName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      await fs.access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // continue scanning PATH
    }
  }
  return null;
}

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function parseCloudflaredLogContent(raw: string): {
  logs: TunnelLogEntry[];
  url: string | null;
  mcpUrl: string | null;
  location: string | null;
  protocol: string | null;
  connectorId: string | null;
} {
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const recent = lines.slice(-100);
  let url: string | null = null;
  let mcpUrl: string | null = null;
  let location: string | null = null;
  let protocol: string | null = null;
  let connectorId: string | null = null;

  const logs: TunnelLogEntry[] = recent.map((line, idx) => {
    const parsed = parseCloudflaredLine(line);
    if (parsed.tunnelUrl) {
      url = parsed.tunnelUrl;
      mcpUrl = `${parsed.tunnelUrl}/mcp`;
    }
    if (parsed.connectorId) connectorId = parsed.connectorId;
    if (parsed.location) location = parsed.location;
    if (parsed.protocol) protocol = parsed.protocol;

    const level: TunnelLogEntry['level'] = parsed.errorMessage
      ? 'error'
      : /\bWRN\b/.test(line)
        ? 'warn'
        : 'info';

    const tsMatch = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)/);
    return {
      id: `log-${idx}`,
      timestamp: tsMatch ? tsMatch[1] : new Date().toISOString(),
      level,
      message: line.trim(),
    };
  });

  return {logs, url, mcpUrl, location, protocol, connectorId};
}

function loadPersistedStateSync(statePath: string): PersistedStateFile | null {
  try {
    const raw = fsSync.readFileSync(statePath, 'utf8');
    return JSON.parse(raw) as PersistedStateFile;
  } catch {
    return null;
  }
}

function savePersistedStateSync(store: InternalStore): void {
  const {statePath} = getPortScopedPaths(store.targetPort);
  try {
    const payload: PersistedStateFile = {
      targetPort: store.targetPort,
      tunnel: {
        status: store.tunnel.status,
        url: store.tunnel.url,
        mcpUrl: store.tunnel.mcpUrl,
        location: store.tunnel.location,
        protocol: store.tunnel.protocol,
        connectorId: store.tunnel.connectorId,
        pid: store.tunnel.pid,
        startedAt: store.tunnel.startedAt,
        error: store.tunnel.error,
      },
      mcpAuth: {
        requireToken: store.mcpAuth.requireToken,
        token: store.mcpAuth.token,
      },
    };
    fsSync.writeFileSync(statePath, JSON.stringify(payload, null, 2), 'utf8');
  } catch {
    // ignore /tmp write failure
  }
}

function syncTunnelFromDisk(store: InternalStore, force = false): void {
  const now = Date.now();
  if (!force && now - store.lastDiskSyncAt < DISK_SYNC_THROTTLE_MS) {
    return;
  }
  store.lastDiskSyncAt = now;

  const {statePath, logPath} = getPortScopedPaths(store.targetPort);
  const persisted = loadPersistedStateSync(statePath);
  if (persisted?.mcpAuth) {
    store.mcpAuth.requireToken = Boolean(persisted.mcpAuth.requireToken);
    if (typeof persisted.mcpAuth.token === 'string' && persisted.mcpAuth.token) {
      store.mcpAuth.token = persisted.mcpAuth.token;
    }
  }

  const candidatePid = store.tunnel.pid ?? persisted?.tunnel?.pid ?? null;
  if (!candidatePid) {
    return;
  }

  if (!isProcessAlive(candidatePid)) {
    if (
      store.tunnel.status === 'connected' ||
      store.tunnel.status === 'starting'
    ) {
      store.tunnel.status = store.manualStop ? 'disconnected' : 'error';
      store.tunnel.error = store.manualStop
        ? null
        : 'O processo cloudflared encerrou inesperadamente.';
      store.tunnel.pid = null;
      if (store.manualStop) {
        store.tunnel.url = null;
        store.tunnel.mcpUrl = null;
        store.tunnel.location = null;
        store.tunnel.protocol = null;
        store.tunnel.connectorId = null;
      }
      savePersistedStateSync(store);
    }
    return;
  }

  // Process is alive! Sync latest details from port-scoped cloudflared log
  store.tunnel.pid = candidatePid;
  if (!store.tunnel.startedAt && persisted?.tunnel?.startedAt) {
    store.tunnel.startedAt = persisted.tunnel.startedAt;
  }
  try {
    const rawLog = fsSync.readFileSync(logPath, 'utf8');
    const parsed = parseCloudflaredLogContent(rawLog);
    store.tunnel.logs = parsed.logs;
    if (parsed.url) {
      store.tunnel.url = parsed.url;
      store.tunnel.mcpUrl = parsed.mcpUrl;
    }
    if (parsed.location) store.tunnel.location = parsed.location;
    if (parsed.protocol) store.tunnel.protocol = parsed.protocol;
    if (parsed.connectorId) store.tunnel.connectorId = parsed.connectorId;
    if (store.tunnel.url && store.tunnel.location) {
      store.tunnel.status = 'connected';
      store.tunnel.error = null;
    } else if (store.tunnel.status === 'disconnected') {
      store.tunnel.status = 'starting';
    }
  } catch {
    if (persisted?.tunnel) {
      store.tunnel.status = persisted.tunnel.status;
      store.tunnel.url = persisted.tunnel.url;
      store.tunnel.mcpUrl = persisted.tunnel.mcpUrl;
      store.tunnel.location = persisted.tunnel.location;
      store.tunnel.protocol = persisted.tunnel.protocol;
      store.tunnel.connectorId = persisted.tunnel.connectorId;
    }
  }
}

function getStore(): InternalStore {
  if (!globalForTunnel.__tunnelMcpStore) {
    const targetPort = resolveTargetPort();
    const {statePath} = getPortScopedPaths(targetPort);
    const persisted = loadPersistedStateSync(statePath);
    const store: InternalStore = {
      manualStop: false,
      targetPort,
      workspaceDir: process.env.TUNNEL_WORKSPACE_DIR
        ? path.resolve(process.env.TUNNEL_WORKSPACE_DIR)
        : null,
      lastDiskSyncAt: 0,
      tunnel: {
        status: persisted?.tunnel?.status ?? 'disconnected',
        url: persisted?.tunnel?.url ?? null,
        mcpUrl: persisted?.tunnel?.mcpUrl ?? null,
        location: persisted?.tunnel?.location ?? null,
        protocol: persisted?.tunnel?.protocol ?? null,
        connectorId: persisted?.tunnel?.connectorId ?? null,
        pid: persisted?.tunnel?.pid ?? null,
        startedAt: persisted?.tunnel?.startedAt ?? null,
        error: persisted?.tunnel?.error ?? null,
        logs: [],
      },
      mcpAuth: {
        requireToken: persisted?.mcpAuth?.requireToken ?? false,
        token:
          persisted?.mcpAuth?.token || crypto.randomBytes(16).toString('hex'),
      },
      mcpLogs: [],
      mcpCache: new McpToolCache(200),
    };
    syncTunnelFromDisk(store, true);
    savePersistedStateSync(store);
    globalForTunnel.__tunnelMcpStore = store;
  } else if (!globalForTunnel.__tunnelMcpStore.mcpCache) {
    globalForTunnel.__tunnelMcpStore.mcpCache = new McpToolCache(200);
  }
  return globalForTunnel.__tunnelMcpStore;
}

export function setActiveTargetPort(port: string | number): void {
  const nextPort = resolveTargetPort(port);
  const store = getStore();
  if (store.targetPort !== nextPort) {
    store.targetPort = nextPort;
    store.tunnel = {
      status: 'disconnected',
      url: null,
      mcpUrl: null,
      location: null,
      protocol: null,
      connectorId: null,
      pid: null,
      startedAt: null,
      error: null,
      logs: [],
    };
    syncTunnelFromDisk(store, true);
  }
}

export function setWorkspaceDir(dir: string): void {
  const store = getStore();
  store.workspaceDir = path.resolve(dir);
}

export function configureMcpAuth(options: {
  requireToken?: boolean;
  token?: string;
}): {requireToken: boolean; token: string} {
  const store = getStore();
  if (typeof options.requireToken === 'boolean') {
    store.mcpAuth.requireToken = options.requireToken;
  }
  if (typeof options.token === 'string' && options.token.trim().length > 0) {
    store.mcpAuth.token = options.token.trim();
  }
  savePersistedStateSync(store);
  return store.mcpAuth;
}

export function getMcpToolCache(): McpToolCache {
  return getStore().mcpCache;
}

export function recordMcpLog(entry: Omit<McpRequestLog, 'id' | 'timestamp'>) {
  const store = getStore();
  store.mcpLogs.unshift({
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    ...entry,
  });
  if (store.mcpLogs.length > 50) {
    store.mcpLogs.length = 50;
  }
}

export function getWorkspaceDir(): string {
  const store = getStore();
  return store.workspaceDir ?? process.cwd();
}

export async function resolveCloudflaredBinaryPath(): Promise<string | null> {
  const systemBin = await findSystemCloudflared();
  if (systemBin) return systemBin;
  try {
    await fs.access(CLOUDFLARED_FALLBACK_BIN_PATH, fsConstants.X_OK);
    return CLOUDFLARED_FALLBACK_BIN_PATH;
  } catch {
    return null;
  }
}

export async function isCloudflaredBinaryReady(): Promise<boolean> {
  return (await resolveCloudflaredBinaryPath()) !== null;
}

export async function ensureCloudflaredBinary(): Promise<string> {
  const existing = await resolveCloudflaredBinaryPath();
  if (existing) {
    return existing;
  }
  const downloadUrl = resolveCloudflaredDownloadUrl();
  if (!downloadUrl) {
    throw new Error(
      `cloudflared não encontrado no PATH e sem binário direto automático para ${process.platform}/${process.arch}. Instale cloudflared localmente (ex.: brew install cloudflared).`,
    );
  }
  const res = await fetch(downloadUrl, {redirect: 'follow'});
  if (!res.ok) {
    throw new Error(
      `Failed to download cloudflared binary (HTTP ${res.status}).`,
    );
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  const tmpPath = `${CLOUDFLARED_FALLBACK_BIN_PATH}.tmp.${process.pid}`;
  await fs.writeFile(tmpPath, buffer);
  await fs.chmod(tmpPath, 0o755);
  await fs.rename(tmpPath, CLOUDFLARED_FALLBACK_BIN_PATH);
  return CLOUDFLARED_FALLBACK_BIN_PATH;
}

export async function getConsoleSnapshot(includeToken = true): Promise<{
  tunnel: TunnelStateSnapshot;
  mcpAuth: {requireToken: boolean; token: string | null};
  mcpLogs: McpRequestLog[];
  workspaceRoot: string;
  cacheStats: CacheSnapshotStats;
  collabBoard: CollabBoardState;
}> {
  const store = getStore();
  syncTunnelFromDisk(store);
  const binaryReady = await isCloudflaredBinaryReady();
  const workspaceRoot = getWorkspaceDir();
  const collabBoard = await readCollabBoard(workspaceRoot);
  return {
    tunnel: {
      ...store.tunnel,
      binaryReady,
      logs: [...store.tunnel.logs],
    } satisfies TunnelStateSnapshot,
    mcpAuth: {
      requireToken: store.mcpAuth.requireToken,
      token: includeToken ? store.mcpAuth.token : null,
    },
    mcpLogs: [...store.mcpLogs],
    workspaceRoot,
    cacheStats: store.mcpCache.getStats(),
    collabBoard,
  };
}

export function getTunnelSnapshotSync() {
  const store = getStore();
  syncTunnelFromDisk(store);
  return {
    status: store.tunnel.status,
    url: store.tunnel.url,
    mcpUrl: store.tunnel.mcpUrl,
    location: store.tunnel.location,
    protocol: store.tunnel.protocol,
  };
}

export function getMcpAuthConfig() {
  return getStore().mcpAuth;
}

export function setMcpAuthRequired(requireToken: boolean) {
  const store = getStore();
  store.mcpAuth.requireToken = requireToken;
  savePersistedStateSync(store);
  return store.mcpAuth;
}

export function rotateMcpToken() {
  const store = getStore();
  store.mcpAuth.token = crypto.randomBytes(16).toString('hex');
  savePersistedStateSync(store);
  return store.mcpAuth;
}

export function clearConsoleLogs() {
  const store = getStore();
  store.tunnel.logs = [];
  store.mcpLogs = [];
  const {logPath} = getPortScopedPaths(store.targetPort);
  try {
    fsSync.writeFileSync(logPath, '', 'utf8');
  } catch {
    // ignore
  }
}

export async function startQuickTunnel(
  portOverride?: string | number,
): Promise<TunnelStateSnapshot> {
  if (portOverride !== undefined) {
    setActiveTargetPort(portOverride);
  }
  const store = getStore();
  syncTunnelFromDisk(store, true);

  if (
    store.tunnel.pid &&
    isProcessAlive(store.tunnel.pid) &&
    (store.tunnel.status === 'connected' || store.tunnel.status === 'starting')
  ) {
    return (await getConsoleSnapshot(true)).tunnel;
  }

  store.manualStop = false;
  store.tunnel = {
    status: 'starting',
    url: null,
    mcpUrl: null,
    location: null,
    protocol: null,
    connectorId: null,
    pid: null,
    startedAt: new Date().toISOString(),
    error: null,
    logs: [],
  };
  savePersistedStateSync(store);

  let binaryPath: string;
  try {
    binaryPath = await ensureCloudflaredBinary();
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'Unable to prepare cloudflared.';
    store.tunnel.status = 'error';
    store.tunnel.error = msg;
    savePersistedStateSync(store);
    return (await getConsoleSnapshot(true)).tunnel;
  }

  const targetPort = resolveTargetPort(portOverride ?? store.targetPort);
  const {logPath} = getPortScopedPaths(targetPort);
  fsSync.writeFileSync(
    logPath,
    `Starting detached cloudflared -> http://127.0.0.1:${targetPort} (http2)\n`,
    'utf8',
  );
  const logFd = fsSync.openSync(logPath, 'a');

  const child = spawn(
    binaryPath,
    [
      'tunnel',
      '--url',
      `http://127.0.0.1:${targetPort}`,
      '--protocol',
      'http2',
      '--no-autoupdate',
    ],
    {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    },
  );
  fsSync.closeSync(logFd);
  child.unref();

  store.tunnel.pid = child.pid ?? null;
  savePersistedStateSync(store);

  const deadline = Date.now() + 18000;
  while (Date.now() < deadline) {
    syncTunnelFromDisk(store, true);
    if (store.tunnel.status === 'connected') {
      savePersistedStateSync(store);
      return (await getConsoleSnapshot(true)).tunnel;
    }
    if (store.tunnel.pid && !isProcessAlive(store.tunnel.pid)) {
      store.tunnel.status = 'error';
      store.tunnel.error =
        'cloudflared encerrou durante a inicialização. Verifique os logs.';
      store.tunnel.pid = null;
      savePersistedStateSync(store);
      return (await getConsoleSnapshot(true)).tunnel;
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  syncTunnelFromDisk(store, true);
  if (store.tunnel.url) {
    store.tunnel.status = 'connected';
  } else {
    store.tunnel.status = 'error';
    store.tunnel.error = 'Timed out waiting for Cloudflare Quick Tunnel URL.';
  }
  savePersistedStateSync(store);
  return (await getConsoleSnapshot(true)).tunnel;
}

export async function stopQuickTunnel(): Promise<TunnelStateSnapshot> {
  const store = getStore();
  syncTunnelFromDisk(store, true);
  store.manualStop = true;
  const pid = store.tunnel.pid;

  if (pid && isProcessAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore
    }
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await new Promise((r) => setTimeout(r, 150));
    }
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  }

  store.tunnel = {
    status: 'disconnected',
    url: null,
    mcpUrl: null,
    location: null,
    protocol: null,
    connectorId: null,
    pid: null,
    startedAt: null,
    error: null,
    logs: store.tunnel.logs,
  };
  savePersistedStateSync(store);
  return (await getConsoleSnapshot(true)).tunnel;
}

async function resolveViaCloudflareDoh(hostname: string): Promise<string | null> {
  const candidates = hostname.endsWith('.trycloudflare.com')
    ? [hostname, 'api.trycloudflare.com']
    : [hostname];

  for (const target of candidates) {
    try {
      const res = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(target)}&type=A`,
        {
          headers: {Accept: 'application/dns-json'},
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!res.ok) continue;
      const data = (await res.json()) as {
        Answer?: Array<{type: number; data: string}>;
      };
      const aRecord = data.Answer?.find((ans) => ans.type === 1 && ans.data);
      if (aRecord?.data) {
        return aRecord.data;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function postHttpsWithResolvedIp(
  targetUrl: URL,
  ip: string,
  headers: Record<string, string>,
  payload: string,
): Promise<{statusCode: number; bodyText: string}> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: ip,
        port: 443,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: 'POST',
        servername: targetUrl.hostname,
        headers: {
          ...headers,
          Host: targetUrl.hostname,
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 12000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('Verification request timed out.'));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

export async function verifyPublicTunnelEndpoint(): Promise<{
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  url: string | null;
  error: string | null;
}> {
  const store = getStore();
  const mcpUrl = store.tunnel.mcpUrl;
  if (!mcpUrl || store.tunnel.status !== 'connected') {
    return {
      ok: false,
      statusCode: null,
      latencyMs: 0,
      url: null,
      error: 'Quick Tunnel is not currently connected.',
    };
  }

  const started = Date.now();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (store.mcpAuth.requireToken) {
    headers.Authorization = `Bearer ${store.mcpAuth.token}`;
  }
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 'tunnel-verify',
    method: 'ping',
  });

  let lastStatusCode: number | null = null;
  let lastError = 'Verification request failed.';

  for (let attempt = 0; attempt < 7; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 2000));
    }
    try {
      let statusCode: number;
      let bodyText: string;

      try {
        const res = await fetch(mcpUrl, {
          method: 'POST',
          headers,
          body: payload,
          signal: AbortSignal.timeout(8000),
        });
        statusCode = res.status;
        bodyText = await res.text();
      } catch (directErr) {
        const parsedUrl = new URL(mcpUrl);
        const edgeIp = await resolveViaCloudflareDoh(parsedUrl.hostname);
        if (!edgeIp) {
          throw directErr;
        }
        const fallbackRes = await postHttpsWithResolvedIp(
          parsedUrl,
          edgeIp,
          headers,
          payload,
        );
        statusCode = fallbackRes.statusCode;
        bodyText = fallbackRes.bodyText;
      }

      lastStatusCode = statusCode;
      if (statusCode >= 200 && statusCode < 300) {
        const json = JSON.parse(bodyText) as {
          jsonrpc?: string;
          error?: {message?: string};
        };
        if (json.error) {
          return {
            ok: false,
            statusCode,
            latencyMs: Date.now() - started,
            url: mcpUrl,
            error: json.error.message || 'MCP JSON-RPC error',
          };
        }
        return {
          ok: true,
          statusCode,
          latencyMs: Date.now() - started,
          url: mcpUrl,
          error: null,
        };
      }
      lastError = `Public endpoint returned HTTP ${statusCode}`;
    } catch (err) {
      lastError =
        err instanceof Error ? err.message : 'Verification request failed.';
    }
  }

  return {
    ok: false,
    statusCode: lastStatusCode,
    latencyMs: Date.now() - started,
    url: mcpUrl,
    error: lastError,
  };
}
