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

---

## Measured Latency & Known Adobe Edge Cases

### End-to-End Timing (Publication → Searchable)

Measured on 2026-12-29 across 13 real single-page publishes on `arbory-da` and `arbory-www` (joining AEM `/log` `POST live` millisecond timestamps, GitHub Actions `streamx-webhook-sync.yaml` logs, and `payload.ingested`), plus two 1-second wall-clock `/search/eds-pages/` polling probes:

| Stage | Min | Median | Average | Max | Dominant factor |
| --- | ---: | ---: | ---: | ---: | --- |
| AEM Publish → Adobe Webhook → StreamX Relay → GitHub Dispatch (`n=13`) | 18.6 s | 28.3 s | **32.2 s** | 64.9 s | Adobe's ≤1/min webhook batching window (~0–60 s); `aem-webhook-relay` adds ~0.2–0.4 s |
| GitHub Actions `plan` job (`log-sync.py`, `n=13`) | 4.0 s | 5.0 s | **5.8 s** | 8.0 s | Runner start + sparse checkout + `/log` fetch |
| GitHub Actions total to HTTP `202` (`plan` + `sync` runner + baseline + `connector-github`, `n=13`) | 38.8 s | 50.8 s | **53.1 s** | 73.3 s | Spawning second runner + baseline index scan + `connector-github` (`setup-java` + JBang) |
| StreamX Mesh (`202` → OpenSearch `payload.ingested`, `n=11`) | 0.0 s | 0.1 s | **0.1 s** | 0.2 s | Sub-second Pulsar → producer → OpenSearch sink write |
| OpenSearch refresh (`payload.ingested` → returned in live `/search`, `n=2`) | 1.7 s | — | **1.9 s** | 2.0 s | OpenSearch 1 s `refresh_interval` + query round-trip |
| **Total: Publication → Indexed (`payload.ingested`, `n=13`)** | **65.3 s** | **83.1 s** | **88.4 s** | **118.9 s** | |
| **Total: Publication → Appearing in search** | **~67 s** | **~85 s** | **~90 s** | **~121 s** | **~1.5 minutes average (~1–2 min typical)** |

*(Note: Replacing `connector-github` JBang startup with a direct `curl` CloudEvent POST — like RSM's `.github/scripts/streamx-ingest.sh` — and/or running `plan` + `sync` in one runner would shave ~30–40 s off the GitHub Actions stage, bringing average total latency down to ~50–55 s.)*

### Known Adobe Edge Cases Verified Live (2026-12-29)

1. **`Bulk Preview → Bulk Live` webhook stranding (reproduced 3/3 times):**
   - When `POST /{org}/sites/{site}/preview/` is followed 2–4 s later by `POST /{org}/sites/{site}/live/` (the standard `da.live/apps/bulk` workflow), the webhook tick ~15 s later carries only the preview cursor range, and **no follow-up webhook fires for the Bulk Live entries** for at least 180+ seconds until a later unrelated write nudges the site's webhook (at which point the stranded entries are delivered intact from the cursor).
   - Standalone Bulk Live (no preceding Bulk Preview) and single-page Preview → Live (4–7 s apart) both delivered within 17–23 s.
2. **Bulk job summary log entry (`job` field):**
   - Bulk live jobs write a summary row (`route: "live"`, `method: "POST"`, `status: 200`, `path: "/"`, `job: "live-publish/job-..."`) alongside per-page entries; `log-sync.py` must skip any entry with a truthy `job` field so bulk jobs never falsely queue a publish of `/index`.
3. **Webhook URL update propagation:**
   - Changing or registering a URL in `webhooks.json` takes ~5 minutes to propagate in Adobe's dispatcher; add the new webhook before deleting the old one (`maxItems: 2`).
