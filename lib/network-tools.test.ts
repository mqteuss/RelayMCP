import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import {
  buildLocalHttpUrl,
  fetchPublicUrl,
  htmlToCleanText,
  isBlockedHostOrIp,
  runLocalHttpRequest,
} from './network-tools.ts';

test('buildLocalHttpUrl normalizes relative routes and blocks external URLs', () => {
  assert.equal(buildLocalHttpUrl('/', 3000), 'http://127.0.0.1:3000/');
  assert.equal(
    buildLocalHttpUrl('api/health?ok=1', 4100),
    'http://127.0.0.1:4100/api/health?ok=1',
  );
  assert.throws(() => buildLocalHttpUrl('https://evil.example.com/api', 3000));
  assert.throws(() => buildLocalHttpUrl('http://169.254.169.254/', 3000));
});

test('isBlockedHostOrIp enforces strict SSRF protection on local/private/metadata targets', () => {
  const blocked = [
    'localhost',
    'sub.localhost',
    'app.local',
    'service.internal',
    'metadata.google.internal',
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    'fc00::1',
    'fd12::1',
    'fe80::1',
  ];
  for (const host of blocked) {
    assert.equal(isBlockedHostOrIp(host), true, `Expected ${host} to be blocked`);
  }

  const allowed = ['8.8.8.8', '1.1.1.1', 'github.com', 'docs.github.com'];
  for (const host of allowed) {
    assert.equal(isBlockedHostOrIp(host), false, `Expected ${host} to be allowed`);
  }
});

test('htmlToCleanText removes scripts, styles, and tags cleanly', () => {
  const html = `
    <html>
      <head>
        <style>body { color: red; }</style>
        <script>alert('xss')</script>
      </head>
      <body>
        <h1>RelayMCP &amp; Docs</h1>
        <p>Hello <strong>world</strong><br/>Line 2</p>
      </body>
    </html>
  `;
  const text = htmlToCleanText(html);
  assert.ok(text.includes('RelayMCP & Docs'));
  assert.ok(text.includes('Hello world'));
  assert.ok(text.includes('Line 2'));
  assert.ok(!text.includes('alert'));
  assert.ok(!text.includes('color: red'));
});

test('runLocalHttpRequest performs GET and POST JSON requests against 127.0.0.1', async () => {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/ping') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({pong: true}));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/echo') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(201, {'Content-Type': 'application/json'});
        res.end(
          JSON.stringify({
            received: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            headerEcho: req.headers['x-test-header'] ?? null,
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address() as AddressInfo;

  try {
    const getRes = await runLocalHttpRequest({path: '/api/ping', port});
    assert.equal(getRes.status, 200);
    assert.equal(getRes.ok, true);
    assert.deepEqual(JSON.parse(getRes.body), {pong: true});

    const postRes = await runLocalHttpRequest({
      path: '/api/echo',
      port,
      method: 'POST',
      headers: {'x-test-header': 'relay'},
      body: {hello: 'world'},
    });
    assert.equal(postRes.status, 201);
    assert.deepEqual(JSON.parse(postRes.body), {
      received: {hello: 'world'},
      headerEcho: 'relay',
    });

    await assert.rejects(() =>
      runLocalHttpRequest({path: '/api/ping', port, method: 'TRACE'}),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('fetchPublicUrl blocks localhost, cloud metadata, and non-http protocols', async () => {
  await assert.rejects(() => fetchPublicUrl({url: 'http://127.0.0.1:3000/'}));
  await assert.rejects(() =>
    fetchPublicUrl({url: 'http://169.254.169.254/latest/meta-data/'}),
  );
  await assert.rejects(() =>
    fetchPublicUrl({url: 'http://metadata.google.internal/computeMetadata/v1/'}),
  );
  await assert.rejects(() => fetchPublicUrl({url: 'file:///etc/passwd'}));
});
