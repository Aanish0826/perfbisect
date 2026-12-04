# PerfBisect Architecture

This document outlines PerfBisect's system components, webhook-to-worker execution sequence, and PostgreSQL job queue state machine.

## 1. Component Overview

```mermaid
flowchart LR
  GH["GitHub Pull Request Event"] -->|HTTPS POST /webhook\nHMAC-SHA256| WH["Fastify Webhook Server\n(apps/server/src/github/webhook.ts)"]
  WH -->|Upsert repo & PR\nEnqueue compare job| PG[("PostgreSQL\njobs / comparisons / bisect_runs")]
  WH -.->|202 Accepted| GH

  W["Job Worker\n(FOR UPDATE SKIP LOCKED)"] -->|Claim & heartbeat| PG
  W -->|Short-lived RS256 -> Installation Token| GHAPI["GitHub REST API"]
  W -->|Shallow/bare clone + merge-base| GIT["GitService\n(.git-free clean worktrees)"]
  W -->|Interleaved A/B rounds\n+ Auto-bisect probes| DOCKER["Docker Sandbox\n(--network=none, --read-only, --cap-drop=ALL)"]
  DOCKER -->|Raw timings| STATS["@perfbisect/stats\n(Mann-Whitney U, Holm, Bootstrap CI)"]
  STATS -->|Samples, verdicts & bisect culprit| PG
  W -->|Check Run + Upsert PR Comment| GHAPI

  API["Read-Only API (/api/*)\nFail-closed ADMIN_TOKEN & Visibility"] -->|Parameterized Kysely| PG
  API -->|JSONL + metadata.json| EVAL["eval-results/published/"]
  WEB["React 18 + Vite SPA\n(apps/web)"] -->|GET /api/*| API
```

## 2. Pull Request Sequence Flow

Network and git operations run asynchronously inside the worker rather than blocking or failing the incoming HTTP webhook request.

```mermaid
sequenceDiagram
  autonumber
  participant GitHub as GitHub App / PR
  participant Webhook as Webhook Handler
  participant DB as PostgreSQL Queue
  participant Worker as Job Worker
  participant Docker as Docker Sandbox

  GitHub->>Webhook: POST /webhook (X-Hub-Signature-256, X-GitHub-Delivery)
  Webhook->>Webhook: Verify raw-body HMAC (timingSafeEqual)
  Webhook->>DB: Check hasDelivery(deliveryId)
  alt Fork PR without perfbisect:run
    Webhook->>GitHub: Post neutral Check Run + fork approval comment
    Webhook->>DB: Record delivery
    Webhook-->>GitHub: 200 gated
  else Enqueue benchmark job
    Webhook->>DB: Upsert repo/PR + cancel stale pending PR jobs + enqueue compare job
    Webhook->>DB: Record delivery (only after enqueue succeeds)
    Webhook-->>GitHub: 202 Accepted
  end

  Worker->>DB: Claim queued/failed job (FOR UPDATE SKIP LOCKED)
  Worker->>GitHub: Fetch short-lived installation token + create in_progress Check Run
  Worker->>GitHub: Clone/fetch mirror & compute git merge-base
  alt Transient DNS / 5xx / 429 error and attempts < maxAttempts
    Worker->>DB: Schedule retry (status = failed, exponential backoff + jitter)
  else Retries exhausted or permanent error
    Worker->>DB: Move job to dead-letter (status = dead)
    Worker->>GitHub: Post neutral Check Run (how to retrigger, never false pass)
  else Benchmarks succeed
    Worker->>Docker: Run interleaved baseline vs head rounds
    Worker->>DB: Persist runs, samples, comparison verdicts
    Worker->>GitHub: Complete Check Run + upsert PR comment
    opt Multi-commit regression detected
      Worker->>DB: Enqueue bisect job (with probe memoization)
    end
    Worker->>DB: Mark job completed
  end
```

## 3. Job Queue State Machine

```mermaid
stateDiagram-v2
  [*] --> queued: Enqueue (unique idempotency_key)
  queued --> running: Worker claims + acquires lease
  queued --> cancelled: Newer PR head cancels pending PR jobs

  running --> completed: Pipeline & GitHub reporting succeed
  running --> queued: Graceful drain timeout / release
  running --> failed: Transient error (attempts < max_attempts)\nOR expired lease recovered\n(exponential backoff + jitter)
  running --> dead: Permanent error OR attempts >= max_attempts

  failed --> running: available_at <= now() & worker re-claims
  failed --> cancelled: Newer PR head cancels pending PR jobs

  completed --> [*]
  dead --> [*]
  cancelled --> [*]
```
