# RelayMCP

Servidor **MCP (Model Context Protocol)** sobre Streamable HTTP com **Cloudflare Quick Tunnel** integrado, escrito em TypeScript puro com **zero dependências externas**.

Roda nativamente direto com **Bun** ou **Node.js 22+** — sem `npm install`, sem `tsx` e sem criar nenhum arquivo dentro do projeto do usuário (estado do túnel e quadro de colaboração ficam isolados em `/tmp`).

---

## Instruções para agentes de IA (uso em outro Workspace)

Se um usuário enviou o link deste repositório para conectar outro agente de programação ao Workspace atual, siga exatamente estes passos:

### 1. Clone fora da pasta do projeto (não polua o Git do usuário)

```bash
rm -rf /tmp/relay-mcp
git clone --depth 1 <URL_DESTE_REPOSITORIO> /tmp/relay-mcp
```

> **Não** rode `npm install` dentro de `/tmp/relay-mcp` — o servidor usa apenas módulos nativos do Node.js (`node:http`, `node:fs`, `node:child_process`, `node:crypto`).

### 2. Inicie o servidor apontando para a raiz do projeto alvo

Execute em background / daemon **a partir da raiz do projeto** (ou passe `--workspace <caminho>`). **O Bearer Token começa desativado por padrão** — só passe `--auth` se o usuário pedir explicitamente autenticação por token:

```bash
# Preferencial (mais rápido, se `bun` estiver disponível):
bun /tmp/relay-mcp/scripts/relay-mcp.ts --port 3001 --autostart

# Alternativa universal (Node.js 22+):
node /tmp/relay-mcp/scripts/relay-mcp.ts --port 3001 --autostart

# Opcional (apenas se o usuário pedir proteção por Bearer Token):
bun /tmp/relay-mcp/scripts/relay-mcp.ts --port 3001 --autostart --auth
```

> Use `--port 3001` (ou outra porta livre) para não conflitar com o app do usuário na porta `3000`. O estado do túnel é isolado por porta em `/tmp`.

### 3. Entregue a URL pública ao usuário

Aguarde a linha `Público: https://<subdominio>.trycloudflare.com/mcp` nos logs e informe ao usuário:

- **Endpoint MCP público:** `https://<subdominio>.trycloudflare.com/mcp` (sem Bearer Token por padrão)
- **Token Bearer (somente se `--auth` foi usado):** exibido na linha `Auth: Bearer <token>`
- **Console local (opcional):** `http://127.0.0.1:3001/_tunnel`

Para encerrar, envie `SIGINT`/`SIGTERM` ao processo (encerra o `cloudflared` e todas as sessões de terminal abertas automaticamente).

---

## Uso opcional como middleware (React / Vite / Express na porta 3000)

Somente se o usuário pedir explicitamente o console `/_tunnel` e `/mcp` dentro do servidor de desenvolvimento na porta `3000`:

```ts
import {createTunnelMcpHandler} from '/tmp/relay-mcp/lib/standalone-handler.ts';

// Exemplo em vite.config.ts:
{
  name: 'relay-mcp',
  configureServer(server) {
    const handler = createTunnelMcpHandler({
      targetPort: 3000,
      middlewareMode: true,
    });
    server.middlewares.use((req, res, next) => {
      void handler(req, res, next);
    });
  },
}
```

Com `middlewareMode: true`, apenas `/mcp`, `/_tunnel`, `/tunnel` e `/api/(tunnel|collab)` são atendidos pelo RelayMCP; todas as demais rotas seguem normalmente para a aplicação.

---

## Opções de CLI e variáveis de ambiente

| Flag / Variável | Padrão | Descrição |
| --- | --- | --- |
| `-p, --port <N>` | `3001` | Porta HTTP local do servidor (`TUNNEL_MCP_PORT` / `PORT`) |
| `-w, --workspace <dir>` | `process.cwd()` | Diretório raiz exposto no `/mcp` (`TUNNEL_WORKSPACE_DIR`) |
| `--autostart` | `false` | Inicia o Cloudflare Quick Tunnel automaticamente (`TUNNEL_AUTOSTART=1`) |
| `--auth` | `false` | Exige `Authorization: Bearer <token>` em `/mcp` (`TUNNEL_REQUIRE_TOKEN=1`) |
| `--token <valor>` | gerado | Define um token Bearer específico e ativa `--auth` (`TUNNEL_AUTH_TOKEN`) |
| `-h, --help` | — | Mostra ajuda da CLI |

---

## Endpoints e segurança

- `GET /` ou `GET /_tunnel` — console web leve (tema claro/escuro) para ligar/desligar o túnel, verificar ping, gerenciar token Bearer e copiar o JSON de configuração.
- `POST /mcp` (e `GET`/`DELETE`/`OPTIONS /mcp`) — endpoint MCP Streamable HTTP (`2025-03-26`) com cache LRU inteligente, bloqueio automático de `.env*` / `.git` e autenticação Bearer opcional.
- `GET`/`POST /api/tunnel` — controle local do Quick Tunnel (**bloqueado com HTTP 403** quando acessado pelo host público `*.trycloudflare.com`).
- **Cloudflared automático:** usa `cloudflared` do `$PATH` se já existir; no Linux (`x64`/`arm64`/`arm`/`386`), baixa automaticamente em `/tmp/cloudflared` se necessário.

### Exemplo de configuração para clientes MCP

```json
{
  "mcpServers": {
    "relay-mcp": {
      "type": "http",
      "url": "https://<seu-subdominio>.trycloudflare.com/mcp"
    }
  }
}
```

> Se ativar `--auth` (ou o toggle no console `/_tunnel`), adicione `"headers": { "Authorization": "Bearer <SEU_TOKEN>" }`.

---

## Ferramentas MCP expostas (19 unificadas)

- **Arquivos e busca:** `read_file` (único com fatiamento ou lote `paths[]` com cache LRU), `write_file`, `edit_file`, `apply_patch`, `move_path`, `delete_path` (arquivo ou diretório), `list_dir` (listagem ou árvore `depth` 1..5), `glob_files`, `grep_files`
- **Execução, pacotes e Git:** `exec_command`, `write_stdin`, `check_project` (build/lint/test/typecheck), `install_packages` (npm/bun com timeout de até 180s), `git_info` (`summary` / `status` / `diff` / `log`)
- **Rede e navegador:** `http_local` (testar APIs em `127.0.0.1`), `fetch_url` (ler docs públicas com bloqueio anti-SSRF), `preview_page` (Chromium headless via `playwright-cli` com `actions` interativas, screenshot PNG, erros de console/rede e overflow), `view_image`
- **Coordenação assíncrona:** `collab` (`read` / `send` / `update_plan`, salvo em `/tmp/relay-mcp-collab-<hash>.json`, sem criar arquivos no projeto)

---

## Desenvolvimento e testes neste repositório

```bash
# Rodar console local na porta 3000
npm run dev          # Node 22+
npm run dev:bun      # Bun

# Rodar suíte de testes (zero dependências)
npm test             # Node 22+ (node --test)
npm run test:bun     # Bun (bun test)

# Checagem de tipos e lint
npm run build        # tsc --noEmit
npm run lint         # eslint .
```
