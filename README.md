# arbory-streamx

StreamX configuration for Arbory sites — the mesh definition, the OpenSearch
index and search-template migrations, the in-mesh AEM webhook relay, and the
GitHub Actions that publish into it.

## Architecture

```mermaid
flowchart TB
  visitor["Visitor's browser"]
  cdn["Adobe CDN (AEM as a Cloud Service)<br/>arbory-aemaacs: config/cdn.yaml"]
  author["Author<br/>da.live · Sidekick v7.35+ · Bulk publish"]
  eds["Edge Delivery Services (aem.live)<br/>arbory-da (blog.arborydigital.com)<br/>arbory-www (arborydigital.com)"]
  aemlog["AEM Admin API Audit Log<br/>api.aem.live/{org}/sites/{site}/log"]
  gha["Site GitHub Actions (arbory-da & arbory-www)<br/>streamx-webhook-sync.yaml + log-sync.py<br/>(parallel burn-in with streamx-publish/unpublish.yaml)"]

  subgraph mesh["StreamX Mesh — so-arborydigital-arboryda-7cef6 (Milan: eu-south-mil)"]
    subgraph processing["Processing cluster (eu-south-mil-processing)"]
      webhook["aem-webhook-relay (:8085)<br/>dedicated ingestion pod (node:22-alpine + ConfigMap)<br/>POST /aem-webhook"]
      ingestion["rest-ingestion (:8080)<br/>github source → inbox.pages"]
      producer["indexable-resources-producer<br/>fetches page HTML & extracts facets/fields"]
      relay["indexable-resources-relay<br/>relay → outbox.indexable-resources"]
      sql["indexable-resources-sql-transformer<br/>SQLite state (latest-articles-rss)"]
      rendering["rendering-engine<br/>RocksDB state → outbox.web-resources"]
    end

    subgraph edgecluster["Edge cluster (eu-south-mil-edge)"]
      search["opensearch-sink (:8082)<br/>OpenSearch 2.16.0<br/>arbory-pages · eds-pages · arbory-mlt · arbory-topics"]
      web["web-server-sink (:8084)<br/>nginx 1.26.0<br/>RSS & rendered web resources"]
    end
  end

  %% Reader path
  visitor --> cdn
  cdn -->|"pages"| eds
  cdn -->|"/search/*"| search

  %% Authoring & webhook notification path
  author -->|"preview / publish / unpublish"| eds
  eds --> aemlog
  aemlog -->|"AEM Webhook (≤1/min)<br/>{org, site, nextToken}"| webhook
  webhook -->|"repository_dispatch:<br/>aem-log-webhook (204 only if GH 204)"| gha
  gha -->|"GET /log?nextToken=...<br/>filter route=live, dedupe, subject.sh"| aemlog

  %% Ingestion & verification path
  gha -->|"CloudEvent (page.published/unpublished.v1)"| ingestion
  gha -.->|"verify-indexed@v1 (read-back)"| search

  %% Internal Pulsar channel graph
  ingestion -->|"inbox.pages"| producer
  producer -->|"relay.indexable-resources"| relay
  producer -->|"relay.indexable-resources"| sql
  relay -->|"outbox.indexable-resources"| search
  sql -->|"relay.data"| rendering
  rendering -->|"outbox.web-resources"| web
```

## Infrastructure & what this repository serves

This repository is the GitOps source for StreamX project **`so-arborydigital-arboryda-7cef6`**,
running on two clusters in Milan (`eu-south-mil-processing` and `eu-south-mil-edge`,
defined in [mesh/cloud-config.yaml](mesh/cloud-config.yaml)):

- **Federated site search (`/search/*` → `edge/opensearch-sink:8082`):** Indexes
  two Document Authoring (DA) sites into one shared OpenSearch 2.16.0 index with
  non-colliding document IDs:
  - **`arbory-da`** (`blog.arborydigital.com`) — keyed `<lang>:/<lang>/<path>` (e.g. `en:/en/blog/...`, `en:/en/index`)
  - **`arbory-www`** (`arborydigital.com`) — keyed `<lang>://arborydigital.com/<lang>/<path>`
  - Serves the `arbory-pages`, `eds-pages`, `arbory-mlt` (More Like This), and
    `arbory-topics` (topic pills) search templates, fronted by the Adobe CDN in
    `arbory-aemaacs/config/cdn.yaml` with `skipCache: true`.
- **Rendered web resources & RSS (`/` → `edge/web-server-sink:8084`):**
  `indexable-resources-sql-transformer` (`latest-articles-rss`) and
  `rendering-engine` transform indexed pages into static output served by nginx 1.26.0.
