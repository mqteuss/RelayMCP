import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import {createTunnelMcpHandler} from './standalone-handler.ts';

async function startTestServer(middlewareMode = false) {
  let fellThrough = false;
  const handler = createTunnelMcpHandler({middlewareMode});
  const server = http.createServer((req, res) => {
    void handler(req, res, () => {
      fellThrough = true;
      res.writeHead(200, {'Content-Type': 'text/plain'});
      res.end('VITE_APP_PASSTHROUGH');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    didFallThrough: () => fellThrough,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('standalone handler serves /_tunnel HTML, /mcp JSON-RPC, and protects /api/tunnel from tunnel hosts', async () => {
  const srv = await startTestServer(false);
  try {
    const uiRes = await fetch(`${srv.baseUrl}/_tunnel`);
    assert.equal(uiRes.status, 200);
    const html = await uiRes.text();
    assert.ok(html.includes('RelayMCP'));
    assert.ok(html.includes('mcp-config.json'));

    const infoRes = await fetch(`${srv.baseUrl}/mcp`);
    assert.equal(infoRes.status, 200);
    const info = (await infoRes.json()) as {
      protocolVersion: string;
      endpoint: string;
    };
    assert.equal(info.protocolVersion, '2025-03-26');
    assert.equal(info.endpoint, '/mcp');

    const initRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'standalone-1',
        method: 'tools/list',
        params: {},
      }),
    });
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as {
      result: {tools: Array<{name: string}>};
    };
    assert.equal(initJson.result.tools.length, 16);

    // Block control mutations from public trycloudflare.com host
    const blockedRes = await fetch(`${srv.baseUrl}/api/tunnel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-host': 'demo-test.trycloudflare.com',
      },
      body: JSON.stringify({action: 'stop'}),
    });
    assert.equal(blockedRes.status, 403);
  } finally {
    await srv.close();
  }
});

test('middlewareMode intercepts /mcp and /_tunnel while passing app routes to next()', async () => {
  const srv = await startTestServer(true);
  try {
    const appRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(appRes.status, 200);
    assert.equal(await appRes.text(), 'VITE_APP_PASSTHROUGH');
    assert.equal(srv.didFallThrough(), true);

    const tunnelUiRes = await fetch(`${srv.baseUrl}/_tunnel`);
    assert.equal(tunnelUiRes.status, 200);
    assert.ok((await tunnelUiRes.text()).includes('RelayMCP'));
  } finally {
    await srv.close();
  }
});
