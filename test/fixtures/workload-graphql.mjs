import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

// This isolated fixture supports one persisted, named GraphQL operation and no other documents.
const sideEffectFile = process.env.XV_TEST_EFFECTS_FILE;
const document = (sideEffectFile ? 'mutation' : 'query') + ' Stock($resource: InventoryResource!) { stock(resource: $resource) { sku available } }';
let hold = false, disconnectNext = false, failNext = false;
const waiting = new Set();
process.on('message', message => {
  if (message === 'hold') hold = true;
  if (message === 'disconnect-next') disconnectNext = true;
  if (message === 'fail-next') failNext = true;
  if (message === 'release') {
    hold = false;
    for (const done of waiting) done();
  }
  process.send?.({ acknowledged: message });
});
const server = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url !== '/graphql' || req.method !== 'POST' || req.headers['connect-protocol-version']) {
    res.statusCode = 404;
    return res.end(JSON.stringify({ errors: [{ message: 'not found' }] }));
  }
  try {
    let source = '';
    for await (const part of req) {
      source += part;
      if (source.length > 4096) return req.destroy();
    }
    const body = JSON.parse(source);
    if (body.operationName !== 'Stock' || body.query !== document) throw new Error('unknown document');
    const stock = body.variables?.resource;
    if (stock?.catalog !== 'private' || stock?.item?.sku !== 'demo') throw new Error('unknown resource');
    if (sideEffectFile) appendFileSync(sideEffectFile, 'stock-mutated\n');
    process.send?.({ received: true });
    if (failNext) { failNext = false; return res.end(JSON.stringify({ errors: [{ message: 'application rejected' }] })); }
    if (disconnectNext) { disconnectNext = false; req.socket.destroy(); return; }
    if (hold) await new Promise(resolve => {
      const finish = () => { waiting.delete(finish); resolve(); };
      waiting.add(finish);
      res.once('close', finish);
    });
    res.end(JSON.stringify({ data: { stock: { sku: stock.item.sku, available: true } } }));
  } catch {
    res.end(JSON.stringify({ errors: [{ message: 'operation rejected' }] }));
  }
});
server.listen(0, '127.0.0.1', () => process.send?.({ port: server.address().port }));
