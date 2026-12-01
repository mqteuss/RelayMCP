import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getPortScopedPaths,
  isProcessAlive,
  parseCloudflaredLogContent,
  resolveCloudflaredDownloadUrl,
} from './server-state.ts';

test('parseCloudflaredLogContent extracts url, location, protocol, and log levels', () => {
  const sample = [
    '2026-12-01T20:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...',
    '2026-12-01T20:00:02Z INF |  https://alpha-beta-gamma.trycloudflare.com  |',
    '2026-12-01T20:00:02Z INF Generated Connector ID: 1234-5678',
    '2026-12-01T20:00:03Z WRN ping_group_range warning',
    '2026-12-01T20:00:03Z INF Registered tunnel connection connIndex=0 connection=abc location=iad05 protocol=http2',
  ].join('\n');

  const parsed = parseCloudflaredLogContent(sample);
  assert.equal(parsed.url, 'https://alpha-beta-gamma.trycloudflare.com');
  assert.equal(
    parsed.mcpUrl,
    'https://alpha-beta-gamma.trycloudflare.com/mcp',
  );
  assert.equal(parsed.connectorId, '1234-5678');
  assert.equal(parsed.location, 'iad05');
  assert.equal(parsed.protocol, 'http2');
  assert.equal(parsed.logs.length, 5);
  assert.equal(parsed.logs[3].level, 'warn');
});

test('isProcessAlive detects current process and rejects invalid PIDs', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(null), false);
  assert.equal(isProcessAlive(-1), false);
});

test('getPortScopedPaths isolates state and log files by target port', () => {
  const p3000 = getPortScopedPaths(3000);
  const p3001 = getPortScopedPaths(3001);
  assert.notEqual(p3000.statePath, p3001.statePath);
  assert.notEqual(p3000.logPath, p3001.logPath);
  assert.ok(p3001.statePath.endsWith('relay-mcp-state-3001.json'));
  assert.ok(p3001.logPath.endsWith('cloudflared-3001.log'));
});

test('resolveCloudflaredDownloadUrl picks correct Linux arch binary and returns null on non-direct OS', () => {
  assert.ok(
    resolveCloudflaredDownloadUrl('linux', 'x64')?.endsWith(
      'cloudflared-linux-amd64',
    ),
  );
  assert.ok(
    resolveCloudflaredDownloadUrl('linux', 'arm64')?.endsWith(
      'cloudflared-linux-arm64',
    ),
  );
  assert.equal(resolveCloudflaredDownloadUrl('darwin', 'arm64'), null);
});
