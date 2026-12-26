// Local dev server: serves index.html + data/ and routes /api/agent to the real handler.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import handler from './api/agent.js';

const root = import.meta.dirname;
const types = { '.html': 'text/html; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml' };
const port = process.env.PORT || 3000;

http.createServer(async (req, res) => {
  if (req.url.startsWith('/api/agent')) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const fake = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { res.writeHead(this.statusCode, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); },
      };
      try {
        await handler({ method: req.method, body: body ? JSON.parse(body) : {} }, fake);
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }
  const rel = req.url === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
  const file = path.join(root, rel);
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(port, () => console.log('SheetSage dev server on http://localhost:' + port));
