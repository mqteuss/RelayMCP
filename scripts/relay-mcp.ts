#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import {cleanupAllExecSessions} from '../lib/exec-sessions.ts';
import {createTunnelMcpHandler} from '../lib/standalone-handler.ts';
import {
  configureMcpAuth,
  getMcpAuthConfig,
  getWorkspaceDir,
  setActiveTargetPort,
  setWorkspaceDir,
  startQuickTunnel,
  stopQuickTunnel,
} from '../lib/server-state.ts';

interface CliOptions {
  port: number;
  autostart: boolean;
  requireAuth: boolean;
  token?: string;
  workspace?: string;
  help: boolean;
}

function printHelp(): void {
  console.log(`RelayMCP (Bun / Node 22+)

Uso:
  bun scripts/relay-mcp.ts [opções]
  node scripts/relay-mcp.ts [opções]

Opções:
  -p, --port <N>         Porta HTTP local (padrão: 3001 ou PORT/TUNNEL_MCP_PORT)
  -w, --workspace <dir>  Raiz do Workspace exposto no /mcp (padrão: process.cwd())
      --autostart        Inicia o Cloudflare Quick Tunnel automaticamente
      --auth             Exige Authorization: Bearer <token> em /mcp
      --token <valor>    Define token Bearer específico (ativa --auth)
  -h, --help             Mostra esta ajuda`);
}

function parseArgs(argv: string[]): CliOptions {
  let port = Number(process.env.TUNNEL_MCP_PORT || process.env.PORT || 3001);
  let autostart = process.env.TUNNEL_AUTOSTART === '1';
  let requireAuth = process.env.TUNNEL_REQUIRE_TOKEN === '1';
  let token = process.env.TUNNEL_AUTH_TOKEN || undefined;
  let workspace = process.env.TUNNEL_WORKSPACE_DIR || undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) {
        port = parsed;
      }
      i++;
    } else if ((arg === '--workspace' || arg === '-w') && argv[i + 1]) {
      workspace = path.resolve(argv[i + 1]);
      i++;
    } else if (arg === '--autostart') {
      autostart = true;
    } else if (arg === '--auth') {
      requireAuth = true;
    } else if (arg === '--token' && argv[i + 1]) {
      token = argv[i + 1];
      requireAuth = true;
      i++;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    }
  }

  return {port, autostart, requireAuth, token, workspace, help};
}

const cli = parseArgs(process.argv.slice(2));
if (cli.help) {
  printHelp();
  process.exit(0);
}

setActiveTargetPort(cli.port);
if (cli.workspace) {
  setWorkspaceDir(cli.workspace);
}
configureMcpAuth({
  requireToken: cli.requireAuth || Boolean(cli.token),
  token: cli.token,
});

const handler = createTunnelMcpHandler({targetPort: cli.port});

const server = http.createServer((req, res) => {
  void handler(req, res).catch((err) => {
    if (!res.headersSent) {
      res.writeHead(500, {'Content-Type': 'application/json; charset=utf-8'});
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : 'Internal server error',
        }),
      );
    }
  });
});

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  cleanupAllExecSessions();
  try {
    await stopQuickTunnel();
  } catch {
    // Ignore tunnel teardown errors on exit.
  }
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', () => {
  void shutdown();
});
process.on('SIGTERM', () => {
  void shutdown();
});

server.listen(cli.port, '0.0.0.0', async () => {
  const auth = getMcpAuthConfig();
  console.log(`RelayMCP pronto em http://127.0.0.1:${cli.port}`);
  console.log(`  Workspace: ${getWorkspaceDir()}`);
  console.log(`  Console:   http://127.0.0.1:${cli.port}/_tunnel`);
  console.log(`  MCP:       http://127.0.0.1:${cli.port}/mcp`);
  if (auth.requireToken) {
    console.log(`  Auth:      Bearer ${auth.token}`);
  }

  if (cli.autostart) {
    console.log('Iniciando Cloudflare Quick Tunnel...');
    const snap = await startQuickTunnel(cli.port);
    if (snap.mcpUrl) {
      console.log(`  Público:   ${snap.mcpUrl}`);
    } else if (snap.error) {
      console.error(`  Falha no túnel: ${snap.error}`);
    }
  }
});
