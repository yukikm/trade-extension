import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';

const root = new URL('../extension/', import.meta.url);
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
const port = Number(process.env.PORT || 3000);
const server = createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0];
  const file = path === '/' ? 'install.html' : path.slice(1);
  if (file === 'install.html' && req.method === 'GET') {
    const html = await readFile(new URL('install.html', import.meta.url));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }).end(html);
    return;
  }
  if (req.method !== 'GET' || !/^[a-z0-9-]+\.(js|css|html)$/.test(file)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(new URL(file, root));
    res
      .writeHead(200, {
        'Content-Type': types[extname(file)] + '; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
      })
      .end(data);
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(port, '127.0.0.1', () =>
  console.log('Perp Atlas: http://127.0.0.1:' + server.address().port + '/')
);
