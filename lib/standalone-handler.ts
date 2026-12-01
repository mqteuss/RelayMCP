import crypto from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {
  handleMcpJsonRpc,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
} from './mcp-core.ts';
import {
  clearConsoleLogs,
  getConsoleSnapshot,
  getMcpAuthConfig,
  getMcpToolCache,
  getTunnelSnapshotSync,
  getWorkspaceDir,
  recordMcpLog,
  rotateMcpToken,
  setActiveTargetPort,
  setMcpAuthRequired,
  startQuickTunnel,
  stopQuickTunnel,
  verifyPublicTunnelEndpoint,
} from './server-state.ts';
import {
  clearCollabBoard,
  postCollabMessage,
  readCollabBoard,
  updateSharedPlan,
  type CollabMessageStatus,
  type CollabSender,
  type PlanStepStatus,
} from './collab-store.ts';
import {isTunnelHost} from './tunnel-parser.ts';

export interface StandaloneHandlerOptions {
  /** Target local port forwarded by cloudflared (defaults to listening port or 3000). */
  targetPort?: number;
  /**
   * When true (e.g. inside Vite/Express middleware), only /mcp, /_tunnel, /tunnel,
   * and /api/{tunnel,collab} are intercepted; all other paths invoke next().
   */
  middlewareMode?: boolean;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, Mcp-Protocol-Version',
};

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function getHeader(req: IncomingMessage, name: string): string {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw.join(', ');
  return raw ?? '';
}

function isRequestViaTunnel(req: IncomingMessage): boolean {
  return (
    isTunnelHost(getHeader(req, 'x-forwarded-host')) ||
    isTunnelHost(getHeader(req, 'host'))
  );
}

