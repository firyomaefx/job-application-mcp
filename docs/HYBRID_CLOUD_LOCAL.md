# Hybrid Cloudflare + local job application (architecture)

This document maps your **Cloudflare dashboard + laptop executor** spec onto **job-application-mcp** without moving parsing, scraping, matching, or auto-apply to the edge.

## Objective (unchanged)

| Layer | Responsibility |
| --- | --- |
| **Cloudflare** | Web UI, resume upload, job list + scores, Apply clicks, status dashboard, **buffer when laptop is offline** |
| **Windows 11 laptop** | Parse CV, search/match (JobSpy, etc.), queue, Playwright auto-apply, SQLite source of truth |

**Constraint:** zero-drop resumes and apply intents; survive sleep, tunnel drops, and CAPTCHA pauses.

## What you already have (reuse — do not rewrite)

| Spec piece | Existing in this repo |
| --- | --- |
| Local API | HTTP bridge `src/http.ts` (`127.0.0.1:8787`, `POST /call`, bearer token) |
| Parse résumé | `parse_cv` (PDF/DOCX/TXT under `JOB_MCP_DATA_DIR`) |
| Job store + match | `analyze_job`, `match_cv`, `start_campaign` |
| Apply queue + states | `apply_queue` (`pending` → `ready` → `applying` → `paused` / `done` / `failed`) |
| Auto-fill + submit (ATS) | `execute_autofill`, Playwright `desktop/runner/campaign-worker.mjs`, extension runner |
| Policy guard | `classifyApplyUrl` — no LinkedIn/Indeed apply automation in core |
| Discovery | `scripts/jobspy-import.mjs` (optional Python JobSpy) |
| Desktop golden path | Campaign wizard — [AUTO_APPLY_CAMPAIGN.md](./AUTO_APPLY_CAMPAIGN.md) |

**Recommendation:** extend the **Node/TypeScript bridge** on the laptop, not a parallel FastAPI stack, unless you need Python-only parsers on the same port.

## Target topology

```mermaid
flowchart TB
  subgraph edge [Cloudflare]
    Pages[Pages dashboard]
    Worker[Worker API]
    R2[R2 resume blobs]
    KV[KV pending commands]
    Access[Access or Bearer]
  end
  subgraph laptop [Windows 11 laptop]
    Sync[edge-sync.mjs]
    Tunnel[cloudflared optional]
    Bridge[HTTP bridge :8787]
    SQLite[(SQLite JOB_MCP_DATA_DIR)]
    PW[Playwright worker]
  end
  User --> Pages
  Pages --> Worker
  Worker --> R2
  Worker --> KV
  Sync -->|poll HTTPS| Worker
  Sync --> Bridge
  Tunnel -.->|debug only| Bridge
  Bridge --> SQLite
  Bridge --> PW
  Bridge -->|"phase 2+ push status"| Worker
  Worker --> Pages
```

### Ingress when laptop is asleep or offline

1. User uploads PDF/DOCX on Pages → Worker writes object to **R2** and metadata to **KV** (`upload:{id}`).
2. User clicks **Apply** on a job row → Worker stores intent in **KV** (`apply:{id}`).
3. When the laptop is back, **`npm run edge:sync`** (`scripts/edge-sync.mjs`):
   - `GET /api/sync/pending` → `GET /api/sync/download/:id` → `parse_cv` on the loopback bridge.
   - Pending applies → `start_campaign` on the bridge.
   - `POST /api/sync/ack` after successful local handling.
4. Pages shows buffered status from Worker; laptop→edge status push lands in a later phase (`/edge/push`).

## Cloudflare components

### A. Pages (`edge/pages/`)

Three views (from your spec):

1. **Upload + profile preview** — show parsed fields returned from laptop (`get_profile`, `list_cvs` preview).
2. **Search results** — read-only list from laptop (`list_job_inbox` / custom `list_matched_jobs`); scores from existing match pipeline.
3. **Queue tracker** — mirror `list_apply_queue` statuses (`Queued` ≈ `ready`, `Applying`, `Applied` ≈ `done`, `Needs Manual Review` ≈ `paused`, `Failed`).

Auth: **Cloudflare Access** or shared **Bearer** (`EDGE_API_TOKEN` on Worker routes).

### B. Worker + R2 + KV (zero-drop buffer) — Phase 1 in repo

| Store | Contents |
| --- | --- |
| **R2** | Raw resume bytes, optional redacted exports |
| **KV** | Upload metadata, pending apply payloads, last-sync cursor, laptop `last_seen` |

Implemented under `edge/worker/`. Do **not** run Playwright or JobSpy on Workers — only buffer and serve sync APIs.

### C. Tunnel (`cloudflared` on Windows) — optional, high risk

**Default hybrid sync does not need an inbound tunnel** (`edge-sync.mjs` polls the public Worker).

If you still publish the loopback bridge:

1. Set a long random `JOB_MCP_HTTP_TOKEN` and `JOB_MCP_HTTP_REQUIRE_AUTH=1` (bridge refuses to start without a token).
2. Put **Cloudflare Access** in front of the tunnel hostname (bearer alone is not enough for a public URL — tunnel traffic hits the bridge as `127.0.0.1`, so IP checks cannot distinguish it from local callers).
3. Without both Access and a token, internet clients could reach `POST /call` and `POST /settings`; `GET /health` only lists tools when the bearer is valid.

### D. Laptop supervision

| Service | Role |
| --- | --- |
| `cloudflared` | Optional tunnel (debug); not required for edge sync |
| HTTP bridge | `npm run serve:http` or Electron desktop (already forks bridge) |
| Playwright worker | On demand or after `start_campaign` |
| Sync agent (`edge:sync`) | Polls the public Worker API (no tunnel required) |

Register for **auto-restart on boot** (Task Scheduler / NSSM).

## Local API additions (suggested endpoints on bridge)

These wrap existing MCP tools — no duplicate business logic:

| Endpoint | Behavior |
| --- | --- |
| `POST /edge/ingest-resume` | Save file under `data/incoming/`, `202` + id (Phase 1 uses Worker + sync instead) |
| `POST /edge/sync/push` | Laptop pushes jobs + queue snapshot JSON (phase 2+) |
| `GET /health` | Liveness; add `last_sync` when sync agent reports in |

Long work stays **async**: ingest returns immediately; `parse_cv` / `start_campaign` / auto-apply run in the existing SQLite-backed queue (same as `apply_queue` + campaign worker).

## Fail-safe behaviors

| Failure | Behavior |
| --- | --- |
| Laptop sleep | R2/KV hold uploads and Apply clicks; sync on wake |
| Tunnel drop | Pages still accept uploads; sync uses public Worker URL, not the tunnel |
| CAPTCHA / login | `pause_for_human` + notification (desktop); status **Needs Manual Review** in UI |
| Mid-application crash | Queue item stays `applying`/`paused`; worker retries from `list_apply_queue` |
| Anti-bot | No stealth bypass in core; user completes step, resume queue |

## Security & privacy

- Résumés and applications remain on disk under `JOB_MCP_DATA_DIR` (laptop).
- R2 is a **transit buffer** — define retention (e.g. delete object after laptop ACK + 7 days).
- Encrypt R2 at rest (Cloudflare default); **Cloudflare Access** on Pages, Worker, and **any tunnel hostname** that reaches the HTTP bridge.
- Bridge: `JOB_MCP_HTTP_TOKEN` + `JOB_MCP_HTTP_REQUIRE_AUTH=1` before `cloudflared`; `/health` tool enumeration requires the same bearer as `/call`.
- Align with AGPL/local-first: **edge code open**; no requirement to use paid Cloudflare beyond what you choose.

## Implementation phases

| Phase | Deliverable |
| --- | --- |
| **0** | This doc + [CLOUDFLARE_WINDOWS_SETUP.md](./CLOUDFLARE_WINDOWS_SETUP.md) |
| **1** (in repo) | `edge/worker` (R2 + KV + sync APIs), `edge/pages` upload/apply MVP, `scripts/edge-sync.mjs`, `src/edge/local-ingest.ts` |
| **2** | Laptop push: profile + job snapshots to Worker for Pages views 2–3 |
| **3** | Pages job list + live queue tracker |
| **4** | Status sync (`list_apply_queue` → Pages tracker) |
| **5** | Hardening: DO queue, idempotency keys, retention policies |

**Repo paths (Phase 1):** Worker routes `/api/resume`, `/api/apply`, `/api/sync/pending|download|ack`; laptop runs `npm run edge:sync` on a schedule.

Laptop campaign UX works **without** Cloudflare (desktop wizard + Playwright).

## Decisions (chosen defaults)

1. **Account layout** — one Cloudflare account; Pages + Worker + R2 + KV (you replace placeholder IDs in `wrangler.jsonc`).
2. **Parser on laptop** — **`parse_cv` (Node)**; no FastAPI/PyMuPDF sidecar in v1.
3. **Sync direction** — **laptop polls** the public Worker (`JOB_MCP_EDGE_URL`); tunnel optional for remote bridge access only.
4. **Tenancy** — **single-user** Bearer (`EDGE_API_TOKEN` + `JOB_MCP_EDGE_TOKEN`); multi-user later via Access + per-user KV prefixes.

## Out of scope (per product rules)

- Running auto-apply or JobSpy **on Cloudflare Workers**
- LinkedIn/Indeed **apply** automation in core
- Gating free-core features behind a hosted paid API

---

*Spec received 2026-11-20; section D (local parser LLM) was truncated in the source message — confirm PyMuPDF-only vs local LLM enrichment before Phase 2.*