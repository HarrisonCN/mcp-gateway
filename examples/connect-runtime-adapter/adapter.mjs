#!/usr/bin/env node
// Standalone dependency-free example of the JSON subset used by the Connect upstream adapter.
import { createServer } from 'node:http';

const port = Number(process.env.PORT ?? 0);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');
const server = createServer({ requestTimeout: 2000, headersTimeout: 1000 }, async (req, res) => {
  const reply = (code, value) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (req.method !== 'POST' || req.url !== '/example.Inventory/Lookup') return reply(404, { code: 'not_found' });
  if (req.headers['content-type'] !== 'application/json' || req.headers['connect-protocol-version'] !== '1') {
    return reply(415, { code: 'invalid_argument' });
  }
  try {
    let count = 0;
    const chunks = [];
    for await (const chunk of req) {
      count += chunk.length;
      if (count > 4096) { req.destroy(); return; }
      chunks.push(chunk);
    }
    const { sku } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof sku !== 'string' || !/^[A-Za-z0-9_-]{1,48}$/.test(sku)) return reply(400, { code: 'invalid_argument' });
    console.log(JSON.stringify({ event: 'lookup' }));
    return reply(200, { sku, inStock: sku === 'demo' });
  } catch {
    if (!res.destroyed) reply(400, { code: 'invalid_argument' });
  }
});
server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));