function checkBearerAuth(req: IncomingMessage): boolean {
  const authConfig = getMcpAuthConfig();
  if (!authConfig.requireToken) {
    return true;
  }
  const authHeader = getHeader(req, 'authorization');
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const provided = Buffer.from(match[1].trim());
  const expected = Buffer.from(authConfig.token);
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('Payload too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

function renderStandaloneConsoleHtml(): string {
  return `<!doctype html>
<html lang="pt-BR" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>RelayMCP</title>
  <style>
    :root, [data-theme="light"] {
      color-scheme: light;
      --surface: #ffffff;
      --surface-2: #f9f9f9;
      --code-bg: #fcfcfc;
      --text: #0d0d0d;
      --text-2: #5d5d5d;
      --text-3: #8f8f8f;
      --border: rgb(13 13 13 / 10%);
      --border-strong: rgb(13 13 13 / 16%);
      --solid-bg: #181818;
      --solid-text: #ffffff;
      --success: #008635;
      --danger: #ba2623;
      --danger-soft: rgb(224 46 42 / 9%);
      --danger-border: rgb(224 46 42 / 22%);
      --switch-off: #dfdfdf;
      --switch-on: #181818;
    }
    [data-theme="dark"] {
      color-scheme: dark;
      --surface: #212121;
      --surface-2: #181818;
      --code-bg: #101010;
      --text: #ffffff;
      --text-2: #afafaf;
      --text-3: #8f8f8f;
      --border: rgb(255 255 255 / 12%);
      --border-strong: rgb(255 255 255 / 22%);
      --solid-bg: #f3f3f3;
      --solid-text: #0d0d0d;
      --success: #04b84c;
      --danger: #fa423e;
      --danger-soft: rgb(250 66 62 / 14%);
      --danger-border: rgb(250 66 62 / 28%);
      --switch-off: #414141;
      --switch-on: #0285ff;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--surface);
      color: var(--text);
      -webkit-font-smoothing: antialiased;
    }
    header {
      position: sticky; top: 0;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
    }
    .bar {
      max-width: 960px; margin: 0 auto; height: 56px; padding: 0 20px;
      display: flex; align-items: center; justify-content: space-between; gap: 16px;
    }
    .brand { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
    main { max-width: 960px; margin: 0 auto; padding: 32px 20px; }
    h1 { margin: 0 0 6px; font-size: 26px; font-weight: 600; letter-spacing: -0.02em; }
    p.sub { margin: 0 0 24px; font-size: 14px; color: var(--text-2); line-height: 1.5; }
    .grid { display: grid; grid-template-columns: 1.25fr 1fr; gap: 20px; }
    @media (max-width: 820px) { .grid { grid-template-columns: 1fr; } }
    .card {
      border: 1px solid var(--border); border-radius: 16px;
      background: var(--surface); overflow: hidden;
    }
    .card.alt { background: var(--surface-2); padding: 20px; display: flex; flex-direction: column; gap: 12px; }
    .row { padding: 18px 20px; border-bottom: 1px solid var(--border); }
    .row:last-child { border-bottom: 0; }
    .flex { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .label { font-size: 12px; color: var(--text-3); display: block; margin-bottom: 6px; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
    .status { font-size: 14px; font-weight: 600; }
    .status.ok { color: var(--success); }
    .status.err { color: var(--danger); }
    .meta { font-size: 12px; color: var(--text-3); margin-top: 4px; font-variant-numeric: tabular-nums; }
    button {
      display: inline-flex; align-items: center; justify-content: center;
      font: inherit; font-size: 12px; font-weight: 500; cursor: pointer;
      border-radius: 9999px; height: 32px; padding: 0 14px; white-space: nowrap;
      border: 1px solid var(--border-strong); background: transparent; color: var(--text);
      transition: transform 150ms ease, opacity 150ms ease;
    }
    button:active { transform: scale(0.97); }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.solid { background: var(--solid-bg); color: var(--solid-text); border-color: transparent; }
    button.danger { background: var(--danger-soft); border-color: var(--danger-border); color: var(--danger); }
    button.rect { border-radius: 8px; height: 28px; padding: 0 10px; }
    .codebox {
      border: 1px solid var(--border); border-radius: 8px; background: var(--code-bg);
      overflow: hidden;
    }
    .codehead {
      display: flex; align-items: center; justify-content: space-between;
      padding: 8px 12px; border-bottom: 1px solid var(--border);
      background: var(--surface-2); font-size: 12px; font-weight: 500;
    }
    pre {
      margin: 0; padding: 14px; overflow-x: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12.5px; line-height: 1.55;
    }
    .switch {
      width: 32px; height: 19px; padding: 0; border-radius: 9999px; border: 0;
      background: var(--switch-off); position: relative; transition: background 250ms;
    }
    .switch[aria-checked="true"] { background: var(--switch-on); }
    .switch::after {
      content: ""; position: absolute; top: 3px; left: 3px;
      width: 13px; height: 13px; border-radius: 9999px; background: #ffffff;
      transition: transform 250ms cubic-bezier(0.65, 0, 0.35, 1);
    }
    .switch[aria-checked="true"]::after { transform: translateX(13px); }
    .tokenbar {
      margin-top: 10px; padding: 8px 10px; border-radius: 8px;
      border: 1px solid var(--border); background: var(--surface-2);
      display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
    }
    .alert {
      margin-bottom: 16px; padding: 12px 14px; border-radius: 12px;
      border: 1px solid var(--danger-border); background: var(--danger-soft);
      color: var(--danger); font-size: 13px; display: none;
    }
    a { color: var(--text); word-break: break-all; }
  </style>
</head>
<body>
  <header>
    <div class="bar">
      <span class="brand">RelayMCP</span>
      <div class="flex">
        <button id="themeBtn" type="button" class="rect">Tema escuro</button>
        <button id="tunnelBtn" type="button" class="solid">Ligar túnel</button>
      </div>
    </div>
  </header>
  <main>
    <h1>Ponte MCP do Workspace</h1>
    <p class="sub">Servidor Node.js independente de framework (funciona com React/Vite, Next.js ou qualquer projeto) expondo 16 ferramentas em <code class="mono">/mcp</code>.</p>
    <div id="alert" class="alert" role="alert"></div>
    <div class="grid">
      <div class="card">
        <div class="row flex">
          <div>
            <div id="statusText" class="status">Túnel desconectado</div>
            <div id="metaText" class="meta">Carregando...</div>
          </div>
          <button id="verifyBtn" type="button" class="rect" style="display:none">Verificar ping</button>
        </div>
        <div class="row">
          <span class="label">Endpoint público (Quick Tunnel)</span>
          <div id="publicArea" class="flex"></div>
          <div id="verifyOut" class="meta"></div>
        </div>
        <div class="row">
          <span class="label">Endpoint local</span>
          <div class="flex">
            <code id="localUrl" class="mono"></code>
            <button id="copyLocalBtn" type="button" class="rect">Copiar</button>
          </div>
        </div>
        <div class="row">
          <div class="flex">
            <div>
              <div style="font-size:13px;font-weight:500">Proteção Bearer Token</div>
              <div class="meta">Exige cabeçalho Authorization em /mcp</div>
            </div>
            <button id="authSwitch" type="button" role="switch" aria-checked="false" aria-label="Proteção Bearer Token" class="switch"></button>
          </div>
          <div id="tokenWrap" class="tokenbar" style="display:none">
            <code id="tokenVal" class="mono"></code>
            <div class="flex">
              <button id="copyTokenBtn" type="button" class="rect">Copiar</button>
              <button id="rotateTokenBtn" type="button" class="rect">Girar</button>
            </div>
          </div>
        </div>
      </div>
      <div class="card alt">
        <div>
          <div style="font-size:14px;font-weight:600">Configuração do cliente MCP</div>
          <div class="meta">Cole este JSON no ChatGPT, Claude ou cliente MCP.</div>
        </div>
        <div class="codebox">
          <div class="codehead">
            <span>mcp-config.json</span>
            <button id="copyJsonBtn" type="button" class="rect">Copiar JSON</button>
          </div>
          <pre id="configPre"></pre>
        </div>
        <div class="meta">Arquivos <code class="mono">.env*</code> e <code class="mono">.git</code> bloqueados automaticamente.</div>
      </div>
    </div>
  </main>
  <script>
    let state = null;
    const $ = (id) => document.getElementById(id);
    const localMcp = () => location.origin + '/mcp';

    function buildConfig(url, token) {
      const cfg = { type: 'http', url };
      if (token) cfg.headers = { Authorization: 'Bearer ' + token };
      return JSON.stringify({ mcpServers: { 'relay-mcp': cfg } }, null, 2);
    }

    function showError(msg) {
      const el = $('alert');
      el.textContent = msg || '';
      el.style.display = msg ? 'block' : 'none';
    }

    function render() {
      if (!state) return;
      const t = state.tunnel;
      const connected = t.status === 'connected';
      const starting = t.status === 'starting';

      $('statusText').textContent = connected
        ? 'Quick Tunnel conectado'
        : starting ? 'Conectando à borda Cloudflare...'
        : t.status === 'error' ? 'Falha na conexão' : 'Túnel desconectado';
      $('statusText').className = 'status' + (connected ? ' ok' : t.status === 'error' ? ' err' : '');

      const parts = [state.workspaceRoot, 'cloudflared ' + (t.binaryReady ? 'pronto' : 'sob demanda')];
      if (t.protocol) parts.push(t.protocol);
      if (t.location) parts.push('Pop ' + t.location);
      $('metaText').textContent = parts.join(' · ');

      const btn = $('tunnelBtn');
      btn.disabled = false;
      if (connected || starting) {
        btn.textContent = 'Encerrar túnel';
        btn.className = 'danger';
      } else {
        btn.textContent = 'Ligar túnel';
        btn.className = 'solid';
      }

      $('verifyBtn').style.display = connected ? 'inline-flex' : 'none';

      const pub = $('publicArea');
      if (t.mcpUrl) {
        pub.innerHTML = '';
        const link = document.createElement('a');
        link.href = t.mcpUrl; link.target = '_blank'; link.rel = 'noreferrer';
        link.className = 'mono'; link.textContent = t.mcpUrl;
        const cp = document.createElement('button');
        cp.type = 'button'; cp.className = 'rect'; cp.textContent = 'Copiar URL';
        cp.onclick = () => copyText(cp, t.mcpUrl, 'Copiar URL');
        pub.append(link, cp);
      } else {
        pub.innerHTML = '<span class="meta">Clique em Ligar túnel para gerar uma URL *.trycloudflare.com/mcp.</span>';
      }

      $('localUrl').textContent = localMcp();
      $('authSwitch').setAttribute('aria-checked', String(Boolean(state.mcpAuth.requireToken)));
      $('tokenWrap').style.display = state.mcpAuth.requireToken && state.mcpAuth.token ? 'flex' : 'none';
      $('tokenVal').textContent = state.mcpAuth.token || '';

      const activeUrl = t.mcpUrl || localMcp();
      $('configPre').textContent = buildConfig(activeUrl, state.mcpAuth.requireToken ? state.mcpAuth.token : null);
      if (t.error) showError(t.error);
    }

    async function copyText(btn, text, orig) {
      await navigator.clipboard.writeText(text);
      btn.textContent = 'Copiado';
      setTimeout(() => { btn.textContent = orig; }, 1400);
    }

    async function refresh() {
      const r = await fetch('/api/tunnel', { cache: 'no-store' });
      if (r.ok) { state = await r.json(); render(); }
    }

    async function postAction(payload) {
      showError('');
      $('tunnelBtn').disabled = true;
      try {
        const r = await fetch('/api/tunnel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await r.json();
        if (!r.ok) { showError(data.error || 'Erro ao executar ação.'); return; }
        state = data;
        render();
        if (data.verification) {
          $('verifyOut').textContent = data.verification.ok
            ? 'Ping confirmado · HTTP ' + data.verification.statusCode + ' · ' + data.verification.latencyMs + ' ms'
            : 'Falha no ping: ' + data.verification.error;
        }
      } finally {
        $('tunnelBtn').disabled = false;
      }
    }

    $('tunnelBtn').onclick = () => {
      const active = state && (state.tunnel.status === 'connected' || state.tunnel.status === 'starting');
      postAction({ action: active ? 'stop' : 'start' });
    };
    $('verifyBtn').onclick = () => postAction({ action: 'verify' });
    $('authSwitch').onclick = () => postAction({ action: 'toggle_auth', requireToken: !(state && state.mcpAuth.requireToken) });
    $('rotateTokenBtn').onclick = () => postAction({ action: 'rotate_token' });
    $('copyLocalBtn').onclick = () => copyText($('copyLocalBtn'), localMcp(), 'Copiar');
    $('copyTokenBtn').onclick = () => copyText($('copyTokenBtn'), state.mcpAuth.token || '', 'Copiar');
    $('copyJsonBtn').onclick = () => copyText($('copyJsonBtn'), $('configPre').textContent, 'Copiar JSON');
    $('themeBtn').onclick = () => {
      const cur = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = cur;
      $('themeBtn').textContent = cur === 'dark' ? 'Tema claro' : 'Tema escuro';
    };

    refresh();
    setInterval(refresh, 4000);
  </script>
</body>
</html>`;
}

async function handleMcpEndpoint(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  const started = Date.now();
  const source: 'local' | 'tunnel' = isRequestViaTunnel(req)
    ? 'tunnel'
    : 'local';

  if (!checkBearerAuth(req)) {
    if (method === 'POST') {
      recordMcpLog({
        method: 'unauthorized',
        source,
        statusCode: 401,
        durationMs: Date.now() - started,
      });
    }
    sendJson(
      res,
      401,
      {
        jsonrpc: '2.0',
        id: null,
        error: {code: -32001, message: 'Unauthorized: Bearer token required.'},
      },
      CORS_HEADERS,
    );
    return;
  }

  if (method === 'DELETE') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (method === 'GET') {
    const accept = getHeader(req, 'accept');
    if (accept.includes('text/event-stream')) {
      res.writeHead(200, {
        ...CORS_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(
        `event: endpoint\ndata: ${JSON.stringify({
          serverInfo: MCP_SERVER_INFO,
          protocolVersion: MCP_PROTOCOL_VERSION,
          transport: 'streamable-http',
        })}\n\n`,
      );
      const timer = setInterval(() => {
        if (!res.writableEnded) {
          res.write(': keepalive\n\n');
        }
      }, 15000);
      req.on('close', () => clearInterval(timer));
      return;
    }

    sendJson(
      res,
      200,
      {
        name: MCP_SERVER_INFO.name,
        version: MCP_SERVER_INFO.version,
        protocolVersion: MCP_PROTOCOL_VERSION,
        transport: 'streamable-http',
        endpoint: '/mcp',
      },
      CORS_HEADERS,
    );
    return;
  }

  if (method !== 'POST') {
    sendJson(res, 405, {error: 'Method not allowed.'}, CORS_HEADERS);
    return;
  }

  let payload: unknown;
  try {
    payload = await readJsonBody(req);
  } catch {
    recordMcpLog({
      method: 'parse_error',
      source,
      statusCode: 400,
      durationMs: Date.now() - started,
    });
    sendJson(
      res,
      400,
      {
        jsonrpc: '2.0',
        id: null,
        error: {code: -32700, message: 'Parse error: invalid JSON body.'},
      },
      CORS_HEADERS,
    );
    return;
  }

  const output = await handleMcpJsonRpc(payload, {
    workspaceDir: getWorkspaceDir(),
    cache: getMcpToolCache(),
    getTunnelSnapshot: getTunnelSnapshotSync,
  });

  const sessionId = getHeader(req, 'mcp-session-id') || crypto.randomUUID();
  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    'Mcp-Session-Id': sessionId,
    'Mcp-Protocol-Version': MCP_PROTOCOL_VERSION,
  };

  recordMcpLog({
    method: output.methodName,
    toolName: output.toolName,
    cacheHit: output.cacheHit,
    source,
    statusCode: output.status,
    durationMs: Date.now() - started,
  });

  if (output.body === null) {
    res.writeHead(output.status, headers);
    res.end();
    return;
  }

  const accept = getHeader(req, 'accept');
  const wantsSseOnly =
    accept.includes('text/event-stream') && !accept.includes('application/json');

  if (wantsSseOnly) {
    res.writeHead(output.status, {
      ...headers,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    });
    res.end(`event: message\ndata: ${JSON.stringify(output.body)}\n\n`);
    return;
  }

  sendJson(res, output.status, output.body, headers);
}

async function handleTunnelApi(
  req: IncomingMessage,
  res: ServerResponse,
  targetPort?: number,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const viaTunnel = isRequestViaTunnel(req);

  if (method === 'GET') {
    const snapshot = await getConsoleSnapshot(!viaTunnel);
    sendJson(res, 200, snapshot);
    return;
  }

  if (method !== 'POST') {
    sendJson(res, 405, {error: 'Method not allowed.'});
    return;
  }

  if (viaTunnel) {
    sendJson(res, 403, {
      error: 'Tunnel control API cannot be mutated from the public tunnel host.',
    });
    return;
  }

  let body: {action?: string; requireToken?: boolean};
  try {
    body = (await readJsonBody(req)) as {
      action?: string;
      requireToken?: boolean;
    };
  } catch {
    sendJson(res, 400, {error: 'Invalid JSON payload.'});
    return;
  }

  switch (body.action) {
    case 'start':
      await startQuickTunnel(targetPort);
      sendJson(res, 200, await getConsoleSnapshot(true));
      return;
    case 'stop':
      await stopQuickTunnel();
      sendJson(res, 200, await getConsoleSnapshot(true));
      return;
    case 'verify': {
      const verification = await verifyPublicTunnelEndpoint();
      const snapshot = await getConsoleSnapshot(true);
      sendJson(res, 200, {...snapshot, verification});
      return;
    }
    case 'toggle_auth':
      setMcpAuthRequired(Boolean(body.requireToken));
      sendJson(res, 200, await getConsoleSnapshot(true));
      return;
    case 'rotate_token':
      rotateMcpToken();
      sendJson(res, 200, await getConsoleSnapshot(true));
      return;
    case 'clear_logs':
      clearConsoleLogs();
      sendJson(res, 200, await getConsoleSnapshot(true));
      return;
    default:
      sendJson(res, 400, {
        error: `Unsupported action: ${String(body.action ?? '')}`,
      });
  }
}

async function handleCollabApi(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const workspaceDir = getWorkspaceDir();

  if (method === 'GET') {
    sendJson(res, 200, await readCollabBoard(workspaceDir));
    return;
  }

  if (method !== 'POST') {
    sendJson(res, 405, {error: 'Method not allowed.'});
    return;
  }

  if (isRequestViaTunnel(req)) {
    sendJson(res, 403, {
      error: 'Use /mcp tools to collaborate from external tunnel clients.',
    });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = (await readJsonBody(req)) as Record<string, unknown>;
  } catch {
    sendJson(res, 400, {error: 'Invalid JSON body.'});
    return;
  }

  if (body.action === 'clear') {
    await clearCollabBoard(workspaceDir);
    sendJson(res, 200, await readCollabBoard(workspaceDir));
    return;
  }

  if (body.action === 'update_plan') {
    const rawSteps = Array.isArray(body.steps) ? body.steps : [];
    const steps = rawSteps
      .filter((s): s is {step: string; status?: string} =>
        Boolean(
          s &&
            typeof s === 'object' &&
            typeof (s as {step?: unknown}).step === 'string',
        ),
      )
      .map((s) => ({
        step: s.step.trim(),
        status: (s.status === 'in_progress' || s.status === 'completed'
          ? s.status
          : 'pending') as PlanStepStatus,
      }));
    await updateSharedPlan(workspaceDir, {
      actor: (body.actor === 'chatgpt' || body.actor === 'gemini'
        ? body.actor
        : 'user') as CollabSender,
      explanation:
        typeof body.explanation === 'string' ? body.explanation : undefined,
      steps,
    });
    sendJson(res, 200, await readCollabBoard(workspaceDir));
    return;
  }

  const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!topic || !message) {
    sendJson(res, 400, {error: 'Topic and message are required.'});
    return;
  }

  const sender: CollabSender =
    body.sender === 'chatgpt' || body.sender === 'gemini'
      ? body.sender
      : 'user';
  const status: CollabMessageStatus =
    body.status === 'question' ||
    body.status === 'handoff' ||
    body.status === 'done'
      ? body.status
      : 'info';
  const relatedFiles = Array.isArray(body.relatedFiles)
    ? body.relatedFiles.filter((f): f is string => typeof f === 'string')
    : [];

  await postCollabMessage(workspaceDir, {
    sender,
    topic,
    message,
    status,
    relatedFiles,
  });
  sendJson(res, 200, await readCollabBoard(workspaceDir));
}

/**
 * Framework-agnostic HTTP handler / middleware for RelayMCP.
 * Works directly with Node's `http.createServer`, Express (`app.use`), or Vite's
 * `configureServer(server => server.middlewares.use(...))`.
 */
export function createTunnelMcpHandler(
  options: StandaloneHandlerOptions = {},
): (
  req: IncomingMessage,
  res: ServerResponse,
  next?: () => void,
) => Promise<void> {
  const {targetPort, middlewareMode = false} = options;
  if (targetPort !== undefined) {
    setActiveTargetPort(targetPort);
  }

  return async (req, res, next) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;

    if (pathname === '/mcp') {
      await handleMcpEndpoint(req, res);
      return;
    }
    if (pathname === '/api/tunnel') {
      await handleTunnelApi(req, res, targetPort);
      return;
    }
    if (pathname === '/api/collab') {
      await handleCollabApi(req, res);
      return;
    }
    if (
      pathname === '/_tunnel' ||
      pathname === '/tunnel' ||
      (!middlewareMode && pathname === '/')
    ) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(renderStandaloneConsoleHtml());
      return;
    }

    if (next) {
      next();
      return;
    }

    sendJson(res, 404, {error: 'Not found'});
  };
}
