# StreamX Tooling & Indexing Triage (Arbory Internal)

Internal reference for Arbory engineers operating and troubleshooting StreamX meshes (both `arbory-streamx` and client deployments such as RSM). Complements [debugging-the-mesh.md](debugging-the-mesh.md) and [deploying.md](deploying.md).

---

## 1. Which tool answers which question

| Question | Right tool | What it cannot tell you |
|---|---|---|
| Did a merge actually deploy (not just git-sync)? | **StreamX Console → Deployment tab** (`Repo sync → Validation → Mesh creation → Deployment`) or console API `/api/v1/organizations/<org>/projects/<id>/mesh` → `deploymentConfig` | No history across deploys; event lines only accumulate while the tab stays open. |
| Why did `opensearch-sink` or `indexable-resources-producer` drop a doc? | **StreamX Console → Services → Show logs** (or ask StreamX support if logs are unavailable/truncated) | Delivery hosts never expose `/_mapping`, `/_cat/indices`, or `/q/health`. |
| Is the mesh indexing *anything* right now, and do replicas agree? | **Direct edge `/search/<template>/`** (unauthenticated): 12x count/`_score` sampling + full `payload.ingested` scan with `sort` | Cannot explain *why* a specific document was rejected after HTTP 202. |
| Will a new migration, mapping, or search template parse & behave properly? | **Local OpenSearch** (`scripts/mesh/local-opensearch.sh` + `scripts/mesh/test_search_local.py`) | Does not simulate Pulsar/producer XPath extraction or StreamX platform quotas. |
| How do I run a full mesh locally or push test payloads? | **StreamX CLI** (`streamx-dev/streamx-cli`) | Does **not** expose cloud Deployment-tab status or cloud pod logs. |
| Did a publish event reach GitHub and pass verification? | **GitHub Actions Jobs API** (`gh api repos/<owner>/<repo>/actions/jobs/<JOB_ID>/logs`) | Cannot see Adobe publishes that never emitted a `repository_dispatch`. |
| Does an edge have downtime during a deploy? | `scripts/search/watch_search.py` | Only observes the delivery surface, not internal backlog. |

---

## 2. StreamX CLI (`streamx-dev/streamx-cli`) — scope & limits

- **Requirements:** Java 17+ and Docker.
- **Install:** `brew install streamx-dev/tap/streamx` (macOS/Linux) or Scoop on Windows (`scoop bucket add streamx-dev https://github.com/streamx-dev/scoop-streamx-dev.git && scoop install streamx`).
- **Commands:** `init`, `run`, `dev`, `publish`, `unpublish`, `batch`, `stream`, `deploy`, `undeploy`.
- **When to use it:** Local mesh reproduction (`streamx run -f mesh/mesh.yaml`, with optional Grafana/Tempo/Prometheus observability via Docker) and local ingestion testing.
- **When NOT to reach for it:** Checking whether a cloud push passed quota validation, inspecting cloud pod restarts/STX-400 missing replicas, or reading cloud `opensearch-sink` logs — use the StreamX Console Deployment and Services tabs for all of those.

---

## 3. Fast triage when "published pages aren't in search"

Always separate missing pages into three distinct causes before assuming a mesh outage:

### Step A — Confirm the mesh is alive across every edge & replica
1. Sample `hits.total.value` (with `size=0`) **at least 12 times** per edge to hit every `opensearch-sink` replica.
2. Page through the full index **with a deterministic sort** (e.g. `sort=date:desc`) and bucket `payload.ingested` by day/hour. Never trust an un-sorted paged scan across multiple replicas — replica ordering differences will silently drop and duplicate IDs across pages.
3. If new pages are landing today across all edges, **the pipeline is alive** — move immediately to Step B.

### Step B — Separate "never sent" from "accepted (202) and dropped"
Check the publishing repo's `streamx-publish` workflow runs:
- **Gotcha with `gh`:** `gh run view <RUN_ID> --log-failed` frequently returns empty output on enterprise repos. Pull the raw job log via the API instead:
  ```bash
  gh api repos/<owner>/<repo>/actions/jobs/<JOB_ID>/logs
  ```
