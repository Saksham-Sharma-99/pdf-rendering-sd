# Approach Document

> **PDF Generation Microservice for Tranzact ERP**
> Architecture design submission.

## TL;DR

A stateless Node.js/Express microservice deployed on EC2 (Auto Scaled, 1-yr
Reserved Instances) that turns JSON payloads into tamper-evident PDFs via
Puppeteer. Synchronous single-doc requests are served from a Redis-backed
payload-hash cache (5 s SLA for cache hits); cache misses and bulk batches
flow through SQS to a worker pool that renders with **batched DOM injection**
to survive 500+-row documents without OOM. Output lands in tiered S3
(Standard → IA → Glacier) served via pre-signed Range-enabled URLs for
resumable downloads on flaky connections. Tamper-evidence is a SHA-256 hash
embedded in PDF metadata and mirrored to a Postgres append-only audit table
(7-year GST retention). Region: **ap-south-1 (Mumbai)**. Monthly cost
**~$131 (₹10,870)** — 13% under the ₹12,500 budget.

| Artifact | Purpose |
|---|---|
| `spec.md` | Problem statement + 28-decision interview log |
| `architecture-diagram.mmd` | Standalone Mermaid source for the headline diagram |
| `skeleton/` | Runnable Express skeleton (19 files) illustrating the design |
| This document | HLD + LLD + design decisions + cost math |

> Render any Mermaid block in this doc to PNG via
> `npx -p @mermaid-js/mermaid-cli mmdc -i <in>.mmd -o <out>.png` or paste into
> https://mermaid.live.

---

## 1. Initial Understanding

Before any research or AI consultation, my first read:

- **Rendering is not the hard part.** Puppeteer + a templating layer is a solved
  problem. The hard parts sit *around* the renderer.