- **In-mesh AEM Webhook relay (`/aem-webhook` → `ingestion/aem-webhook-relay:8085`):**
  A dedicated `type: ingestion` pod on the **processing cluster**
  (`eu-south-mil-processing`, completely decoupled from `rest-ingestion` and
  from public-facing edge clusters) running StreamX's stock Docker Hub proxy
  image (`library/node:22-alpine`) with
  [mesh/configs/aem-webhook-relay/relay.mjs](mesh/configs/aem-webhook-relay/relay.mjs)
  and [server.mjs](mesh/configs/aem-webhook-relay/server.mjs) mounted via
  `volumesFrom: configs:` and bootstrapped via `NODE_OPTIONS="--import /app/server.mjs"`
  (zero custom container images or registry permissions required). Credentials
  (`WEBHOOK_SECRET`, `GITHUB_DISPATCH_TOKEN`) are stored sealed to the project in
  `mesh/secrets/encrypted/aem-webhook-relay.properties`.
  - *Console note:* Like `rest-ingestion`, `ingestion:` services appear on the
    StreamX Console **Services** tab (pod status, metrics, structured JSON logs)
    and **Gateways** tab (`/aem-webhook` route) — the **Mesh** diagram only draws
    `sources`, `processing`, `edge`, and `channels`.
  - *Webhook URL changes:* Adobe's webhook dispatcher takes ~5 minutes to pick
    up a newly registered or changed `webhooks.json` URL; add the new webhook
    before deleting the old one (AEM allows up to 2 webhooks per site) for a
    zero-gap cutover.
- **Reusable GitHub Actions:** Internalized `.github/actions/connector-github`
  and `.github/actions/verify-indexed` consumed by Arbory's publishing repos.

### Gateways

| Cluster | Hostname | Routes |
| --- | --- | --- |
| Processing / Ingestion | `https://so-arborydigital-arboryda-7cef6.eu-south-mil-processing.prod-ext.streamx.cloud` | `/aem-webhook` → `ingestion/aem-webhook-relay:8085`, `/` → `ingestion/rest-ingestion:8080` (`/ingestion/v2/cloudevents`, `/q/health`) |
| Edge / Delivery | `https://so-arborydigital-arboryda-7cef6.eu-south-mil-edge.prod-ext.streamx.cloud` | `/search` → `edge/opensearch-sink:8082`, `/` → `edge/web-server-sink:8084` |

## How publish & unpublish events reach StreamX

1. **AEM Webhook → StreamX relay → GitHub Actions (primary path, in burn-in on `arbory-da` and `arbory-www`):**
   - Any live publish (`POST 200`) or unpublish (`DELETE 204`) — whether from
     `da.live`, Sidekick v7.35+ (`api.aem.live`), or bulk publishing — is written
     to the AEM Admin API audit log.
   - At most once a minute, Adobe POSTs `{"org", "site", "nextToken"}` with
     `Authorization: token <WEBHOOK_SECRET>` to `https://<processing>/aem-webhook`.
   - `aem-webhook-relay` validates the token in constant time, looks up
     `org/site` in its `ROUTE_MAP` allow-list, and dispatches
     `event_type: "aem-log-webhook"` to that site's GitHub repo. It returns
     `204` to Adobe **only** when GitHub returns `204` (`502` otherwise), so
     Adobe retains the `nextToken` cursor and replays on transient failures.
   - The site's `streamx-webhook-sync.yaml` workflow runs `.github/streamx/log-sync.py`
     against `GET https://api.aem.live/{org}/sites/{site}/log?nextToken=...`
     (following `links.next`), filters to `route == "live"`, skips non-page
     assets (`.json`, `.xml`, etc.), normalizes folder URLs (`/en/` → `/en/index.md`),
     derives canonical IDs via `.github/streamx/subject.sh`, deduplicates rapid
     edits by `(timestamp, seq)`, skips excluded paths (e.g. `/drafts/`, `/nav`)
     on publish while still withdrawing them on unpublish, sends CloudEvents to
     `rest-ingestion`, and verifies index freshness/removal via `verify-indexed@v1`.
2. **Legacy `resource-published` / `resource-unpublished` (parallel during burn-in):**
   - `da.live` single-page publishes still emit direct GitHub dispatches to
     `streamx-publish.yaml` and `streamx-unpublish.yaml`. Sidekick v7.35+ no
     longer emits these (moving to `api.aem.live`), which is why the webhook
     pipeline above replaces them.
3. **Inside the mesh:** `rest-ingestion` publishes to `inbox.pages` →
   `indexable-resources-producer` fetches the rendered HTML from `aem.live` and
   extracts fields/facets → `relay.indexable-resources` fans out to both
   `opensearch-sink` (via `indexable-resources-relay`) and `web-server-sink`
   (via `indexable-resources-sql-transformer` and `rendering-engine`).

## Measured end-to-end latency (Publication → Appearing in search)

Measured across 13 real single-page `api.aem.live` / `admin.hlx.page` publishes
on `arbory-da` and `arbory-www` (2026-12-29), plus two 1-second wall-clock
search-visibility probes against `eu-south-mil-edge`:

