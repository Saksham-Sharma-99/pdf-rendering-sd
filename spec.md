We need to build a PDF generation microservice for an ERP application that handles
both individual and bulk document generation.

Problem Statement
PDF Generation Microservice for an ERP Application

Core Requirements
The service receives HTTP requests with JSON payloads containing data for
purchase orders and invoices from the primary service.

Two types of requests must be supported:
Single document generation: One PDF at a time
Bulk generation: Multiple documents (up to 100 PDFs) in one request

The service should generate PDFs using Puppeteer based on HTML templates.
Users should be able to download generated PDFs (single file or zip file for bulk).

The service should handle concurrent requests efficiently.
Expected load: ~1000 single requests/min during peak times, and 5–10 bulk requests/min.

Performance & Resource Profile
Each PDF generation takes 2–3 seconds and consumes ~400MB memory temporarily.

Individual PDFs are typically 100KB–1MB in size.

Bulk requests should provide progress updates to users.
Generated PDFs may need to be archived for compliance purposes.

Read these carefully — they affect your design.
A high-level design diagram of your solution. This can be hand-drawn (photo), created
with draw.io/excalidraw, or any tool you prefer. It should clearly show:

Users expect:
Single downloads to start within 5 seconds
Bulk downloads to provide status updates and complete within reasonable time

Scenario Constraints
1. Existing Infrastructure: The primary ERP service is a monolithic Django
application running on a single EC2 instance (r6i.large, 2 vCPUs, 16GB RAM). Your
PDF service must integrate with this existing setup without requiring the monolith to
be re-architected. The Django app currently uses PostgreSQL (RDS db.r6i.large)
and Redis for caching.

2. Variable Document Complexity: Some purchase orders contain dynamic tables
with variable row counts (5 to 500+ line items). PDFs with 500+ line items
frequently cause Puppeteer to crash mid-render with OOM errors. Your design
must handle this gracefully.

3. Unreliable Client Connectivity: Your customers are small and medium businesses.
Some of them operate on unreliable internet connections — bulk downloads of
50+ PDFs frequently fail midway through the download. Your design must account
for this.

4. Data Consistency: A customer recently reported that their GST invoice PDF
showed stale data because the ERP data was updated between the time they
triggered bulk generation and the time the 87th PDF was rendered (roughly 3
minutes later). How does your design handle data consistency for bulk operations?

5. Tamper Evidence: The compliance team requires that generated PDFs must be
tamper-evident — they need to be able to prove a PDF was not modified after
generation. How do you handle this without overcomplicating the architecture?

6. Budget Constraint: The total monthly infrastructure cost for this service must stay
under ₹12,500 (~$150 USD) for a customer generating approximately 30,000
PDFs/month.


What You Need to Submit
1. Architecture Diagram
All services/components and how they communicate
Data flow for both single and bulk requests
Storage, queue, and caching layers
External integrations (if any)
This is the most important part of your submission. Use the provided template
(below) and fill it out thoroughly. We weight this document heavily in our evaluation.
Make the chat conversations that you had with AI public and share the links with us.
Use the following structure for your APPROACH.md. Be honest and thorough — we
learn more from your reasoning than from a polished final answer.

2. APPROACH.md

3. Your AI Chat Conversations


APPROACH.md Template
# Approach Document
## 1. Initial Understanding
> Before using any AI tools or doing research, what was your initial
read of this
> problem? What did you think the hard parts were?
[Your response here]
## 2. Assumptions & Clarifying Questions
> List any assumptions you made. In a real scenario, what questions
would you ask the
> product team or engineering lead before starting?
[Your response here]
## 3. Capacity Planning & Math
> Show your calculations. How did you arrive at your resource
requirements?
> Consider: memory, CPU, storage, network bandwidth, queue depth.
[Your response here]
## 4. Design Decisions (minimum 3)
> For each major decision, document:
> - What alternatives you considered
> - Why you chose the approach you did
> - What tradeoff you're accepting

