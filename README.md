# PDF Generation Microservice — Architecture Submission

> **Tranzact ERP · PDF Generation Microservice design exercise.**
> A stateless Node.js/Express service that turns JSON payloads into
> tamper-evident PDFs via Puppeteer, deployed on EC2 Auto Scaling Group with
> SQS-driven async workers and tiered S3 storage.

---

## What's in this submission

```
tranzact/
├── README.md                     ← you are here
├── spec.md                       ← problem statement + 28-decision interview log
├── APPROACH.md                   ← full design document (HLD + LLD + cost math)
├── architecture-diagram.mmd      ← headline system diagram (Mermaid source)
│
├── diagrams/                     ← 8 standalone Mermaid diagrams
│   ├── 01-system-context.mmd         HLD: system boundary
│   ├── 02-deployment.mmd             HLD: VPC + AZs + security groups
│   ├── 03-seq-single-request.mmd     Data flow: cache hit + miss paths
│   ├── 04-seq-bulk-sse.mmd           Data flow: bulk + SSE progress
│   ├── 05-seq-oom-render.mmd         LLD: batched DOM injection algorithm
│   ├── 06-state-job.mmd              LLD: job lifecycle state machine
│   ├── 07-er-schema.mmd              LLD: Postgres audit ER
│   ├── 08-state-browser.mmd          LLD: browser pool state machine
│   └── render-diagrams.sh            batch-render all to PNG/SVG
│
└── skeleton/                     ← minimal Express skeleton (19 files)
    ├── README.md                     architecture summary for the skeleton
    ├── package.json                  deps + scripts
    ├── .env.example                  env var template
    └── src/                          see skeleton/README.md for module map
```

---

## Reading order (for evaluators)

Short on time? Read in this order — each step takes 2-3 minutes:

