# POC: Replacing `resource-published` with AEM Webhooks (`api.aem.live`)

## Why this exists

Starting with Sidekick v7.35 (2026-10-27), Sidekick publishes through `api.aem.live`, which does **not** emit GitHub `resource-published` / `resource-unpublished` repository dispatches (`da.live` still emits them).

- **Stopgap:** Set `"apiUpgrade": false` in the site's Sidekick config (`POST https://admin.hlx.page/config/{org}/sites/{site}/sidekick.json` — valid JSON, no `//` comments, and preserve all existing Sidekick keys because the Config Service overrides `tools/sidekick/config.json`).
- **Permanent replacement:** Register an AEM [Webhook](https://www.aem.live/developer/webhook) on each site. Adobe invokes the callback at most once per minute with a `nextToken` covering **both** `da.live` and Sidekick publishes (and retries from the same cursor if the callback returns non-2xx).

---

## Architecture & Two Gotchas Verified Live (2026-12-28)

1. **AEM Webhook cannot POST directly to GitHub Actions.**
   - Adobe sends a fixed body: `{"org": "...", "site": "...", "nextToken": "..."}` with `Authorization: token <secret>`.
   - GitHub `POST /repos/{owner}/{repo}/dispatches` requires top-level `event_type` and `client_payload` (returning HTTP 422 otherwise).
   - **Solution:** Host the ~60-line relay in [scripts/webhook-relay/relay.mjs](../scripts/webhook-relay/relay.mjs) (Cloudflare Worker, AEM Edge Function via `arbory-edgefunctions`, AWS Lambda Function URL, or Azure Function). It returns `204` to Adobe **only** when GitHub returns `204`, preserving Adobe's `nextToken` retry guarantee.
   - *(Zero-infra alternative for locked-down client orgs like RSM: run the exact same `log-sync.py` script on a GitHub Actions `schedule` every 5–15 minutes using `?from=<last_cursor>` persisted in a repository variable — no external HTTP endpoint required.)*

2. **Two live API quirks verified against `api.aem.live`:**
   - **No trailing slash on `/log`:** Adobe's webhook guide sample code uses `/log/?nextToken=...`, which returns **HTTP 404 (`Invalid path format`)** from Varnish. The working URL is `https://api.aem.live/{org}/sites/{site}/log?nextToken=...`.
   - **Extensionless live URLs & out-of-order timestamps:** `/log` emits live URL paths (`/en/`, `/fr/blog/post`, `/data/search-terms.json`) rather than `.md` paths, and concurrent entries can arrive slightly out of timestamp order. `arbory-da`'s `.github/streamx/log-sync.py` normalizes `/` → `/index.md` and `/en/` → `/en/index.md` (matching existing StreamX IDs like `en:/en/index`), skips non-page extensions (`.json`, `.xml`, etc.), and deduplicates by `(timestamp, seq)`.

---

## Step-by-Step Setup (`arbory-digital-inc/arbory-da`)

### 1. Create a read-only AEM Admin API key for GitHub Actions

Needs `log:read` (the built-in `view` or `author` role; note `apiKeyConfig`'s schema enum lists `author` as the lowest non-basic role if `view` is rejected):

```bash
curl -X POST https://api.aem.live/arbory-digital-inc/sites/arbory-da/config/apiKeys.json \
  -H 'content-type: application/json' \
  -H "x-auth-token: $(cat ~/today-helix-token.txt)" \
  --data '{
    "description": "StreamX webhook log reader (arbory-da GitHub Actions)",
    "roles": ["author"]
  }'
```

Save the returned `value` (shown once) as repository secret `AEM_ADMIN_API_KEY` in `arbory-digital-inc/arbory-da`.

### 2. Deploy the webhook relay

Deploy [scripts/webhook-relay/relay.mjs](../scripts/webhook-relay/relay.mjs) (or the containerized HTTP server [scripts/webhook-relay/server.mjs](../scripts/webhook-relay/server.mjs) + [Dockerfile](../scripts/webhook-relay/Dockerfile), built to `ghcr.io/arbory-digital-inc/aem-webhook-relay` by `.github/workflows/build-webhook-relay.yaml`) with:

- `WEBHOOK_SECRET`: random 32-byte hex secret (`openssl rand -hex 32`)
- `GITHUB_DISPATCH_TOKEN`: fine-grained GitHub PAT with **`Contents: Read and write`** on `arbory-digital-inc/arbory-da` and `arbory-digital-inc/arbory-www` (required for `POST /repos/{owner}/{repo}/dispatches`; `Read-only` returns HTTP 403)
- `ROUTE_MAP`: `'{"arbory-digital-inc/arbory-da":"arbory-digital-inc/arbory-da","arbory-digital-inc/arbory-www":"arbory-digital-inc/arbory-www"}'`

**Hosting options:**
- **StreamX custom service (preferred — pending StreamX platform confirmation on custom GHCR images, HTTP-only descriptors with no Pulsar channels, and outbound HTTPS egress):** run `ghcr.io/arbory-digital-inc/aem-webhook-relay` on port `8085`, mount `WEBHOOK_SECRET` + `GITHUB_DISPATCH_TOKEN` via `mesh/secrets/encrypted/aem-webhook-relay.properties`, and route `PathPrefix: /aem-webhook` in `networking.httpRoutes`.
- **AEM Edge Functions (`arbory-edgefunctions`):** import `handleAemWebhook` into `src/index.js`, store secrets in `SecretStore`, and route `/aem-webhook` in `arbory-aemaacs/config/cdn.yaml`.
- **Cloudflare Worker:** deploy `relay.mjs` directly (`export default { fetch }`).

### 3. Store the webhook secret & register the webhook on `arbory-da`

```bash
# 3a. Create the site secret (type: key)
curl -X POST https://api.aem.live/arbory-digital-inc/sites/arbory-da/config/secrets.json \
  -H 'content-type: application/json' \
  -H "x-auth-token: $(cat ~/today-helix-token.txt)" \
  --data '{
    "description": "StreamX GitHub relay webhook secret",
    "value": "<WEBHOOK_SECRET>"
  }'
# Note the returned "id" -> <SITE_SECRET_ID>

# 3b. Register the webhook (max 2 webhooks per site)
curl -X POST https://api.aem.live/arbory-digital-inc/sites/arbory-da/config/webhooks.json \
  -H 'content-type: application/json' \
  -H "x-auth-token: $(cat ~/today-helix-token.txt)" \
  --data '{
    "secretId": "<SITE_SECRET_ID>",
    "url": "https://<your-relay-host>/webhook"
  }'
```

### 4. Test end-to-end

1. **Dry-run in GitHub Actions first:** Trigger `Sync StreamX from AEM Webhook (POC)` manually (`workflow_dispatch`) with `from: 2026-12-23T00:00:00Z` and `dry_run: true`, and inspect the summary table.
2. **Live webhook test:** Publish one page via Sidekick (even with `"apiUpgrade": true` later) and watch for an `aem-log-webhook` dispatch run within 60 seconds.
3. **Cutover:** Once proven across both `da.live` and Sidekick publishes (and unpublishes), remove `streamx-publish.yaml` and `streamx-unpublish.yaml` (and remove `"apiUpgrade": false` from Sidekick config).