| Stage | Min | Median | Average | Max | Notes |
| --- | ---: | ---: | ---: | ---: | --- |
| **1. AEM publish → Webhook → StreamX relay → GitHub dispatch** (`n=13`) | 18.6 s | 28.3 s | **32.2 s** | 64.9 s | Dominated by Adobe's ≤1/min webhook window (~0–60 s); `aem-webhook-relay` itself takes ~0.2–0.4 s |
| **2. GitHub Actions (`plan` + `sync` runner + baseline + `connector-github` → HTTP 202)** (`n=13`) | 38.8 s | 50.8 s | **53.1 s** | 73.3 s | `plan` (`log-sync.py`) averages **5.8 s**; remainder is spawning the `sync` runner, baseline read, and `connector-github` Java/JBang startup |
| **3. StreamX mesh (`rest-ingestion` 202 → OpenSearch `payload.ingested`)** (`n=11`) | 0.0 s | 0.1 s | **0.1 s** | 0.2 s | Sub-second in-mesh processing (`inbox.pages` → `producer` → `relay` → `opensearch-sink`) |
| **4. OpenSearch refresh (`payload.ingested` → returned in live `/search`)** (`n=2`) | 1.7 s | — | **1.9 s** | 2.0 s | OpenSearch default 1 s `refresh_interval` + query round-trip |
| **Total: Publication → Indexed (`payload.ingested`)** (`n=13`) | 65.3 s | **83.1 s** | **88.4 s** | 118.9 s | |
| **Total: Publication → Visible in search** | ~67 s | **~85 s** | **~90 s (~1.5 min)** | ~121 s | |

> **Known Adobe webhook edge case (2026-12-29, reported to Adobe):** When a **Bulk
> Preview** job (`POST /preview/`) is immediately followed by a **Bulk Live** job
> (`POST /live/`, the standard `da.live/apps/bulk` workflow), the first webhook
> tick (~15 s later) delivers only the preview entries and no follow-up tick
> fires for the Bulk Live entries until another unrelated write nudges the site's
> webhook. Standalone Bulk Live jobs and single-page Preview → Live sequences do
> not exhibit this. See [docs/aem-webhook-poc.md](docs/aem-webhook-poc.md#measured-latency--known-adobe-edge-cases).

## What is in this repo

| | |
| --- | --- |
| [docs/debugging-the-mesh.md](docs/debugging-the-mesh.md) | **Start here when pages are published but not searchable.** Three-minute triage, the chain map, and the failure modes that report themselves as healthy. |
| [docs/deploying.md](docs/deploying.md) | **Read before merging anything.** What a merge rolls and what it costs readers, hostnames as cluster names, the console's own commits to this repo, moving a mesh between regions, replicas and sizing, stalled rollouts, migrations, secrets and tokens. |
| [docs/aem-webhook-poc.md](docs/aem-webhook-poc.md) | **AEM Webhook → StreamX relay setup & live gotchas.** How `aem-webhook-relay` runs inside StreamX on stock `node:22-alpine`, plus `api.aem.live` API key, secret, and webhook registration commands. |
| [.github/actions/connector-github](.github/actions/connector-github/README.md) | Internalized StreamX connector action — no third-party actions, so it runs under a restrictive actions allow-list. |
| [.github/actions/verify-indexed](.github/actions/verify-indexed/README.md) | Asserts a document actually reached the search index, rather than that the API accepted the event. |
| `mesh/` | Mesh definition, service configs (including `configs/aem-webhook-relay/`), encrypted secrets, and `service-init` migrations (run at sink startup, in version order). |
| `scripts/webhook-relay/` | Unit and HTTP server tests (`node --test scripts/webhook-relay/test_*.mjs`, run in `Verify mesh` CI). |
| `scripts/vendor/` | Guards and sync tooling for the vendored actions. |
| `scripts/reindex/` | Rebuild an index by re-publishing a site. |
| `mesh/sources/`, `scripts/mesh/build-migrations.py` | Readable sources (painless, search templates, mappings) for the `service-init` migrations, and the builder that writes them; `test_search_local.py` runs every migration against a local OpenSearch and exercises the search page's requests. |
| `scripts/mesh/local-opensearch.sh`, `.claude/skills/local-opensearch/` | The local OpenSearch that test runs against, kept in `.local/` (gitignored): `install`, `start`, `stop`, `status`. The Claude Code skill offers to install it when you work on templates or migrations. |
| `scripts/search/watch_search.py` | Watch search on one or more edges through a deploy or a region move; reports each edge's longest outage. |

Note that merges to `main` trigger a mesh redeploy — this repository is the
config source for the deployed mesh. The StreamX console also commits here
(`Update mesh/cloud-config.yaml`), so pull before you branch.