- **Ignore benign non-index runs:**
  - Fast runs (<18s) where `publish-to-streamx` was skipped are usually non-`.md` assets (`.json` sheets) or `/fragments/*.md` chrome. Confirm via the `check-event-status` job log.
  - Runs that invoked `streamx-verify-indexed.sh absent` are intentional `noindex` or redirect withdrawals, not failed publishes.
- **Bucket 1 — No workflow run exists for a live page:** Upstream of StreamX. Common causes:
  - Bulk publish (`da.live/apps/bulk`) or scheduled publishing (AEM does not emit per-page `resource-published` webhooks for bulk runs).
  - Dropped Adobe webhook notifications (observed on RSM Dec 17–23: 51 of 248 live page publishes produced no GitHub dispatch, correlated with ~1.7s vs. ~2.8s Adobe admin request durations and concentrated on one publisher's tooling/session).
  - **Mitigation:** Targeted re-send of missing/stale paths + a nightly reconcile job comparing the site's query index against the edge index.
- **Bucket 2 — Workflow sent the CloudEvent (HTTP 202), then timed out at 300s on every edge:** In-mesh drop (see Section 4).

### Step C — Verify feeds off inspecting networks
Corporate/proxy networks that inspect TLS traffic can stall large feed responses (observed with RSM's `corporatesight` feed timing out at 165s on an inspecting network while answering `200` in 1.1–1.6s from an uninspected host). Re-run feed verification from an uninspected machine before escalating a feed timeout.

---

## 4. Known silent-drop failure modes inside StreamX

Because `rest-ingestion` returns HTTP `202` asynchronously and OpenSearch bulk rejections are not surfaced to callers, rejected documents vanish silently (or leave a stale prior copy on older edges while being completely absent on newly added edges).

### Failure mode A — Unmapped secondary date fields (`date_detection: true` trap)
Observed during the Dec 2026 RSM investigation (19 pages with non-`yyyy-MM-dd` dates such as `2027-1-19` or `November 04, 2026`):
- Even if `payload.date` is explicitly mapped with `"ignore_malformed": true`, check `indexable-resources-producer.yaml` for **any other extractor reading `<meta name="date">`** (e.g., `feed_date` extracted with `facet: false` for `sql-transformer`).
- If that secondary field is **not** scrubbed by the OpenSearch ingest pipeline and has **no explicit mapping**, OpenSearch's default `date_detection: true` dynamically maps it as `type: date` with `ignore_malformed: false` on the first ISO-dated document.
- Every subsequent document with an unpadded or prose date then passes `payload.date` and fails OpenSearch's `mapper_parsing_exception` on the secondary field — rejecting the entire write silently.
- **Guardrail for every Arbory StreamX mesh:**
  1. Never let feed-only (`feed_*`) fields reach OpenSearch unmapped; strip them in the OpenSearch `default-local` ingest pipeline (`sql-transformer` reads them upstream from Pulsar, so feeds are unaffected), or explicitly map them as `keyword` / set `date_detection: false`.
  2. Normalize unpadded `yyyy-M-d` dates in the ingest pipeline (and enforce ISO dates at authoring time).
  3. Reproduce candidate mapping rejections locally against `scripts/mesh/local-opensearch.sh` before deploying a fix.

### Failure mode B — Producer / content-driven drops (`ISS-648` class)
Pages with completely valid metadata and ISO dates can still be dropped after HTTP 202 due to body HTML quirks (confirmed on RSM: a 24 KB inline `data:image/png;base64` URI stopped a page from indexing until moved to DAM; untested candidate on a second page: `&#x3C;$` adjacency). Always request the exact `indexable-resources-producer` and `opensearch-sink` pod log lines for a known ingestion timestamp from StreamX when a well-formed page times out at 300s.