| # | Read | Why |
|---|---|---|
| 1 | [`APPROACH.md` §0 (TL;DR)](./APPROACH.md) | 30-second executive summary |
| 2 | [`spec.md` "Interview Decisions Log"](./spec.md) | The 28 deliberate trade-offs that shaped the design |
| 3 | [`APPROACH.md` §3 (Capacity Math)](./APPROACH.md#3-capacity-planning--math) | The numbers — peak load, queue depth, p99 latency budget |
| 4 | [`APPROACH.md` §4 (HLD)](./APPROACH.md#4-high-level-design-hld) | System context, deployment, security zones, end-to-end flows |
| 5 | [`APPROACH.md` §5 (LLD)](./APPROACH.md#5-low-level-design-lld) | API spec, data model, sequence diagrams, state machines, error matrix |
| 6 | [`APPROACH.md` §6 (Design Decisions)](./APPROACH.md#6-design-decisions) | 7 decisions with alternatives, choice, tradeoff |
| 7 | [`APPROACH.md` §10 (Cost)](./APPROACH.md#10-cost-estimation) | Line-by-line monthly + 3-year TCO |
| 8 | [`skeleton/`](./skeleton/) | The code that proves the design works |

Have more time? Read `APPROACH.md` top-to-bottom (~25 min).

---

## Viewing the diagrams

All diagrams are [Mermaid](https://mermaid.js.org/) `.mmd` source. Three ways to view:

### Option A — Render to PNG locally

```bash
./diagrams/render-diagrams.sh           # renders all → PNG (default)
./diagrams/render-diagrams.sh svg       # renders all → SVG (preferred for print)
```

Prereq: Node.js 20+ (for `npx`). First run downloads
`@mermaid-js/mermaid-cli` automatically.

Outputs land next to their sources (`diagrams/*.png`, `architecture-diagram.png`).

### Option B — Render one diagram

```bash
npx -p @mermaid-js/mermaid-cli mmdc \
  -i diagrams/05-seq-oom-render.mmd \
  -o oom-render.png \
  -w 1600 -H 1200
```

### Option C — View online (no install)

Paste the contents of any `.mmd` file into **https://mermaid.live** — renders
instantly in the browser.

### Option D — View inline (no install)

`APPROACH.md` and `skeleton/README.md` contain the same diagrams as inline
```` ```mermaid ```` blocks — they render natively on GitHub, GitLab, VS Code
(with the Mermaid extension), and most Markdown previewers.

---

## Running the skeleton

The `skeleton/` directory contains a minimal Express app illustrating the
architecture. It boots in **degraded mode** if Redis / Postgres / SQS / S3
aren't configured — useful for exploring the code paths without provisioning
AWS.

### Prereqs

- Node.js 20+
- (Optional) Redis, Postgres, an AWS account with S3 + SQS

### Steps

```bash
cd skeleton
cp .env.example .env       # fill in real values, OR leave blank for degraded mode
npm install                # also downloads Puppeteer's Chromium (~300 MB)
npm start                  # or: npm run dev (nodemon, auto-reload)
```

You should see:

```
[server] PDF service listening on :3000
[server] SQS_QUEUE_URL not set — async consumer disabled.   ← degraded mode
```

### Smoke test

The HMAC middleware rejects unsigned requests. For local dev, either:

1. **Sign requests properly** (recommended):

   ```bash
   BODY='{"header":{"invoice_no":"INV-001"},"lineItems":[]}'
   SIG=$(echo -n "$BODY" | openssl dgst -sha256 -hmac "$HMAC_SECRET" -hex | awk '{print $2}')

   curl -X POST http://localhost:3000/generate-sync \
     -H "Content-Type: application/json" \
     -H "X-Signature: $SIG" \
     -d "$BODY"
   ```

2. **Bypass HMAC for local dev**: comment out `app.use(verifyHmac)` in
   `skeleton/src/server.js` temporarily.

### Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/generate-sync` | Single PDF — returns PDF URL (cache hit) or job ID (miss) |
| `POST` | `/generate-bulk` | Batch — returns batch ID and per-doc job IDs |
| `GET`  | `/jobs/:id` | Poll job status |
| `GET`  | `/jobs/:id/events` | SSE progress stream (`?poll=1` for JSON snapshot) |
| `GET`  | `/health` | Liveness probe |
| `GET`  | `/ready` | Readiness probe (checks Redis + Postgres) |

See [`APPROACH.md` §5.2](./APPROACH.md#52-api-specification) for full request/response shapes.

---

## Key design decisions (at a glance)

| Decision | Choice | Driving constraint |
|---|---|---|
| Compute | EC2 ASG + 1-yr Reserved Instances (not Fargate) | Fargate busts ₹12,500 budget ($265 vs $92/mo) |
| Queue | AWS SQS (not BullMQ-on-Redis) | Decouple cache-Redis SLA from queue-Redis load |
| Single req | Sync + prefetch cache, queue on miss | 5s SLA impossible for cold render |
| OOM tactic | Progressive DOM injection, 50-row batches | Puppeteer-only constraint honored |
| Bulk atomicity | Best-effort + retry (max 3) + partial zip | One bad template shouldn't waste 100 renders |
| Tamper-evidence | SHA-256 in PDF metadata + Postgres registry | Self-proving PDF, cheap, sufficient for SMB |
| Resumability | Pre-signed S3 URL with HTTP Range | Solves flaky-connection bulk failures |
| Auth | HMAC with `crypto.timingSafeEqual` | No mTLS overhead |
| Sandbox | Data-only payload, HTML stripped at ingress | DOM can't be built from payload → no SSRF |
| Region | ap-south-1 (Mumbai) | India latency + GST data residency |

**Final monthly cost**: ~$132 (₹10,993) — within ₹12,500 budget with ~12% headroom.
**3-year TCO**: ~$4,844 (₹4.02 lakh).

Full reasoning + alternatives considered: [`APPROACH.md` §6](./APPROACH.md#6-design-decisions).

---

## Submission checklist

Maps the exercise requirements to artifacts in this repo:

| Requirement | Where |
|---|---|
| Architecture diagram | [`architecture-diagram.mmd`](./architecture-diagram.mmd) (render to PNG via `./diagrams/render-diagrams.sh`) + 8 supporting diagrams in [`diagrams/`](./diagrams/) |
| All services/components & communication | [`APPROACH.md` §4.1-4.2](./APPROACH.md#41-system-context) |
| Data flow for single + bulk | [`diagrams/03`](./diagrams/03-seq-single-request.mmd), [`diagrams/04`](./diagrams/04-seq-bulk-sse.mmd), [`APPROACH.md` §4.5](./APPROACH.md#45-end-to-end-data-flows) |
| Storage, queue, caching layers | [`APPROACH.md` §5.3](./APPROACH.md#53-data-model) |
| External integrations | [`APPROACH.md` §4.1](./APPROACH.md#41-system-context) |
| APPROACH.md (using template) | [`APPROACH.md`](./APPROACH.md) — all 8 template sections + HLD/LLD |
| AI chat conversations | [`APPROACH.md` §7](./APPROACH.md#7-ai-usage-log) (local session — links embedded inline) |
| Additional notes / code | [`skeleton/`](./skeleton/) — runnable Express skeleton |

---

## Tech stack at a glance

| Layer | Tech |
|---|---|
| Runtime | Node.js 20+ |
| Web framework | Express 4 |
| Renderer | Puppeteer (headless Chromium) |
| Queue | AWS SQS Standard + DLQ |
| Cache | Redis (ioredis) — payload-hash keyed, TTL 24h |
| Storage | S3 (Standard → IA → Glacier lifecycle) |
| Audit | PostgreSQL append-only table |
| Compute | EC2 c6i.large × 2 (min) — 6 (max), ASG + 1-yr RI |
| Auth | HMAC SHA-256 (`crypto.timingSafeEqual`) |
| Observability | CloudWatch logs + custom metrics + alarms |
| Region | ap-south-1 (Mumbai) |

---

## Contact / questions

For clarifications on any decision, the **Interview Decisions Log** in
[`spec.md`](./spec.md) captures the full Q&A — 9 rounds, 32 questions —
that produced this design. Each row in that table maps to a section in
`APPROACH.md`.
