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

Needs `log:read` (`roles: ["view"]` is pure read-only and verified live on `POST /config/apiKeys.json`):

```bash
curl -X POST https://api.aem.live/arbory-digital-inc/sites/arbory-da/config/apiKeys.json \
  -H 'content-type: application/json' \
  -H "x-auth-token: $(cat ~/today-helix-token.txt)" \
  --data '{
    "description": "StreamX webhook log reader (arbory-da GitHub Actions)",
    "roles": ["view"]
  }'
```

Save the returned `value` (shown once) as repository secret `AEM_ADMIN_API_KEY` in `arbory-digital-inc/arbory-da`.

### 2. Deploy the webhook relay inside StreamX (proven live 2026-12-29)

No custom Docker image, GHCR package visibility changes, or external hosting are required:

- **Image:** StreamX's own Docker Hub proxy image `registry.prod-ext.streamx.cloud/streamx-docker-hub-public-proxy/library/node:22-alpine`.
- **Code mount:** [mesh/configs/aem-webhook-relay/relay.mjs](../mesh/configs/aem-webhook-relay/relay.mjs) and [server.mjs](../mesh/configs/aem-webhook-relay/server.mjs) mounted at `/app/` via `volumesFrom: configs:`.
- **Placement:** Runs in its own dedicated `type: ingestion` pod (`ingestion.aem-webhook-relay`, port `8085`) on the **processing cluster** (`eu-south-mil-processing`) — keeping ingestion work off public-facing edge clusters, costing just `1` `serviceUnit` per replica on the single processing cluster (not multiplied across edges), and keeping StreamX Console's `/mesh` diagram working cleanly (`ingestion:` services do not hit the `edge:` `getContainerKey` UI bug).
- **Bootstrap:** `NODE_OPTIONS="--import /app/server.mjs"` + `RELAY_AUTOSTART="1"` keeps stock `CMD ["node"]` alive serving port `8085` behind `PathPrefix: /aem-webhook` → `ingestion/aem-webhook-relay:8085` on `ingestion-route`.
- **Secrets:** Seal `WEBHOOK_SECRET` (32-char / 192-bit base64url so the combined `.properties` file stays under RSA-2048 OAEP's 190-byte limit) and `GITHUB_DISPATCH_TOKEN` (fine-grained PAT with `Contents: Read and write` on `arbory-da` and `arbory-www`) via StreamX Console → *Settings → Security → Encryption* into `mesh/secrets/encrypted/aem-webhook-relay.properties`, referenced by `environmentFrom.secrets`.
- **Health check:** `GET https://so-arborydigital-arboryda-7cef6.eu-south-mil-processing.prod-ext.streamx.cloud/aem-webhook/health` → `200 {"status":"UP"}`.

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
