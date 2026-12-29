#!/usr/bin/env node
/**
 * Standalone Node.js HTTP server wrapping `relay.mjs` so the AEM Webhook ->
 * GitHub repository_dispatch relay can run as a container (e.g., as a custom
 * service in StreamX Cloud, Docker, or Kubernetes).
 *
 * Environment variables:
 *   PORT                   (default 8085)
 *   HOST                   (default 0.0.0.0)
 *   WEBHOOK_SECRET         (required) shared secret sent by AEM as `Authorization: token <secret>`
 *   GITHUB_DISPATCH_TOKEN  (required) fine-grained GitHub PAT with Contents: write
 *   ROUTE_MAP              (required) JSON map of "org/site" -> "owner/repo"
 *   EVENT_TYPE             (optional, default "aem-log-webhook")
 */
import http from 'node:http';
import { handleAemWebhook } from './relay.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const WEBHOOK_PATHS = new Set(['/webhook', '/aem-webhook']);
const HEALTH_PATHS = new Set(['/health', '/q/health', '/aem-webhook/health']);

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error('Payload Too Large');
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createRelayServer(config) {
  return http.createServer(async (req, res) => {
    const start = Date.now();
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;

    if (req.method === 'GET' && HEALTH_PATHS.has(pathname)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'UP' }));
      return;
    }

    if (!WEBHOOK_PATHS.has(pathname)) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    try {
      const bodyBuf = req.method === 'POST' ? await readBody(req) : undefined;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) {
          headers.set(k, Array.isArray(v) ? v.join(', ') : v);
        }
      }

      const webReq = new Request(`http://localhost${pathname}`, {
        method: req.method,
        headers,
        body: req.method === 'POST' ? bodyBuf : undefined,
      });

      const webRes = await handleAemWebhook(webReq, config);
      const outText = webRes.status === 204 ? '' : await webRes.text();

      res.writeHead(webRes.status, { 'content-type': 'text/plain' });
      res.end(outText);

      // Structured log without any credentials
      let org = '';
      let site = '';
      try {
        const parsed = bodyBuf ? JSON.parse(bodyBuf.toString('utf8')) : {};
        org = parsed.org || '';
        site = parsed.site || '';
      } catch {
        // ignore invalid JSON for logging
      }
      console.log(JSON.stringify({
        event: 'aem_webhook',
        path: pathname,
        status: webRes.status,
        org,
        site,
        durationMs: Date.now() - start,
      }));
    } catch (err) {
      const status = err?.statusCode || 500;
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(status === 413 ? 'Payload Too Large' : 'Internal Server Error');
    }
  });
}

if (process.env.RELAY_AUTOSTART === '1' || import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8085);
  const host = process.env.HOST || '0.0.0.0';
  const server = createRelayServer({
    webhookSecret: process.env.WEBHOOK_SECRET || '',
    githubToken: process.env.GITHUB_DISPATCH_TOKEN || '',
    routeMap: process.env.ROUTE_MAP || '{}',
    eventType: process.env.EVENT_TYPE || undefined,
  });

  server.listen(port, host, () => {
    console.log(JSON.stringify({ event: 'server_started', host, port }));
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
