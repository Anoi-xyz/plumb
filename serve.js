// Zero-dependency local development server for TapeFour
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_DIR = path.join(__dirname, 'web');

const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

let currentPort = Number(process.env.PORT) || 3000;

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
  const rawPath = parsedUrl.pathname;
  const search = parsedUrl.search || '';

  // Redirect .html URLs to clean paths
  if (rawPath === '/index.html') {
    res.writeHead(301, { Location: `/${search}` });
    res.end();
    return;
  }
  if (rawPath.endsWith('.html')) {
    const cleanPath = rawPath.slice(0, -5) || '/';
    res.writeHead(301, { Location: `${cleanPath}${search}` });
    res.end();
    return;
  }
  if (rawPath.length > 1 && rawPath.endsWith('/')) {
    res.writeHead(301, { Location: `${rawPath.replace(/\/+$/, '')}${search}` });
    res.end();
    return;
  }

  let reqPath = rawPath;
  if (reqPath === '/' || reqPath === '') reqPath = '/index.html';
  else if (reqPath === '/game' || reqPath === '/ranked') reqPath = '/game.html';
  else if (reqPath === '/recover') reqPath = '/recover.html';

  const filePath = path.resolve(WEB_DIR, '.' + reqPath);

  // Security check: ensure path is within WEB_DIR
  const relPath = path.relative(WEB_DIR, filePath);
  if (relPath.startsWith('..') || path.isAbsolute(relPath)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 Not Found: ' + reqPath);
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    });

    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
  });
});

function startServer(port) {
  server.removeAllListeners('listening');
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    const actualPort = (address && typeof address === 'object') ? address.port : port;
    console.log(`TapeFour web server running at http://localhost:${actualPort}/`);
    console.log(`Serving static files from: ${WEB_DIR}`);
  });
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && !process.env.PORT && currentPort < 3010) {
    currentPort += 1;
    console.warn(`Port in use, trying port ${currentPort}...`);
    startServer(currentPort);
  } else {
    throw err;
  }
});

startServer(currentPort);