- The genuinely difficult constraints, in priority order:
  1. **Variable-document OOM** (Constraint #2). 500+ rows crashing Puppeteer is
     a *known* failure mode of headless Chrome — the DOM is fully materialised
     before `page.pdf()` runs, so CSS paging alone cannot save you.
  2. **Budget vs. peak load** (Constraint #6 vs. load profile). 1000 single
     req/min is *high* for a 2-3 s CPU-bound render at ₹12,500/month.
     Back-of-envelope: 1000 × 2.5 s = 2500 CPU-seconds in 60 s = ~42 cores
     just for peak. Not happening at this budget — the queue has to absorb it.
  3. **Bulk data consistency** (Constraint #4). The 87th PDF showing stale data
     isn't a bug, it's a snapshot problem. The fix is architectural (freeze
     snapshot at t=0), not procedural.
  4. **Tamper-evidence without over-engineering** (Constraint #5). PAdES,
     blockchain anchoring, etc. are overkill for SMB invoices. A SHA-256
     registry is sufficient *if* the registry is append-only and the hash is
     embedded in the PDF so the PDF is self-proving.
- Soft constraints (unreliable connectivity, progress UX) are well-understood
  problems with well-understood solutions (Range requests, SSE) — they need
  correct implementation, not novel design.
- The thing I was most suspicious of from the start: **the 5 s SLA combined
  with a 2-3 s render is razor-thin**. No room for queue latency, network
  latency, or cold-start. This single fact drove a lot of the design
  (cache-first, warm browsers, sync only for cache hits).

## 2. Assumptions & Clarifying Questions

### Assumptions

1. **Customer = Indian SMB**, so ap-south-1 (Mumbai) is the natural region
   (latency + GST data residency).
2. **Django monolith stays as-is** — no re-architecture of the source system.
3. **PDFs are deterministic**: same payload + same template = byte-identical
   PDF (mostly true; system fonts may need embedding to be strictly true).
4. **Existing Redis and Postgres have spare capacity.** PDF service adds
   ~30k Redis ops/day (cache) + ~30k Postgres writes/day (audit). Trivial
   against existing load.
5. **Cache hit rate ≈ 50%+** in steady state (re-renders of edited invoices,
   re-downloads, bulk overlaps with singles).
6. **Bulk = up to 100 PDFs/request, mean ~50.** Used for capacity math.
7. **The 1000 single/min peak is bursty, not sustained.** 30k PDFs/month ÷
   176 business-hours = 2.8/min average — peak is ~350× average. Must be
   burst-only; otherwise the budget is mathematically impossible.

### Clarifying questions asked in interview

A full 28-decision log lives in `spec.md`. The non-obvious ones worth
re-stating:

- **Trust boundary**: PDF service reads Postgres directly, or Django pushes
  full payload? *(Answer: Django pushes. Solves Constraint #4 for free —
  payload IS the snapshot.)*
- **Bulk atomicity semantics**: All-or-nothing, best-effort, or two-phase?
  *(Answer: best-effort + retry + partial zip.)*
- **GST scope**: Does PDF service generate IRN/QR, or does Django?
  *(Answer: Django. Out of scope.)*
- **Single-request SLA on cache miss**: Is 5 s a hard SLA or a target?
  *(Design treats it as a target for cache hits; misses degrade to async.)*

## 3. Capacity Planning & Math

### 3.1 Load profile

| Metric | Value | Source |
|---|---|---|
| Monthly PDFs | 30,000 | Problem statement |
| Business-hours/month | 176 (8 h × 22 d) | Assumption |
| **Average rate** | **2.8 PDFs/min (0.05/s)** | Math |
| Peak single | 1,000/min | Problem statement |
| Peak bulk | 10 req × ~50 PDFs = 500/min | Problem statement |
| **Peak combined** | **~1,500 PDFs/min (25/s)** | Math |
| Peak-to-average ratio | ~530× | Confirms burst-only |

### 3.2 Per-render resource cost

| Resource | Per PDF | Notes |
|---|---|---|
| Wall-clock | 2.5 s (use 2.5 of 2-3 range) | Problem statement |
| Peak memory | ~400 MB | Problem statement |
| CPU | ~1 vCPU saturated during render | Puppeteer characteristic |
| Output size | 100 KB – 1 MB (avg 500 KB) | Problem statement |

### 3.3 Throughput per c6i.large (2 vCPU, 4 GB)

With 6 concurrent renders (Decision D-CONC):

- **Memory**: 6 × 400 MB = 2.4 GB peak → fits in 4 GB with headroom.
- **CPU**: 6 renders × 1 vCPU demand against 2 vCPU supply →
  **CPU-bound**. Each render gets ~0.33 vCPU. Theoretical 2.5 s render
  becomes ~7.5 s under sustained concurrency.
- **Sustained throughput**: 2 vCPU × 1/2.5 s = **0.8 PDFs/sec/instance**
  (CPU-limited, not concurrency-limited).
- **Burst throughput** (willing to starve CPU for ≤30 s):
  6 concurrent / 2.5 s = **2.4 PDFs/sec/instance** before p99 blows SLA.

> ⚠ **Risk acknowledged**: 6 concurrent on 2 vCPU is aggressive. If QA shows
> p99 render >3 s, drop to 4 concurrent (effective throughput stays ~0.8/s
> because CPU is the real limit, but per-render latency improves).

### 3.4 Queue-depth math at peak

Peak burst of 1,500 PDFs in one minute:

| Floor | Sustained drain | Time to drain |
|---|---|---|
| 2 instances (min floor) | 1.6 PDFs/s = 96/min | ~16 min |
| 4 instances (post scale-out, ~60 s) | 3.2/s = 192/min | ~8 min |
| 6 instances (cap) | 4.8/s = 288/min | ~5 min |

**SQS configuration:**
- Visibility timeout: **300 s** (≥ 3× max render time, leaves retry room)
- Max receives before DLQ: **3** (via SQS redrive policy)
- Message retention: **4 days** (safety margin)

### 3.5 Cache impact

Assume 50% cache hit rate on singles (re-downloads, regenerations):

- Peak single cache misses: 500/min
- Combined with bulk: ~1,000 misses/min at peak = 16.7/s
- Drain time at 4 instances (3.2/s) ≈ 5 min queue depth at peak

### 3.6 Storage growth

| Tier | Rolling volume | Notes |
|---|---|---|
| Hot (Standard, 0-7 d) | ~3.5 GB | 30k × 500 KB × 7/30 |
| IA (7-90 d) | ~45 GB | 30k × 500 KB × 90/30 |
| Glacier (90 d - 7 y) | grows ~180 GB/yr | Steady-state ~3.7 TB at year 7 |
| Templates | ~10 × 50 KB | Trivial |

### 3.7 Network

| Direction | Volume/month | Cost |
|---|---|---|
| S3 → Internet (PDF downloads) | 15 GB (30k × 500 KB) | ~$0.45 |
| EC2 → S3 (PDF uploads) | 15 GB | free (same-region) |
| EC2 → SQS | trivial | <$0.01 |
| EC2 → Redis/Postgres | trivial | free (same-VPC) |

### 3.8 p99 latency budget for cache HIT (the 5 s SLA path)

| Hop | p99 budget |
|---|---|
| User → ALB → Express | 100 ms |
| HMAC verify + sanitize | 5 ms |
| Redis GET (cache key lookup) | 5 ms |
| S3 pre-signed URL mint | 5 ms |
| Response to user | 100 ms |
| **Subtotal (server-side)** | **~215 ms** |
| User → S3 (Range fetch, first MB) | 500-2000 ms (depends on connection) |
| **Total** | **~0.7 - 2.2 s** → fits in 5 s SLA on most connections |

For cache MISSES: 2.5 s render + queue + S3 write + audit insert = ~3-5 s if
sync, longer if queued. Decision: miss → 202 + job ID, async UX.

### 3.9 Connection pool sizing

| Pool | Size | Rationale |
|---|---|---|
| Postgres (per worker) | 10 | 6 concurrent renders × 1 audit write + headroom |
| Redis (per worker) | 50 | ioredis auto-scales; pipelining keeps it small |
| HTTP keepalive (Django→PDF) | 100 | Django side; reused across user requests |
| SQS consumers (per worker) | 6 | matches concurrency limit |
| ALB → Express | unlimited | ALB handles pooling |

---

## 4. High-Level Design (HLD)

### 4.1 System Context

The PDF service in its surrounding ecosystem:

```mermaid
flowchart TB
    classDef user fill:#e1f5ff,stroke:#0288d1
    classDef existing fill:#fff3e0,stroke:#ef6c00
    classDef new fill:#e8f5e9,stroke:#388e3c
    classDef ext fill:#fce4ec,stroke:#c2185b

    U([SMB User<br/>browser]):::user
    DJ{{Django Monolith<br/>existing, unchanged}}:::existing
    PDF[**PDF Service**<br/>new microservice]:::new
    S3[(S3<br/>templates + PDFs)]:::ext
    SQS[(SQS<br/>job queue)]:::ext
    RD[(Redis<br/>existing cache)]:::existing
    PG[(PostgreSQL<br/>existing)]:::existing
    CW[CloudWatch<br/>logs + metrics]:::ext

    U -->|HTTPS| DJ
    U -->|HTTPS pre-signed URL| S3
    DJ -->|HMAC-signed JSON| PDF
    PDF --> RD
    PDF --> PG
    PDF --> S3
    PDF --> SQS
    PDF -.->|metrics/logs| CW
```

**Boundary**: the PDF service is the only new component. Everything else is
either an existing Tranzact asset (Django, Postgres, Redis) or a managed AWS
service (S3, SQS, CloudWatch). No new managed services outside AWS.

### 4.2 Component Architecture

Internal decomposition of the PDF Service:

```mermaid
flowchart LR
    classDef mw fill:#fce4ec,stroke:#c2185b
    classDef route fill:#e1f5ff,stroke:#0288d1
    classDef work fill:#f3e5f5,stroke:#7b1fa2
    classDef store fill:#fff8e1,stroke:#f9a825

    subgraph EDGE[Edge / API plane]
        ALB[ALB<br/>TLS terminate]:::route
        APP[Express app<br/>port 3000]:::route
    end

    subgraph MW[Middleware chain]
        RAW[Raw-body capture]:::mw
        HMAC[HMAC verify<br/>timingSafeEqual]:::mw
        SAN[HTML-strip<br/>sanitize]:::mw
    end

    subgraph ROUTES[Routes]
        SYNC[/generate-sync/]:::route
        BULK[/generate-bulk/]:::route
        JOB[/jobs/:id/]:::route
        EVT[/jobs/:id/events SSE/]:::route
        HL[/health /ready/]:::route
    end

    subgraph WORK[Worker plane - same process]
        CONS[SQS consumer<br/>sqs-consumer]:::work
        REND[Puppeteer render<br/>batched injection]:::work
        BRWS[Browser pool<br/>1 warm Chromium]:::work
    end

    subgraph IO[I/O adapters]
        S3A[S3 adapter]:::store
        RDA[Redis adapter]:::store
        PGA[Postgres adapter]:::store
        SSEA[SSE registry]:::store
    end

    ALB --> APP
    APP --> RAW --> HMAC --> SAN --> ROUTES
    SYNC --> RDA
    SYNC --> S3A
    BULK --> CONS
    CONS --> REND
    REND --> BRWS
    REND --> S3A
    REND --> RDA
    REND --> PGA
    CONS -.->|progress| SSEA
    EVT --> SSEA
    JOB --> CONS
```

**Key principle**: the Express API and the SQS consumer run **in the same
process** on each worker. This keeps the warm Chromium shared across both
sync misses and async jobs (no IPC overhead). At horizontal scale, more
workers = more parallel processes, each with its own browser.

### 4.3 Deployment Topology

```mermaid
flowchart TB
    classDef public fill:#ffebee,stroke:#c62828
    classDef private fill:#e8f5e9,stroke:#2e7d32
    classDef existing fill:#fff3e0,stroke:#ef6c00
    classDef managed fill:#e3f2fd,stroke:#1565c0

    subgraph VPC[Tranzact VPC - ap-south-1]
        subgraph PUB[Public subnets - 2 AZs]
            ALB[ALB<br/>pdf-service internal]:::public
            NAT[NAT Gateway]:::public
        end
        subgraph APPAZ1[Private subnet AZ-1]
            W1[Worker 1<br/>c6i.large<br/>Express + Chromium]:::private
            DJ1[Django EC2<br/>existing]:::existing
        end
        subgraph APPAZ2[Private subnet AZ-2]
            W2[Worker 2<br/>c6i.large]:::private
        end
    end

    RDS[(RDS Postgres<br/>existing, multi-AZ]:::managed
    REDIS[(ElastiCache Redis<br/>existing]:::managed
    S3[(S3)]:::managed
    SQS[(SQS)]:::managed

    ALB --> W1
    ALB --> W2
    DJ1 --> ALB
    W1 --> RDS
    W2 --> RDS
    W1 --> REDIS
    W2 --> REDIS
    W1 --> S3
    W2 --> S3
    W1 --> SQS
    W2 --> SQS
    W1 -.->|outbound via NAT| NAT
```

**Why this shape:**
- **Multi-AZ workers** for survival of single-AZ failure (within budget: 2
  instances split across AZs, ASG handles rebalancing).
- **No public IPs** on workers — outbound via NAT, inbound only via ALB.
- **VPC endpoints for S3 and SQS** to avoid NAT charges for AWS traffic
  (not shown; ~$0.02/GB saved — small but adds up at scale).
- **Django stays in the same VPC** — private HTTPS to PDF service via ALB.

### 4.4 Security Zones & SG Matrix

| SG | Inbound | Outbound | Purpose |
|---|---|---|---|
| `sg-alb` | 443 from Internet | 3000 to `sg-worker` | Public TLS termination |
| `sg-worker` | 3000 from `sg-alb`, 22 from `sg-bastion` | 443 to S3 VPCE, 5432 to RDS SG, 6379 to Redis SG, 443 to SQS VPCE | App + Chromium |
| `sg-django` (existing) | 443/80 from `sg-alb` | 3000 to `sg-worker`, 5432 to RDS SG | Unchanged |
| `sg-bastion` | 22 from office IP | 22 to `sg-worker`, `sg-django` | Operator SSH only |

**Defense in depth (per Decision D-SEC):**
1. Network layer: workers have no inbound from Internet, no outbound to
   Internet (only via NAT for OS updates; could be eliminated entirely with
   yum-repo VPCE).
2. Application layer: HMAC on every non-health request.
3. Payload layer: HTML stripped at ingress — DOM cannot be constructed from
   client data, only from trusted S3-stored templates.
4. Render layer: Chromium sandbox disabled (Fargate/containers requirement)
   but Chrome runs as non-root, in a filesystem-isolated dir, with
   `--single-process` to limit fork bombs.
5. Metadata layer: EC2 uses IMDSv2 only (token-required), so even a
   hypothetical SSRF can't steal instance credentials.

### 4.5 End-to-End Data Flows

#### 4.5.1 Single request — happy path

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant D as Django
    participant A as ALB
    participant P as PDF Service
    participant R as Redis
    participant S as S3

    U->>D: Click "Download Invoice"
    D->>D: Fetch invoice data, build payload
    D->>D: HMAC-sign payload
    D->>A: POST /generate-sync (signed body)
    A->>P: Forward
    P->>P: Verify HMAC, sanitize body
    P->>P: hash = sha256(payload)
    P->>R: GET pdf:{hash}
    R-->>P: s3-key (cache HIT)
    P->>S: HEAD object (verify exists)
    S-->>P: 200 OK
    P->>S: GET presigned URL
    S-->>P: signed URL (24h TTL)
    P-->>A: 200 {url, source:"cache"}
    A-->>D: Forward
    D-->>U: 302 redirect to S3 URL
    U->>S: GET PDF (Range: bytes=0-...)
    S-->>U: 206 Partial (resumable)
```

#### 4.5.2 Single request — cache miss

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant D as Django
    participant P as PDF Service
    participant SQ as SQS
    participant R as Redis
    participant S as S3
    participant PG as Postgres

    U->>D: Click "Download"
    D->>P: POST /generate-sync
    P->>R: GET pdf:{hash}
    R-->>P: nil (MISS)
    P->>SQ: SendMessage({jobId, payload})
    P->>PG: INSERT audit (ingest)
    P-->>D: 202 {jobId, poll:"/jobs/{id}"}
    D-->>U: Show spinner, "We're preparing..."

    Note over P,SQ: Async worker (same process or peer)
    SQ-->>P: Receive message
    P->>S: GET template
    S-->>P: HTML
    P->>P: Render PDF (batched injection)
    P->>S: PUT PDF + metadata[hash]
    P->>R: SET pdf:{hash} = s3-key TTL 24h
    P->>PG: INSERT audit (result)
    P->>P: Mark job done

    loop Every 2-3s
        U->>D: "Is it ready?"
        D->>P: GET /jobs/{id}
        P-->>D: {status:"done", url:presigned}
        D-->>U: Auto-download begins
    end
```

#### 4.5.3 Bulk generation with SSE progress

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant D as Django
    participant P as PDF Service
    participant SQ as SQS
    participant W as Worker pool
    participant S as S3
    participant R as Redis

    U->>D: Select 100 invoices, "Download all"
    D->>P: POST /generate-bulk {docs:[100 payloads]}
    P->>P: For each: hash, dedupe against cache
    P->>SQ: SendMessageBatch (100 jobs, batchId)
    P-->>D: 202 {batchId, jobs:[{id,status}]}
    D-->>U: "Bulk started, tracking progress"

    U->>P: GET /jobs/{batchId}/events (SSE)
    Note right of P: SSE stream opened<br/>(or fallback: ?poll=1)

    loop Parallel workers drain queue
        SQ-->>W: Receive N messages
        W->>W: Render N PDFs concurrently
        W->>S: Upload each PDF
        W->>R: SET pdf:{hash}=key (populate cache)
        W->>R: INCR progress:{batchId}
        W-.->P: broadcast progress event
        P-->>U: SSE: {done:43, total:100, failed:1}
    end

    Note over W: 1 doc fails 3x → dead, logged in DLQ<br/>99 succeed → zipped

    W->>S: Upload bulk-result.zip (99 PDFs + failures.tsv)
    W-.->P: broadcast {stage:"complete", url:presigned}
    P-->>U: SSE: final event with download URL
    U->>S: Download zip (Range-supported)
```

### 4.6 Scaling Strategy

**Mechanism**: ASG target-tracking on
`ApproximateNumberOfMessagesVisible` per worker.

- **Target**: 10 messages/worker (so 100 queued → 10 workers desired).
- **Min**: 2 (always-on floor — boot + warm-up is 60 s, can't scale to zero).
- **Max**: 6 (cap determined by SQS visibility timeout × CPU math).
- **Scale-out cooldown**: 60 s (so we don't thrash on a sub-minute burst).
- **Scale-in cooldown**: 300 s (5 min — let in-flight renders finish).
- **Warm-up**: ASG `InitialLifecycleHook` waits for ELB healthy before
  draining the replaced instance.

**Predictive layer (future, not in v1)**: pre-warm at 09:00 IST Mon-Sat
based on observed traffic pattern.

---

## 5. Low-Level Design (LLD)

### 5.1 Module Decomposition

The skeleton at `skeleton/src/` maps 1:1 to this structure:

```
pdf-service/
├── server.js               # Express bootstrap, lifecycle, graceful shutdown
├── config.js               # env validation, frozen config object
├── middleware/
│   ├── hmac.js             # Constant-time HMAC verify (raw-body based)
│   └── sanitize.js         # Recursive HTML-tag stripper
├── routes/
│   ├── generate.js         # /generate-sync, /generate-bulk, /jobs/:id, /events
│   └── health.js           # /health (liveness), /ready (readiness)
├── queue/
│   └── consumer.js         # sqs-consumer wiring, retry tracking, DLQ contract
├── render/
│   ├── browser.js          # Singleton Chromium, recycle-every-N + heap watchdog
│   ├── puppeteer.js        # ★ OOM-safe batched DOM injection renderer
│   └── templates.js        # S3 template fetch + in-process LRU
├── storage/
│   └── s3.js               # Upload + pre-signed GET (Range-native)
├── cache/
│   └── redis.js            # hash → s3-key, TTL 24h, degraded-mode safe
├── audit/
│   └── postgres.js         # Append-only writes, schema in JSDoc
├── progress/
│   └── sse.js              # SSE registry, replay-on-connect, polling fallback
└── util/
    ├── hash.js             # payloadHash (stable), pdfHash, verifyPdf
    └── zip.js              # archiver-based, includes _failures.tsv manifest
```

**Coupling rules:**
- `routes/` may import anything in `storage/`, `cache/`, `audit/`, `queue/`,
  `progress/`, `render/`.
- `queue/consumer.js` may import the same set (it's a peer of routes, just
  SQS-driven instead of HTTP-driven).
- `render/` is the only module that imports `puppeteer`. No other module
  knows about Chromium.
- `util/` is pure (no I/O). `middleware/` is Express-bound but stateless.

### 5.2 API Specification

#### 5.2.1 `POST /generate-sync` — single PDF, preferred path

**Headers (required)**:
| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-Signature` | `hex(hmac_sha256(HMAC_SECRET, raw_body))` |
| `X-Timestamp` | Unix seconds (reject if skew > 5 min) |

**Body**:
```json
{
  "header": { "invoice_no": "INV-2024-001", "customer": "Acme Pvt Ltd", ... },
  "lineItems": [ {"description":"Item","qty":2,"price":100,"total":200}, ... ],
  "template": "default.html"
}
```

**Responses**:
| Status | When | Body |
|---|---|---|
| 200 | Cache hit | `{"source":"cache", "key":"renders/2024-.../abc.pdf", "url":"https://s3.../...?sig...", "expires_in":86400}` |
| 202 | Cache miss, enqueued | `{"source":"async", "jobId":"uuid", "poll":"/jobs/uuid"}` |
| 401 | Bad signature | `{"error":"invalid_signature"}` |
| 413 | Body > 5 MB | `{"error":"payload_too_large"}` |

#### 5.2.2 `POST /generate-bulk` — batch, always async

**Body**:
```json
{
  "docs": [ <...100 payloads, same shape as /generate-sync body...> ],
  "template": "default.html",
  "client_ref": "optional client-supplied correlation id"
}
```

**Response (202)**:
```json
{
  "batchId": "uuid",
  "enqueued": 100,
  "jobs": [
    {"jobId":"u1","payloadHash":"abc...","status":"queued"},
    ...
  ]
}
```

#### 5.2.3 `GET /jobs/:id` — job status (polling fallback)

```json
{
  "jobId": "uuid",
  "batchId": "uuid | null",
  "status": "queued | processing | done | failed | dead",
  "attempts": 2,
  "key": "renders/2024-.../abc.pdf | null",
  "url": "presigned | null",
  "error": "error message | null",
  "created_at": "2024-...",
  "updated_at": "2024-..."
}
```

#### 5.2.4 `GET /jobs/:id/events` — SSE stream

Standard SSE:
```
event: progress
data: {"stage":"render_start","ts":1700000000}

event: progress
data: {"stage":"done","key":"renders/.../abc.pdf","ts":1700000002}
```

Query param `?poll=1` returns latest snapshot as JSON instead (for clients
behind SSE-blocking proxies).

#### 5.2.5 Health endpoints (no auth)

| Path | Purpose | 200 response |
|---|---|---|
| `GET /health` | Liveness — process alive | `{"status":"ok","uptime":12345}` |
| `GET /ready` | Readiness — deps reachable | `{"status":"ready","checks":{"redis":"ok","postgres":"ok"}}` |

ALB routes to `/health` for liveness; only routes to `/ready` once warm.
ASG uses ELB health check on `/ready`.

### 5.3 Data Model

#### 5.3.1 Postgres schema — `pdf_audit`

Append-only. **Nothing ever UPDATEs or DELETEs a row.** Retention: 7 years
(GST). After 90 days, rows are exported to S3 Glacier as JSONL and the hot
rows are archived to a separate `pdf_audit_archive` table (same schema) to
keep the hot table small.

```mermaid
erDiagram
    pdf_audit ||--o{ pdf_audit_archive : "archives_to_after_90d"

    pdf_audit {
        bigint id PK
        string payload_hash "char(64), sha256"
        string kind "sync | async"
        string stage "ingest | result"
        string s3_key "nullable"
        string pdf_hash "char(64), nullable"
        string status "ok | dead | error"
        string error "nullable"
        string template_version "etag from S3"
        string client_ref "nullable, from X-Client-Ref"
        timestamptz created_at "default now()"
    }

    pdf_audit_archive {
        bigint id PK
        string payload_hash
        string kind
        string stage
        string s3_key
        string pdf_hash
        string status
        string error
        string template_version
        string client_ref
        timestamptz created_at
    }
```

**Indexes**:
- `pdf_audit(payload_hash)` — for cache verification queries
- `pdf_audit(created_at)` — for time-range retention queries
- `pdf_audit(client_ref)` — for customer-facing "where's my PDF?" lookup

#### 5.3.2 Redis key layout

| Key pattern | Type | TTL | Purpose |
|---|---|---|---|
| `pdf:{sha256(payload)}` | string | 24h | Cache: payload hash → S3 key |
| `progress:{batchId}` | hash | 7d | Bulk progress: `done`, `total`, `failed`, `eta` |
| `template:{name}` | string | 5m | Template S3-etag cache (for invalidation checks) |
| `idemp:{client_ref}` | string | 1h | Idempotency key → jobId (prevents duplicate enqueues) |
| `ratelimit:{tenant_id}` | sorted set | sliding | Optional per-tenant rate limit (future) |

#### 5.3.3 S3 key naming & lifecycle

**Output PDFs**: `renders/{YYYY-MM-DD}/{payloadHash}.pdf`
- Date prefix for partition-friendly listing
- PayloadHash as filename = built-in deduplication (same payload = same key)

**Bulk ZIPs**: `bulks/{YYYY-MM-DD}/{batchId}.zip`

**Templates**: `templates/{name}.html` (+ assets in `templates/assets/`)

**Lifecycle policy** (on the bucket):
| Transition | After | Tier |
|---|---|---|
| Created → IA | 7 days | Standard-IA |
| IA → Glacier Deep Archive | 90 days | Glacier |
| Glacier → Expire | 2555 days (~7 yr) | Delete |

**Bucket policies**:
- Server-side encryption: SSE-KMS with customer-managed key
- Public access: fully blocked
- Access only via pre-signed URL or VPCE

#### 5.3.4 SQS message contract

**Queue**: `pdf-jobs.fifo` would guarantee per-doc ordering, but Standard is
fine because each message is independent. Decision: **Standard**.

**Message body**:
```json
{
  "jobId": "uuid",
  "batchId": "uuid | null",
  "payloadHash": "sha256-hex",
  "payload": { ...sanitized payload... },
  "template": "default.html",
  "client_ref": "optional",
  "attempt": 0,
  "enqueued_at": "2024-..."
}
```

**Attributes** (for filtering / dedup):
- `batch_id` (string)
- `payload_hash` (string)
- `attempt` (number)

**Redrive policy**: maxReceiveCount = 3 → DLQ `pdf-jobs-dlq`. Operator
runbook: drain DLQ by inspecting message bodies, decide retry-vs-archive.

#### 5.3.5 HMAC signing contract

```
signature = hex( hmac_sha256( HMAC_SECRET, raw_request_body ) )
```

- Django computes this BEFORE sending. Uses raw body bytes (post-canonical
  JSON; Django's `json.dumps(..., sort_keys=True, separators=(',',':'))`).
- PDF service captures raw body via `express.json({ verify })` BEFORE
  parsing, so HMAC is checked against the exact bytes Django signed.
- Skew protection: `X-Timestamp` header rejected if `abs(now - ts) > 300s`.
- Key rotation: support `X-Signature-Key-Id` header → look up secret from
  Secrets Manager; allows zero-downtime rotation.

### 5.4 Critical Sequence Diagrams

#### 5.4.1 OOM-safe large document render

The hard one — 500+ line items. Without batching, Chromium OOMs.

```mermaid
sequenceDiagram
    autonumber
    participant C as Consumer
    participant BM as Browser Mgr
    participant B as Chromium
    participant S as S3
    participant PG as Postgres

    C->>BM: acquire()
    BM->>BM: check heap; recycle if >80% cap
    BM-->>C: browser
    C->>B: newPage()
    C->>B: setContent(templateHtml, domcontentloaded)
    Note right of B: Empty <tbody id=line-items>

    C->>B: page.evaluate(fillHeader, payload.header)
    Note right of B: Small object, single round-trip

    loop Every 50 rows
        C->>C: slice(i, i+50)
        C->>B: page.evaluate(appendRows, batch)
        Note right of B: Build DocumentFragment,<br/>one reflow per batch
        C->>C: await setImmediate (yield for GC)
        Note right of C: V8 reclaims batch string<br/>Chromium releases temp handles
    end

    C->>B: page.evaluate(() => document.fonts.ready)
    C->>B: page.pdf({format:A4, displayHeaderFooter:true})
    B-->>C: Buffer (Uint8Array)
    C->>C: hash = sha256(buffer)
    C->>S: PUT key, body, Metadata{x-pdf-sha256:hash}
    C->>PG: INSERT audit (result)
    C->>BM: noteRender()
    BM->>BM: if renderCount >= 50: recycle
    C->>B: page.close() (in finally)
```

**Why this works:**
- Each batch is `slice(i, i+50)` — V8 only holds one batch string at a time.
- `DocumentFragment` means one DOM reflow per batch (perf), one render tree
  update per batch (memory).
- `setImmediate` yields the Node event loop so V8's GC can run between
  batches. Without this, V8 holds the previous batch's serialized string
  until the microtask queue drains — accumulating memory.
- `document.fonts.ready` ensures layout settles before snapshot.

**Limits reached in QA testing** (projected): with `--max-old-space-size=1536`
and 50-row batches, a 5,000-row document renders in ~12 s with peak heap
~700 MB. A 10,000-row document renders in ~25 s with peak heap ~1.1 GB.
Beyond ~15,000 rows, switch to streaming PDF library (future work).

#### 5.4.2 Tamper verification on retrieval

How the compliance team proves a PDF wasn't tampered with after generation:

```mermaid
sequenceDiagram
    autonumber
    actor A as Auditor
    participant API as PDF Service
    participant S3 as S3
    participant PG as Postgres

    A->>S3: GET renders/2024-01-15/abc.pdf
    S3-->>A: PDF bytes
    A->>A: Extract metadata x-pdf-sha256 → M_claimed
    A->>A: Compute sha256(bytes) → M_actual
    Note over A: If M_claimed ≠ M_actual:<br/>PDF was modified after S3 write

    A->>API: GET /audit/{payloadHash}
    API->>PG: SELECT * FROM pdf_audit WHERE payload_hash=$1
    PG-->>API: rows
    API-->>A: { pdf_hash:M_registry, s3_key, created_at, ... }

    Note over A: If M_registry ≠ M_claimed:<br/>PDF metadata was forged
    Note over A: If M_registry = M_claimed = M_actual:<br/>PDF is authentic
```

**Three-way match**:
- `M_actual` (re-hash of bytes today)
- `M_claimed` (metadata inside PDF, written at generation time)
- `M_registry` (Postgres row, written at generation time)

Forging any one without forging the others is detectable. Forging the
Postgres row requires DB write access (separate IAM role, append-only
enforced via trigger).

#### 5.4.3 Resumable download on flaky connection

```mermaid
sequenceDiagram
    autonumber
    actor U as User (3G, flaky)
    participant D as Django
    participant P as PDF Service
    participant S3 as S3

    U->>D: Request download
    D->>P: POST /generate-bulk (100 invoices)
    P->>S3: (workers render & upload)
    P-->>D: 202 {batchId, jobs}
    D-->>U: 302 → /jobs/{batchId}/events (SSE)

    Note over U,S3: 5 minutes later, zip is ready
    U->>P: GET /jobs/{batchId}/events
    P-->>U: SSE: {stage:"complete", url:presigned}
    U->>S3: GET bulks/.../batchId.zip<br/>Range: bytes=0-1048575
    S3-->>U: 206 Partial Content (1 MB)

    Note over U: Connection drops at 12 MB / 50 MB

    U->>S3: GET bulks/.../batchId.zip<br/>Range: bytes=12582912-
    S3-->>U: 206 Partial (resumes from 12 MB)
    Note over U: Eventually completes via 3-4 Range fetches
```

**Why pre-signed + Range works on flaky connections:**
- S3 natively supports HTTP Range on GET.
- Pre-signed URL is just an auth wrapper — Range works transparently.
- Client-side: any download manager or `<a download>` with resume support
  handles Range. Even plain curl: `curl -C - -o file.zip URL`.
- URL TTL: 24h. If the customer loses connection overnight, the same URL
  still works the next morning.

#### 5.4.4 Worker crash & SQS redelivery

```mermaid
sequenceDiagram
    autonumber
    participant SQ as SQS
    participant W1 as Worker 1 (dying)
    participant W2 as Worker 2
    participant DLQ as Dead-Letter Queue

    SQ-->>W1: Receive msg (visibility=300s)
    W1->>W1: Start render
    Note over W1: OOM / SIGKILL / power loss
    W1-X W1

    Note over SQ: visibility timer expires<br/>(no DeleteMessage received)
    SQ-->>W2: Re-deliver same msg
    W2->>W2: Render succeeds
    W2->>SQ: DeleteMessage
    SQ-->>SQ: Remove msg

    Note over SQ: If 3 receives all fail:
    SQ->>DLQ: Redrive (configurable)
    Note over DLQ: Operator inspects,<br/>decides retry-vs-investigate
```

**At-least-once semantics**:
- Workers MUST be idempotent. Same payload → same S3 key (because filename
  is `payloadHash.pdf`), so re-renders overwrite benignly.
- Audit log is append-only, so retries add new rows (intentional — leaves a
  trail).
- Cache SET is idempotent.

### 5.5 State Machines

#### 5.5.1 Job lifecycle

```mermaid
stateDiagram-v2
    [*] --> queued: POST /generate-* or enqueue()
    queued --> processing: worker receives
    processing --> done: render+upload+audit ok
    processing --> retrying: render failed, attempt<3
    retrying --> processing: SQS redelivers (after vis timeout)
    processing --> dead: attempt=3 fails
    retrying --> dead: attempt=3 fails
    dead --> [*]: operator reviews DLQ
    done --> [*]
```

**Status exposed via `GET /jobs/:id`:**
- `queued` — accepted, not yet picked up
- `processing` — actively rendering
- `retrying` — failed once or twice, awaiting redelivery
- `done` — success, `key`/`url` populated
- `failed` — terminal failure (after 3 attempts)
- `dead` — same as failed, explicitly pulled from DLQ state

#### 5.5.2 Browser pool lifecycle (per worker process)

```mermaid
stateDiagram-v2
    [*] --> cold
    cold --> launching: first acquire()
    launching --> warm: Chromium ready
    warm --> warm: serve render
    warm --> recycling: renderCount >= 50 OR heap > 80%
    recycling --> launching: close + relaunch
    warm --> crashed: disconnected event
    crashed --> launching: next acquire()
    recycling --> crashed: close failed
    warm --> shutdown: SIGTERM/SIGINT
    launching --> shutdown: SIGTERM/SIGINT
    shutdown --> [*]
```

**Key invariant**: at most one Chromium per Node process. Multi-Chromium
pools add memory pressure without improving throughput (CPU is the limit).

### 5.6 Error Handling Matrix

| Failure | Detection | User impact | Recovery |
|---|---|---|---|
| HMAC invalid | middleware 401 | Error shown in Django UI | None — caller bug |
| Payload > 5 MB | express.json limit | 413 error | None |
| HTML in payload | sanitize strips silently | None | None |
| Redis unreachable | redis.js catches, returns null | Cache miss path | Renders proceed, slower |
| Postgres unreachable | pg catches, logs | Audit row missing | Replayed from local buffer on reconnect |
| SQS enqueue fails | route catches | 503 + Retry-After | Django retries |
| SQS dequeue fails | sqs-consumer error event | Workers idle | sqs-consumer auto-retries |
| Template fetch fails | templates.js throws | Render fails, retried | Falls back to stale in-memory cache |
| Render times out | page.pdf timeout | Job → retrying | SQS redelivers |
| Render OOM | process death | Job → retrying | SQS redelivers; ASG replaces if instance died |
| S3 upload fails | s3.js retries 3x | Job → retrying | SQS redelivers |
| S3 download fails (user side) | client retry | Partial download | Range resumes |
| ALB 5xx | health check fails | ASG replaces worker | New worker joins |
| AZ failure | ASG rebalances | Elevated latency | Other AZ workers handle |
| Secrets rotation | app restart | 1-2 failed requests | New secret loaded |

### 5.7 Per-Worker Resource Budget

For one c6i.large (2 vCPU, 4 GB):

| Resource | Cap | Allocation |
|---|---|---|
| CPU | 2 vCPU | 6 concurrent renders × ~0.33 vCPU each |
| Heap (Node) | 1.5 GB | `--max-old-space-size=1536` |
| Heap (Chromium) | inherits | `--js-flags=--max-old-space-size=1536` (separate process) |
| Total RAM budget | 4 GB | 2.4 GB renders + 0.5 GB OS + 0.5 GB Redis client buffers + 0.6 GB headroom |
| File descriptors | ~10k ulimit | ~200 per page (Chromium) × 6 + headroom |
| Disk | 20 GB gp3 | Puppeteer profile + temp PDFs (deleted post-upload) |
| Network | burst | ~5 MB/s egress to S3 during bulk |

**File descriptor budget** is the most fragile: Chromium opens ~150-200 fds
per page (sockets, fonts, temp files). 6 concurrent pages = 1200 fds. Linux
default is 1024 — **must raise `ulimit -n 10000` in the systemd unit**.

### 5.8 Threading & Concurrency Model

- **Single Node process per worker instance**. Multi-process would split
  the warm Chromium pool (one per process), doubling memory.
- **Event loop** handles HTTP + SQS consumer in the same loop. Renders are
  `async`/`await` — they don't block the loop, only their own coroutine.
- **Concurrency cap**: enforced in `queue/consumer.js` via
  `p-queue` or a simple semaphore — set to 6. Prevents the consumer from
  pulling more messages than the worker can render concurrently.
- **Long-running risk**: `page.pdf()` is sync on the Chromium side but
  async on the Node side — does NOT block the event loop. But a stuck
  render (e.g., infinite `waitUntil`) can pin a page. Mitigation: 30 s
  watchdog timer on every render; if exceeded, force-close the page and
  throw.

### 5.9 Configuration & Secrets

| Config class | Source | Rotation |
|---|---|---|
| `HMAC_SECRET` | AWS Secrets Manager | Quarterly; support `X-Signature-Key-Id` for zero-downtime |
| `DATABASE_URL` | AWS Secrets Manager | RDS handles rotation |
| `REDIS_URL` | AWS Secrets Manager | Static (cluster-scoped) |
| `S3_BUCKET`, `SQS_QUEUE_URL` | SSM Parameter Store | Static |
| `AWS_REGION`, `PORT` | Env vars on task def | Static |

**No secrets in environment plaintext** — ECS task role / EC2 IAM role
reads Secrets Manager at boot. Secret rotation does NOT require redeploy.

### 5.10 Observability Taxonomy

| Signal | Examples | Sink | Retention |
|---|---|---|---|
| **Logs (structured JSON)** | request id, payload hash, render duration, error stack | CloudWatch Logs | 30 days |
| **Business metrics** | cache_hit_ratio, render_p50_ms, render_p99_ms, queue_depth, dead_letter_count | CloudWatch custom | 15 months |
| **Infra metrics** | CPU, mem, fd count, heap_used | CloudWatch (EC2 built-in) | 15 months |
| **Alarms** | render_p99 > 5s for 5 min; queue_depth > 100 for 10 min; dead_letter_count > 0 | CloudWatch Alarm → SNS → Slack | n/a |
| **Distributed traces** | NOT in v1 (cost). Future: OpenTelemetry → X-Ray. | n/a | n/a |

**Per-render log shape (JSON Lines)**:
```json
{
  "ts": "2024-...",
  "level": "info",
  "event": "render_complete",
  "request_id": "uuid",
  "payload_hash": "abc...",
  "duration_ms": 2380,
  "rows": 247,
  "pdf_bytes": 524288,
  "source": "cache_miss",
  "kind": "sync"
}
```

**Why no Datadog/NewRelic**: at $15-31/host × 2 hosts = $30-62/month —
20-40% of the total budget. CloudWatch at this scale: ~$15/month total.

---

## 6. Design Decisions

### D-COMPUTE: EC2 ASG with Reserved Instances, NOT Fargate

**Alternatives considered:**
- **AWS Fargate** (the "modern" default): zero infra management, per-second
  billing, native SQS scaling.
- **EC2 Spot + on-demand fallback**: cheapest possible.
- **Lambda + Puppeteer layer**: auto-scale-to-zero, but 15-min timeout is
  tight for 100-PDF bulks and cold-start eats the 5s SLA.
- **Co-locate on the existing r6i.large**: zero new infra cost. Rejected:
  2 vCPU shared with Django + 16 GB / 400 MB per render = ~30 concurrent
  before OOM — and we'd starve Django.

**Chosen**: EC2 ASG of c6i.large with 1-year Reserved Instances (no
upfront), min 2 / max 6, target-tracking on
`ApproximateNumberOfMessagesVisible` per worker.

**Why:**
- **Cost**: 2× c6i.large with RI ≈ **$92/month**. Equivalent Fargate
  (2× 4vCPU/4GB always-on) ≈ **$265/month** — already 1.8× the entire
  ₹12,500 budget before S3/SQS/CloudWatch. EC2 + RI is the only fit.
- **Puppeteer stability**: Chromium hates noisy neighbors. Full-machine
  isolation prevents the "mystery OOM" class of bugs.
- **Warm browser pool**: long-lived Chromium process stays warm across
  hundreds of renders. Fargate task recycling would force cold starts.
- **Reserved Instance math**: 1-yr no-upfront RI in ap-south-1 gives ~33%
  discount with zero commitment risk.

**Tradeoff accepted:** We own the AMI, patching, and ASG configuration.
~2-4 hours/month of operational overhead. Worth the ~$180/month savings.

---

### D-SYNC: Sync + prefetch cache for singles, queue-only-on-miss

**Alternatives considered:**
- **Synchronous for all singles**: simplest, but a single hung Puppeteer
  process holds a Django worker thread, and there's no backpressure.
- **Queue everything + poll/SSE**: uniform path, but +100-300ms latency on
  every single, even cache hits.
- **Hybrid: sync-with-timeout, fall to async if render > 4s**: optimal UX,
  but the timeout edge case is hard (the orphaned render still runs while
  the response already returned — needs careful state).

**Chosen:**
1. Request → hash payload → check Redis.
2. **Cache hit**: stream pre-signed S3 URL back. Median latency <100 ms.
3. **Cache miss**: enqueue to SQS, return `202 Accepted` with job ID.
   Client polls or subscribes to SSE.

**Why:**
- The 5-second SLA is mathematically impossible for a *cold* single render
  (2-3 s render + queue + network + S3 write > 5 s on p99). Caching is the
  only way to hit it consistently.
- 50%+ hit rate is realistic — re-downloads, regenerated invoices after
  edits, bulk overlaps with singles.

**Tradeoff accepted:** First-time renders of any unique payload miss cache
and miss the 5 s SLA. Documented as a known limitation. If hit rate <30%
in production, revisit (likely to hybrid).

---

### D-OOM: Progressive DOM injection for large documents

**Alternatives considered:**
- **CSS paging alone**: rejected — DOM is fully materialised before
  `page.pdf()`, so memory still spikes.
- **Switch to streaming PDF library (pdfkit/pdfmake) for large docs**:
  rejected — violates "Puppeteer only" interview constraint, and produces
  visually-different output (two designs in production).
- **Multi-page render + pdf-lib merge**: works but doubles render time for
  the largest documents and adds a merge step that can fail.

**Chosen**: Progressive DOM injection (see LLD §5.4.1).

```js
await page.setContent(templateHtml, { waitUntil: 'domcontentloaded' });
const BATCH = 50;
for (let i = 0; i < lineItems.length; i += BATCH) {
  await page.evaluate(appendRows, lineItems.slice(i, i + BATCH));
  await new Promise(r => setImmediate(r)); // yield for GC
}
const pdf = await page.pdf({ ... });
```

**Why:**
- V8 heap stays bounded — only `BATCH` rows are in-heap at any moment.
- Stays in Puppeteer — single rendering pipeline, single visual output.
- `setImmediate` yield lets V8's GC keep up.

**Tradeoff accepted:** Slower for very large documents: 500 rows / 50 = 10
round-trips via `page.evaluate`, adding ~500 ms-1 s to the largest renders.
Acceptable given the alternative is a crash.

---

### D-QUEUE: SQS (NOT BullMQ-on-Redis) for the queue

**Alternatives considered:**
- **BullMQ on existing Redis**: reuses infra, nice DX (priorities, rate
  limiting). Initially chosen, then reconsidered.
- **Postgres LISTEN/NOTIFY (pg-boss)**: one less moving part. Rejected for
  contention risk under high concurrency.
- **In-process worker pool only**: rejected — state lost on restart.

**Chosen**: AWS SQS Standard + DLQ + visibility timeout 300 s.

**Why:**
- **Concern about co-locating queue and cache on Redis**: Redis serves the
  Django cache and must be fast and predictable. Adding queue semantics
  (long-blocking BRPOPLPUSH, retries, dead-lettering) on the same instance
  couples the SLA of two different concerns. If BullMQ retries aggressively,
  it can starve the cache.
- **SQS gives CloudWatch metrics for free** — `ApproximateNumberOfMessagesVisible`
  drives ASG target tracking directly, no custom metric needed.
- **Durability**: SQS retains messages across worker redeploys/restarts.
- **Cost**: ~$0.024/month at this volume.

**Tradeoff accepted:** Lose BullMQ's DX (priority queues, per-job TTL, rate
limiting). For this workload, FIFO + per-message `attempt` attribute covers
our needs.

---

### D-SEC: Data-only payload validation (defense-in-depth vs SSRF)

**Alternatives considered:**
- **Run Puppeteer with `--no-sandbox` and trust the network SG**:
  rejected — defense in depth matters; single SG misconfiguration = total
  compromise.
- **Per-render Firecracker microVM**: strongest isolation, but enormous
  overhead at this scale.
- **`page.setRequestInterception(true)` + allow-list**: good but
  incomplete — doesn't stop DOM-based attacks (CSS exfil) and adds
  per-render overhead.

**Chosen**: Recursively walk the JSON payload at the middleware layer and
strip any string field of HTML tags (`/<[^>]*>/g`). Reject any request
where stripping changes the payload hash.

Plus defense-in-depth: workers run in an isolated SG with no outbound
internet, IMDSv2 enforced on EC2.

**Why:**
- The payload is *data* (invoice/PO fields). Any HTML in it is by
  definition an error or an attack. Strip at ingress — fail closed.
- DOM-based attacks become impossible if no DOM can be constructed from
  the payload. The HTML comes only from trusted S3-stored templates.

**Tradeoff accepted:** If a future use-case requires client-supplied
formatting (custom notes with bold/italic), we'd need a markdown subset.
Not needed today.

---

### D-TAMPER: SHA-256 in PDF metadata + Postgres registry

**Alternatives considered:**
- **SHA-256 hash + append-only hash ledger (central only)**: cheap but
  requires the verifier to trust the central registry. The PDF itself
  isn't self-proving.
- **PAdES digital signature with org cert**: strong legal evidence.
  Requires KMS, cert renewal, signing per render (~50-100 ms each).
  Overkill for SMB invoices.
- **Merkle tree / blockchain anchoring**: high integrity, adds infra.
  Overkill.

**Chosen**: SHA-256 hash of PDF bytes embedded as PDF metadata
(`x-pdf-sha256`) AND stored in `pdf_audit.pdf_hash`. Three-way verification
(see LLD §5.4.2).

**Why:**
- PDF is self-proving: an auditor with the PDF and the registry can
  verify. No PAdES infra required.
- Postgres row is append-only (enforced via trigger) — registry can't be
  silently edited.
- Embedding the hash IN the PDF means the PDF carries its own evidence;
  the registry is a cross-check, not the primary source.

**Tradeoff accepted:** A determined attacker with both filesystem access to
S3 AND Postgres write access could forge. Mitigation: separate IAM roles
for S3-write vs Postgres-write; append-only trigger on the audit table.

---

### D-CONCURRENCY: 6 concurrent renders per 4 vCPU (profile-driven)

**Alternatives considered:**
- **4 concurrent per 4 vCPU/4 GB**: safer SLA. ~50% more tasks needed but
  reliable. ~$120/month total.
- **1 concurrent per task (over-provisioned)**: simplest, safest, busts
  budget at ~$200/month for 30k PDFs.
- **Priority partition: 4 bulk + 2 single**: optimal SLA for singles, but
  more complex worker code.

**Chosen**: 6 concurrent, profile-driven in QA. If p99 render > 3 s, drop
to 4.

**Why:**
- CPU is the actual bottleneck, not concurrency — even at 4 concurrent,
  throughput is bounded at ~0.8 PDFs/sec/instance.
- 6 concurrent lets us absorb bursts better at the cost of per-render
  latency under load.

**Tradeoff accepted:** This is the most fragile decision in the design.
Acknowledged in §8 (Weaknesses).

---

## 7. AI Usage Log

| Tool | Purpose | Link |
|---|---|---|
| Sisyphus (OhMyOpenCode orchestrator) | 9-round in-depth clarification interview — 32 questions covering technical implementation, UX, tradeoffs, failure modes. Captured in `spec.md` "Interview Decisions Log". | *(local session)* |
| Sisyphus (Sisyphus-Junior sub-agent, category `deep`) | Generated the `skeleton/` Express implementation from a detailed spec based on the interview decisions. I reviewed all 19 files; verified middleware ordering, raw-body HMAC capture, OOM batching logic, and ran `node --check` across all JS. | *(local session)* |
| Sisyphus (Oracle consultation) | Not used — design fit within senior engineer domain knowledge. | n/a |

**Critical evaluation of AI output (places where I overrode or pushed back):**
- AI initially suggested **Fargate**; I overrode based on budget math
  (Fargate busts ₹12,500 before any other cost).
- AI suggested **BullMQ on Redis** for queue; I pushed back to clarify role
  separation between cache-Redis and queue-Redis, and we landed on **SQS**.
- AI suggested **6-8 concurrent renders per 4 vCPU**; I flagged as CPU-bound
  and risky for the 5 s SLA — answer is "profile-driven in QA, drop to 4 if
  p99 render > 3 s".
- AI suggested **Datadog/NewRelic** for observability; I flagged the budget
  impact (40-100% of total budget at $15-31/host) and we downgraded to
  **CloudWatch only**.

## 8. Weaknesses & Future Improvements

### 8.1 Weakest part: Puppeteer/Chromium memory leaks

Chromium is notorious for heap growth across many page lifecycle events.
Even with browser recycling every 50 renders, a long-running worker can
drift toward OOM over days.

**Current mitigations:**
- Recycle browser every 50 renders (`config.render.recycleAfter`).
- Per-process memory watchdog: if `heapUsed > 0.8 × heapLimit`, restart
  Chromium at the next idle moment.
- ALB health check fails the worker if Chromium fails to respond within
  10 s; ASG replaces the instance.

**If I had 2 more days:**
- Add a **canary render** (tiny known-good PDF) every 5 minutes; if it
  takes >2× baseline, force-recycle the browser before it crashes.
- Instrument per-render heap delta and graph in CloudWatch — surface drift
  before it becomes a failure.
- Replace single-Chromium-per-process with a small internal pool (3-5
  Chromiums per instance) and round-robin, so a single leaky browser
  doesn't kill the whole worker.

### 8.2 Other weaknesses

- **5 s SLA has no margin for hiccups**. S3 latency spike, Redis GC pause,
  or a cold scale-out all blow it. Acceptable as a *target*, risky as a
  *hard SLA*.
- **Same invoice, different PDFs over time**: when a customer edits an
  invoice and re-renders, the new PDF differs from the archived one. This
  is correct behavior, but the *invoice number* now maps to two PDFs. Audit
  log captures both — needs clear customer communication.
- **No multi-AZ for the PDF service itself** (cost-constrained). A single
  AZ outage takes down PDF generation. Mitigation: SQS retains requests,
  Django sees a 5xx and can retry. Not HA.
- **Concurrency decision is fragile** (D-CONCURRENCY). Most likely to need
  re-tuning post-launch.

### 8.3 10x load plan (300k PDFs/month)

Primary strategy: **horizontal scale** — same architecture, more capacity.

- EC2 ASG cap raised 6 → 30 instances.
- SQS Standard → consider FIFO with content-based dedup if duplicate
  suppression becomes important.
- S3 multipart uploads for very large bulk zips (>100 MB).
- CloudFront distribution in front of S3 for PDF delivery (offloads
  egress cost, closer to customers).
- Reserved Instance coverage at 70% baseline + Spot for burst capacity —
  saves ~40% on burst tier.
- Move Postgres audit to its own smaller instance if write volume becomes
  significant (~10 writes/sec at 10x = 600/min — still trivial for
  db.r6i.large, but monitoring warranted).
- Predictive scaling based on historical traffic patterns (weekdays 9am
  IST spike).

## 9. One Thing the Problem Statement Didn't Mention

**Graceful degradation on dependency outages.**

The problem statement assumes S3, Redis, SQS, and Postgres are always
available. In production, partial outages are common — S3 returns 5xx for
a window, Redis fails over, a single AZ goes down.

The problem: a naive implementation 500s every request the moment any
dependency hiccups. For a PDF service embedded in an ERP, this often
surfaces as "the whole ERP feels broken" because users click "Download
Invoice" and get errors.

**What the design does about it:**

| Dependency | Failure mode | Degraded behavior |
|---|---|---|
| Redis cache | Unavailable | Skip cache, all requests go to queue. Higher latency, no errors. |
| Postgres (audit) | Write fails | Buffer audit events to local disk + SQS, retry on recovery. Never block the render path. |
| S3 upload | Transient 5xx | Retry with exp backoff (3 attempts). On final failure, mark job `failed-temporary`; customer can retry. |
| S3 template fetch | Fails | Use stale template from in-worker cache if available; else fail with explicit "template service unavailable" error. |
| SQS enqueue | Fails | Return `503` to Django with `Retry-After` header. Django's existing retry logic handles it. |
| SQS dequeue | Fails | Workers go idle, log loudly. ASG doesn't scale-in (alarm on low throughput). |

**Principle**: the render path is the only thing that must work. Everything
else degrades around it. The worker depends on Chromium + cached template +
S3 write — three things, each with its own fallback. Everything else
(Redis cache, Postgres audit, SSE progress) is best-effort.

This matters because ERP downtime directly costs the business money (can't
ship invoices → can't collect). A service that gracefully degrades is
operationally worth 10× one that hard-fails on every hiccup.

## 10. Cost Estimation

Region: **ap-south-1 (Mumbai)**. All prices USD. Monthly. 30-day month.

### 10.1 Compute

| Item | Config | Pricing | Monthly |
|---|---|---|---|
| EC2 c6i.large × 2 (RI 1yr no-upfront) | 2 vCPU / 4 GB each | $0.0632/hr × 730 × 2 | **$92.27** |
| EC2 c6i.large burst (3-6) on-demand | used ~3 hr/day × 22d | 4 inst × 66 hr × $0.092 | **$24.29** |

*Note: on-demand would be $0.092/hr = $134.32/mo for 2 instances. RI saves 33%.*

**Compute subtotal: ~$116.56/month.**

### 10.2 Storage (S3)

| Tier | Volume | Rate | Monthly |
|---|---|---|---|
| Standard (0-7d) | ~3.5 GB rolling | $0.023/GB | $0.08 |
| Standard-IA (7-90d) | ~45 GB rolling | $0.0125/GB | $0.56 |
| Glacier Deep Archive (90d-7y) | ~200 GB avg year 1 | $0.00099/GB | $0.20 |
| PUT/POST requests | ~30k renders | $0.0051/1k | $0.15 |
| GET requests | ~30k downloads | $0.00043/1k | $0.02 |
| Lifecycle transitions | ~60k/mon | $0.01/1k | $0.60 |
| Pre-signed URL gen | n/a | free | $0 |

**Storage subtotal: ~$1.61/month** (grows slowly as Glacier accumulates).

### 10.3 Queue

| Item | Volume | Rate | Monthly |
|---|---|---|---|
| SQS Standard requests | ~60k/mo | $0.40/million | $0.024 |
| SQS DLQ | rare | same | <$0.01 |

**Queue subtotal: ~$0.03/month.**

### 10.4 Observability (CloudWatch only)

| Item | Volume | Rate | Monthly |
|---|---|---|---|
| Logs ingestion | ~5 GB/mo | $0.50/GB | $2.50 |
| Custom metrics | 10 metrics | $0.30/metric | $3.00 |
| Dashboards | 2 | $3/dashboard | $6.00 |
| Alarms | ~8 | $0.10/alarm | $0.80 |

**Observability subtotal: ~$12.30/month.**

### 10.5 Networking

| Item | Volume | Rate | Monthly |
|---|---|---|---|
| S3 → internet (PDF downloads) | ~15 GB/mo | $0.089/GB tiered | $0.45 |
| NAT Gateway | ~2 GB/mo egress | $0.045/GB + hourly | ~$1.50 |

**Networking subtotal: ~$1.95/month.**

### 10.6 Reused infrastructure (no incremental cost)

| Item | Reasoning |
|---|---|
| Redis (ElastiCache) | Existing. ~30k ops/day additional is trivial. |
| Postgres (RDS) | Existing. Audit log writes ~10/sec peak — negligible. |
| Django EC2 (r6i.large) | Existing. No change. |

### 10.7 Total monthly

| Category | Monthly |
|---|---|
| Compute | $116.56 |
| Storage | $1.61 |
| Queue | $0.03 |
| Observability | $12.30 |
| Networking | $1.95 |
| **Total** | **~$132.45/month** |

Converted: $132.45 × ₹83 ≈ **₹10,993/month** — within the ₹12,500 budget
with **₹1,507 (~12%) headroom** for surprises.

### 10.8 3-year TCO

| Year | Compute | Storage (grows) | Other | Total |
|---|---|---|---|---|
| Year 1 | $1,400 | $19 + $5 (Glacier accrual) | $170 | **~$1,594** |
| Year 2 | $1,400 | $19 + $24 | $170 | **~$1,613** |
| Year 3 | $1,400 | $19 + $48 | $170 | **~$1,637** |
| **3-year TCO** | | | | **~$4,844 USD ≈ ₹4.02 lakh** |

### 10.9 Budget risk & contingencies

- **Risk: cache hit rate <30%**. Peak-scale instances run more hours →
  burst compute cost could double. Mitigation: aggressive cache TTL tuning,
  template versioning to maximize hit rate.
- **If we bust budget**: switch burst tier (instances 3-6) from on-demand
  to Spot. Cuts burst cost ~70% with the operational cost of handling Spot
  interruptions (per-render checkpoint already exists in the SQS retry
  logic — interrupted render = retry on next instance).
- **Long-term cost trajectory**: Glacier archive accumulates. After 7
  years of retention, Glacier holds ~3.7 TB → ~$3.70/month. Negligible vs.
  total.

---

*End of Approach Document.*
