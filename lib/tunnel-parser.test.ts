import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCloudflaredLine,
  isTunnelHost,
  buildClientConfigSnippet,
} from './tunnel-parser.ts';

test('parseCloudflaredLine extracts trycloudflare URL', () => {
  const line =
    '2026-12-01T19:29:37Z INF |  https://inspection-operation-olive-airplane.trycloudflare.com  |';
  const parsed = parseCloudflaredLine(line);
  assert.equal(
    parsed.tunnelUrl,
    'https://inspection-operation-olive-airplane.trycloudflare.com',
  );
});

test('parseCloudflaredLine extracts connector ID and registered connection info', () => {
  const connLine =
    '2026-12-01T19:29:37Z INF Generated Connector ID: 6cd87347-ca6f-43a5-a9d8-9b745e301b55';
  const regLine =
    '2026-12-01T19:29:37Z INF Registered tunnel connection connIndex=0 connection=01b7 location=iad10 protocol=http2';

  assert.equal(
    parseCloudflaredLine(connLine).connectorId,
    '6cd87347-ca6f-43a5-a9d8-9b745e301b55',
  );
  const regParsed = parseCloudflaredLine(regLine);
  assert.equal(regParsed.location, 'iad10');
  assert.equal(regParsed.protocol, 'http2');
});

test('parseCloudflaredLine ignores benign shutdown ERR and captures real ERR', () => {
  const benign =
    '2026-12-01T19:29:44Z ERR no more connections active and exiting';
  const realErr =
    '2026-12-01T19:29:44Z ERR Failed to dial edge connection timeout';

  assert.equal(parseCloudflaredLine(benign).errorMessage, undefined);
  assert.equal(
    parseCloudflaredLine(realErr).errorMessage,
    'Failed to dial edge connection timeout',
  );
});

test('isTunnelHost detects trycloudflare hosts safely', () => {
  assert.equal(isTunnelHost('abc-123.trycloudflare.com'), true);
  assert.equal(isTunnelHost('abc-123.trycloudflare.com:443'), true);
  assert.equal(isTunnelHost('localhost:3000'), false);
  assert.equal(isTunnelHost('eviltrycloudflare.com'), false);
  assert.equal(isTunnelHost(null), false);
});

test('buildClientConfigSnippet outputs valid JSON with optional bearer header', () => {
  const openJson = JSON.parse(
    buildClientConfigSnippet('https://demo.trycloudflare.com/mcp'),
  );
  assert.equal(
    openJson.mcpServers['relay-mcp'].url,
    'https://demo.trycloudflare.com/mcp',
  );
  assert.equal(openJson.mcpServers['relay-mcp'].headers, undefined);

  const authJson = JSON.parse(
    buildClientConfigSnippet('https://demo.trycloudflare.com/mcp', 'tok123'),
  );
  assert.equal(
    authJson.mcpServers['relay-mcp'].headers.Authorization,
    'Bearer tok123',
  );
});
