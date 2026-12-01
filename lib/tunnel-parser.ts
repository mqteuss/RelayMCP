export interface ParsedCloudflaredEvent {
  tunnelUrl?: string;
  connectorId?: string;
  location?: string;
  protocol?: string;
  errorMessage?: string;
}

const TRY_CLOUDFLARE_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i;
const CONNECTOR_ID_RE = /Generated Connector ID:\s*([a-f0-9-]+)/i;
const REGISTERED_RE =
  /Registered tunnel connection\b.*?\blocation=([a-z0-9_-]+)\b.*?\bprotocol=([a-z0-9_-]+)/i;
const ERROR_LINE_RE = /\bERR\b\s+(.*)$/;
const BENIGN_SHUTDOWN_RE = /no more connections active and exiting/i;

export function parseCloudflaredLine(line: string): ParsedCloudflaredEvent {
  const result: ParsedCloudflaredEvent = {};
  const trimmed = line.trim();
  if (!trimmed) {
    return result;
  }

  const urlMatch = trimmed.match(TRY_CLOUDFLARE_URL_RE);
  if (urlMatch) {
    result.tunnelUrl = urlMatch[0];
  }

  const connectorMatch = trimmed.match(CONNECTOR_ID_RE);
  if (connectorMatch) {
    result.connectorId = connectorMatch[1];
  }

  const regMatch = trimmed.match(REGISTERED_RE);
  if (regMatch) {
    result.location = regMatch[1];
    result.protocol = regMatch[2];
  }

  const errMatch = trimmed.match(ERROR_LINE_RE);
  if (errMatch && !BENIGN_SHUTDOWN_RE.test(trimmed)) {
    result.errorMessage = errMatch[1].trim();
  }

  return result;
}

export function isTunnelHost(hostHeader: string | null | undefined): boolean {
  if (!hostHeader) return false;
  const hostname = hostHeader.split(':')[0].trim().toLowerCase();
  return (
    hostname === 'trycloudflare.com' || hostname.endsWith('.trycloudflare.com')
  );
}

export function buildClientConfigSnippet(
  mcpUrl: string,
  bearerToken?: string | null,
): string {
  const serverConfig: Record<string, unknown> = {
    type: 'http',
    url: mcpUrl,
  };

  if (bearerToken) {
    serverConfig.headers = {
      Authorization: `Bearer ${bearerToken}`,
    };
  }

  return JSON.stringify(
    {
      mcpServers: {
        'relay-mcp': serverConfig,
      },
    },
    null,
    2,
  );
}
