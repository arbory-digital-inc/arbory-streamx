/**
 * Portable AEM Edge Delivery Services Webhook -> GitHub repository_dispatch relay.
 *
 * Why a relay is required:
 *   AEM's webhook (POST /config/webhooks.json) sends a fixed JSON payload:
 *     {"org": "...", "site": "...", "nextToken": "..."}
 *   with header `Authorization: token <site-secret>`.
 *   GitHub's /dispatches endpoint requires top-level `event_type` and
 *   `client_payload` (returning HTTP 422 otherwise).
 *
 * Retry / cursor guarantee:
 *   Returns HTTP 204 to Adobe ONLY when GitHub returns 204. On any upstream
 *   failure it returns HTTP 502, so Adobe does not advance the webhook's
 *   `nextToken` cursor and replays from the same position on the next tick.
 *
 * Runtime compatibility:
 *   Standard Web Fetch API (Request/Response) — runs unmodified as a Cloudflare
 *   Worker (`export default { fetch }`), or inside AEM Edge Functions / Fastly
 *   Compute (`handleAemWebhook(req, config)`).
 */

const DEFAULT_EVENT_TYPE = 'aem-log-webhook';

/** Constant-time string comparison to avoid timing leaks on webhook secret. */
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i += 1) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

/**
 * Parse a site->repo map from JSON string or plain object.
 * Example: {"arbory-digital-inc/arbory-da": "arbory-digital-inc/arbory-da"}
 */
export function parseRouteMap(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') return JSON.parse(raw);
  return raw;
}

/**
 * Handle one incoming AEM webhook POST request.
 *
 * @param {Request} request
 * @param {{
 *   webhookSecret: string,
 *   githubToken: string,
 *   routeMap: Record<string, string> | string,
 *   eventType?: string,
 *   githubApiBase?: string,
 *   fetchImpl?: typeof fetch,
 * }} config
 * @returns {Promise<Response>}
 */
export async function handleAemWebhook(request, config) {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const expected = `token ${config.webhookSecret || ''}`;
  const authHeader = request.headers.get('authorization') || '';
  if (!config.webhookSecret || !timingSafeEqual(authHeader, expected)) {
    return new Response('Unauthorized', { status: 401 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response('Invalid JSON', { status: 400 });
  }

  const { org, site, nextToken } = body ?? {};
  if (!org || !site || !nextToken) {
    return new Response('Missing org, site, or nextToken', { status: 400 });
  }

  const routes = parseRouteMap(config.routeMap);
  const targetRepo = routes[`${org}/${site}`];
  if (!targetRepo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(targetRepo)) {
    return new Response(`Site '${org}/${site}' is not in route allow-list`, { status: 403 });
  }

  const fetchImpl = config.fetchImpl || fetch;
  const apiBase = (config.githubApiBase || 'https://api.github.com').replace(/\/$/, '');
  const eventType = config.eventType || DEFAULT_EVENT_TYPE;

  const ghRes = await fetchImpl(`${apiBase}/repos/${targetRepo}/dispatches`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.githubToken}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'arbory-aem-webhook-relay/1.0',
      'x-github-api-version': '2022-11-28',
    },
    body: JSON.stringify({
      event_type: eventType,
      client_payload: { org, site, nextToken },
    }),
  });

  if (ghRes.status === 204) {
    return new Response(null, { status: 204 });
  }

  const detail = await ghRes.text().catch(() => '');
  return new Response(`GitHub dispatch failed (${ghRes.status}): ${detail.slice(0, 200)}`, {
    status: 502,
  });
}

/** Cloudflare Worker default export (configure env vars via wrangler secrets). */
export default {
  async fetch(request, env) {
    return handleAemWebhook(request, {
      webhookSecret: env.WEBHOOK_SECRET,
      githubToken: env.GITHUB_DISPATCH_TOKEN,
      routeMap: env.ROUTE_MAP,
      eventType: env.EVENT_TYPE,
    });
  },
};