### Decision 1: [Title]
**Alternatives considered:**
**Chosen approach:**
**Why:**
**Tradeoff accepted:**
### Decision 2: [Title]
...
We are evaluating your submission across four dimensions. Here is exactly what we
look for:
### Decision 3: [Title]
...
## 5. AI Usage Log
> Public links of conversations you had with AI.
## 6. Weaknesses & Future Improvements
> What is the weakest part of your design? If you had 2 more days, what
would you
> improve? What would you change if this needed to support 10x the load?
[Your response here]
## 7. One Thing the Problem Statement Didn't Mention
> What's something important for a production deployment that wasn't
called out in the
> requirements? Why does it matter?
[Your response here]
## 8. Cost Estimation
Provide a line-by-line monthly cost breakdown for your proposed
infrastructure.
Show your math. We care more about the reasoning than the exact numbers.


Evaluation Criteria
Dimension                   What We're Looking For
Technical Depth             Capacity math, awareness of failure
                            modes, understanding of infrastructure
                            costs, data consistency reasoning
Problem Decomposition       How you broke down the problem,
                            sequencing of your approach,
                            identification of constraints not explicitly
                            stated
Practical Engineering Sense Right-sizing the solution for the scale,
                            budget-awareness, considering the end-
                            user experience (unreliable internet,
                            etc.)
AI Collaboration            Effective prompting, critical evaluation
                            of AI output, knowing when to override
                            AI suggestions, using AI for exploration
                            vs. just generation




