// Same static artifact for the local browser suite and existing App Hosting
// domains during cutover. Classic Hosting serves dist directly from its CDN.
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./dist/', import.meta.url));
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain',
  '.webmanifest': 'application/manifest+json',
};

async function rendererStatus(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET' && req.method !== 'POST') return res.writeHead(405).end();
  if (!req.headers.authorization?.startsWith('Bearer ')) return res.writeHead(401).end();
  const project = process.env.FIREBASE_PROJECT_ID;
  if (!['urm-app', 'urm-app-staging'].includes(project)) return res.writeHead(503).end();
  const upstream = await fetch('https://us-central1-' + project + '.cloudfunctions.net/youtubeauthstatus', {
    method: req.method,
    headers: { Authorization: req.headers.authorization },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
  res.end(await upstream.text());
}

async function serve(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet, noimageindex');
  res.setHeader('Referrer-Policy', 'no-referrer');
  let path;
  try {
    path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    return res.writeHead(400).end();
  }
  if (path === '/api/admin/youtube-auth') return rendererStatus(req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
  if (path === '/admin' || path === '/admin/') return res.writeHead(301, { Location: '/admin/sermons' }).end();
  if (path === '/' || /^\/(admin|invite|auth|login|profile|uploader)(\/|$)/.test(path)) path = '/index.html';
  const file = resolve(root, '.' + path);
  if (
    !file.startsWith(root) ||
    path.includes('\0') ||
    file
      .slice(root.length)
      .split(sep)
      .some((part) => part.startsWith('.')) ||
    !types[extname(file)] ||
    !(await stat(file).catch(() => null))?.isFile()
  ) {
    return res.writeHead(404).end();
  }
  // YouTube needs the embedding origin. WebKit can ignore the iframe's own
  // policy when the parent document suppresses the Referer (player error 153).
  if (path === '/index.html') res.setHeader('Referrer-Policy', 'strict-origin');
  res.setHeader('Content-Type', types[extname(file)]);
  res.setHeader(
    'Cache-Control',
    path.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : path === '/index.html'
      ? 'public, max-age=0, must-revalidate'
      : 'public, max-age=3600'
  );
  if (req.method === 'HEAD') return res.end();
  createReadStream(file)
    .on('error', () => res.destroy())
    .pipe(res);
}

createServer((req, res) => {
  serve(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
}).listen(Number(process.env.PORT || 3000), process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1');
