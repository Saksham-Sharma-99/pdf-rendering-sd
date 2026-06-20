# PDF Generation Microservice (Skeleton)

Minimal but real Node.js/Express skeleton for an SQS-driven, Redis-cached,
S3-backed PDF generation service. Recruitment submission — see
[`../APPROACH.md`](../APPROACH.md) for the full design rationale and
[`../spec.md`](../spec.md) for the problem statement.

## What this is

A microservice that turns JSON payloads (invoices, statements, reports) into
tamper-evident PDFs. A Django caller signs the body with HMAC-SHA256 and hits
`POST /generate-sync` for one doc or `POST /generate-bulk` for a batch. Bulk
jobs flow through SQS, render via Puppeteer, and stream progress over SSE.

## How to run

```bash
cd skeleton
cp .env.example .env      # fill real secrets OR leave blank for degraded mode
npm install               # puppeteer downloads its own Chromium here
npm start                 # or: npm run dev  (nodemon)
```

The service boots even if Redis / Postgres / SQS / S3 are unconfigured — it
logs a warning and routes through stubs so the render path itself stays
exercisable. Health checks at `/health` and `/ready`.

### Smoke test

```bash
# Sign and send (Django equivalent shown inline).
BODY='{"header":{"customer":"Acme"},"lineItems":[{"description":"x","qty":1,"price":10,"total":10}]}'
SIG=$(node -e "const c=require('crypto');console.log(c.createHmac('sha256',process.env.HMAC_SECRET).update(process.argv[1]).digest('hex'))" "$BODY")
curl -X POST http://localhost:3000/generate-sync \
  -H 'Content-Type: application/json' \
  -H "X-Signature: $SIG" \
  -d "$BODY"
```

## Architecture (one screen)

```
Django ──HMAC──▶ Express ──▶ sanitize (strip HTML)
                                  │
                                  ▼
                         hash(payload) ──hit──▶ Redis ──▶ S3 presign
                                  │ miss
                                  ▼
                         Puppeteer (rows in batches of 50)
                                  │ PDF bytes
                                  ▼
                         sha256(bytes) ──embed in PDF metadata──▶ S3
                                  │
                                  ▼
                         Postgres append-only audit
```

### Key files

| File | Role |
|------|------|
| `src/render/puppeteer.js` | **OOM-safe render** — line items injected in batches of 50 |
| `src/render/browser.js` | Singleton Chromium, recycled every 50 renders + on heap pressure |
| `src/middleware/hmac.js` | Constant-time HMAC verification (`crypto.timingSafeEqual`) |
| `src/middleware/sanitize.js` | Recursive HTML stripping at ingress |
| `src/queue/consumer.js` | SQS consumer, max 3 attempts, DLQ via redrive policy |
| `src/progress/sse.js` | SSE + polling fallback for job progress |
| `src/audit/postgres.js` | Append-only audit (schema in source comments) |

## Environment variables

See [`.env.example`](./.env.example). All infra vars are optional — empty
values cause the relevant subsystem to be stubbed.

| Var | Purpose |
|-----|---------|
| `PORT` | HTTP listen port (default 3000) |
| `REDIS_URL` | Cache backend; empty disables cache |
| `DATABASE_URL` | Postgres audit log; empty disables audit |
| `SQS_QUEUE_URL` | Async bulk queue; empty disables consumer |
| `S3_BUCKET` | Bucket for templates + rendered PDFs |
| `S3_TEMPLATES_PREFIX` | Prefix under which template HTML lives |
| `HMAC_SECRET` | Shared with Django signer |
| `AWS_REGION` | Region for S3/SQS clients (default `ap-south-1`) |

## What's mocked vs real

| Component | Status |
|-----------|--------|
| Express + middleware | **Real** — boots, runs end-to-end |
| Puppeteer render path | **Real** — actually produces a PDF buffer |
| HMAC verification | **Real** — uses built-in `crypto.timingSafeEqual` |
| HTML sanitization | **Real** — recursive regex strip |
| SSE streaming | **Real** — clients can subscribe and replay history |
| Redis cache | **Real** if `REDIS_URL` set; **no-op** otherwise |
| Postgres audit | **Real** if `DATABASE_URL` set; **no-op** otherwise. Schema in source comments, NOT auto-migrated |
| S3 upload / presign | **Real** if `S3_BUCKET` set; stubbed to `mock://` otherwise |
| SQS consumer | **Real** if `SQS_QUEUE_URL` set; **not started** otherwise. `enqueue()` is a stub — wire to `SendMessageCommand` for prod |
| Template HTML | No real templates shipped — degraded mode uses a placeholder so the render path is exercisable |

## Out of scope (intentional)

- Tests (skeleton only — illustrative, not production)
- Docker / K8s manifests
- DB migrations (schema lives in source comments)
- Real template HTML files
- `hmac-auth` npm package — we use Node's built-in `crypto.timingSafeEqual` directly (more idiomatic, zero deps)

## Link back

- [`../APPROACH.md`](../APPROACH.md) — full design rationale, capacity math, tradeoffs