What We Don't Care About
Pixel-perfect diagrams
Using the "right" buzzwords
A perfect solution (there isn't one — we want to see your tradeoffs)


What Will Stand Out
Honest documentation of dead ends and mistakes
Calculations that show you actually did the math
Catching where AI gave you a generic or wrong answer and correcting it
Identifying real-world production concerns beyond what was asked


Submission Instructions

Include:
APPROACH.md (using the template above)
architecture-diagram.png (or .pdf , .svg )
Any additional notes or code snippets (optional)

---

# Interview Decisions Log

> Captured during an in-depth clarification interview before drafting APPROACH.md.
> Each row is a deliberate, trade-off-aware decision rather than a default.

## Request Handling
| # | Decision | Choice | Rationale |
|---|---|---|---|
| 1 | Single request path | **Sync + prefetch cache, queue only on miss** | Cache hits return in <100ms (well under 5s SLA). Misses degrade to async with job ID — honest UX over fake sync. |
| 2 | Trust boundary | **Django pushes full JSON payload** | Fully decoupled. PDF service stays stateless w.r.t. business data. Bulk snapshot is implicit — payload IS the snapshot (solves Constraint #4). Audit log captures ingress payload + egress result. |
| 3 | Bulk atomicity | **Best-effort + auto-retry (max 3) + partial zip** | One bad template shouldn't waste 100 renders. Failed docs listed individually with retry button. |
| 4 | Idempotency / cache key | **Hash of full JSON payload, TTL 24h** | Double-clicks and network retries served from S3. Stale-data risk is bounded by TTL. |

## Failure Modes & Compliance
| # | Decision | Choice | Rationale |
|---|---|---|---|
| 5 | OOM on 500+ line items | **Progressive DOM injection via `page.evaluate` in batches of 50 rows** | Keeps V8 heap bounded. Page is created empty, rows appended in batches with `setImmediate` yields between batches so GC can run. Puppeteer-only — no streaming PDF library fallback. |
| 6 | Audit log shape | **Postgres append-only table, indexed by `request_id`** | Joins to Django's schema if needed. Durable, queryable. |
| 7 | Tamper-evidence | **SHA-256 hash embedded in PDF metadata + central Postgres registry** | Self-contained (PDF carries its own proof). Verifier compares PDF metadata hash against registry. Cheap, sufficient for SMB compliance. Not PAdES — too heavy for the budget. |
| 8 | Resumable download | **Pre-signed S3 URL with HTTP Range support** | Native S3. Client/resume-lib handles Range. URL expires in 6h. |

## Deployment & Infrastructure
| # | Decision | Choice | Rationale |
|---|---|---|---|
| 9 | Compute | **EC2 Auto Scaling Group, 2× c6i.large, 1-yr Reserved Instance** | Fargate busts the ₹12,500 budget (~$265/month for 2 always-on tasks vs ~$85 for 2 c6i.large RI). EC2 also gives full-machine isolation (Puppeteer prefers no noisy neighbors). |
| 10 | Queue | **AWS SQS** (drop BullMQ) | Managed, durable, scales infinitely. CloudWatch `ApproximateNumberOfMessagesVisible` drives ASG target tracking. Existing Redis stays as cache only — keeps its SLA role clean. |
| 11 | Storage lifecycle | **S3 Standard (7d hot) → S3 IA (90d) → Glacier (7y compliance)** | Tiered lifecycle rule. GST retention = 7 years. |
| 12 | Progress updates | **SSE primary + polling fallback** | SSE for realtime UX. Client auto-detects SSE failure (proxy/firewall) and falls back to `GET /jobs/:id` polling every 2s. |
| 13 | Service-to-service auth | **HMAC SHA-256 signed requests** | Django signs body + timestamp with shared secret. PDF service verifies with constant-time compare. No mTLS overhead. |
| 14 | Template management | **Templates in S3, fetched at render, cached in worker memory** | Hot-update without redeploy. Cache key includes template version (S3 ETag). |
| 15 | Region | **ap-south-1 (Mumbai)** | India customers, cheapest egress, GST data residency. |

## Sizing, Observability, UX
| # | Decision | Choice | Rationale |
|---|---|---|---|
| 16 | Concurrency per worker | **6 concurrent per 4 vCPU / 4 GB** (profile-driven, will tune in QA) | Acknowledged risk: CPU pressure may push p99 render >3s. If QA shows SLA breach, drop to 4 concurrent. Honest tradeoff. |
| 17 | ASG policy | **Target tracking: 10 messages/worker** | CloudWatch metric. Min 2 always-on (SLA floor). Scale-out on burst, scale-in cooldown 5 min. |
| 18 | Always-on floor | **Min 2 instances 24/7** | First-request boot + browser warm-up = ~60s. Can't scale-to-zero. |
| 19 | Observability | **CloudWatch only** (logs + custom metrics) | Datadog/NewRelic at $15-31/host would consume 40-100% of the budget. CloudWatch at this scale: ~$15/month. |
| 20 | Customer failure UX | **Per-doc status grid + interactive retry button per failed doc** | Customer sees green/red per row, clicks retry on individual failures, downloads partial zip of successes. |

## Compliance & Future
| # | Decision | Choice | Rationale |
|---|---|---|---|
| 21 | Security / SSRF prevention | **Data-only payload validation — HTML tags stripped at ingress** | No `<script>` can run if no HTML is allowed. Defense at parse time, not at render time. |
| 22 | GST compliance | **Out of scope for PDF service — Django's concern** | IRN/QR generation happens before payload is sent. PDF service renders whatever Django provides. |
| 23 | Browser lifecycle | **1 warm Chromium per worker process, pre-loaded blank template page, recycled every 50 renders** | Cold launch = 200-500ms saved per render. Recycle counter prevents Chromium memory leaks from accumulating. |
| 24 | 10x scale plan | **Horizontal scale** (more EC2, SQS partitioning, S3 multipart) | Linear cost scaling. Same architecture works. |
| 25 | Weakest part (honest) | **Puppeteer/Chromium memory leaks in long-running workers** | Acknowledged in APPROACH.md §6. Mitigation = recycle browser every 50 renders + per-process memory watchdog. |
| 26 | "One thing not mentioned" | **Graceful degradation on dependency outage** | If S3/Redis/SQS has a partial outage, PDF service should degrade (e.g. serve stale cache, queue locally, return 503 with retry-after) rather than hard 5xx. Covered in APPROACH.md §7. |
| 27 | Audit log retention | **7 years (GST standard)** | 90d hot in Postgres for debugging, archive to S3 Glacier as JSONL after. |
| 28 | API surface | **REST + SSE on PDF service itself** | POST /generate-sync, POST /generate-bulk, GET /jobs/:id, GET /jobs/:id/events. PDF service is user-facing for downloads; Django proxies for auth. |
