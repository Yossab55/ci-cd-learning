# 05. Zero-Downtime Deployment Strategies: Blue/Green, Canary, Probes & Feature Flags

> **Milestone:** Phase 5 — Zero-Downtime Deployment Strategies  
> **Status:** Mastered  
> **Draw.io Diagram:** [zero-downtime-deployments.dio](file:///home/yossab/1-Project/CI-CD-learning/concepts/05-zero-downtime-deployments/zero-downtime-deployments/zero-downtime-deployments.dio)  
> **Hands-On Lab:** [index.ts](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/src/index.ts) | [feature-flags.ts](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/src/feature-flags.ts) | [compose.zero-downtime.yml](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/compose.zero-downtime.yml) | [nginx.conf](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/nginx/nginx.conf) | [shift-traffic.sh](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/scripts/shift-traffic.sh) | [verify-zero-downtime.mjs](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/scripts/verify-zero-downtime.mjs)

---

## 🏛️ 1. Historical Context: The Cutover Dark Window & The 100% Blast Radius

In Phases 03 and 04, we built an immutable, lean container image (`@sha256:...`) and verified it in Staging. Yet even an immutable image still causes outages if the **production cutover mechanics** are naive:

1. **The `Recreate` Dark Window (`docker stop && docker run`):** Stopping `v1.0.0` before booting `v1.1.0` leaves port `3000` unbound for seconds or minutes. Direct clients receive TCP `RST` (`ECONNREFUSED`), reverse proxies emit `502 Bad Gateway` / `504 Gateway Timeout`, and in-flight requests exceeding Docker's 10-second `SIGTERM` window (often kept open by idle HTTP Keep-Alive sockets) are severed mid-transaction by `SIGKILL`.
2. **The Shared-Database Rollback Trap:** Stateless Blue (`v1.0.0`) and Green (`v1.1.0`) fleets share the **same production PostgreSQL database**. A destructive migration (column rename/drop or non-nullable column without default) breaks `v1.0.0` the instant you try to roll back.
3. **The Silent `200 OK` Logic Bug (100% Blast Radius):** Health probes only verify connectivity—not business correctness. Flipping `100%` of traffic at `500 req/s` to a buggy discount calculation corrupts `45,000` quotes in `90` seconds before an engineer intervenes.

**The Solution:** Separate **process liveness** from **traffic readiness**, orchestrate traffic shifts using the **`B -> A -> C`** state machine behind a gracefully reloaded reverse proxy (`SIGHUP`), shrink blast radius with **Canary Releases**, and decouple **deployment** from **release** via **Feature Flags**.

---

## ⚙️ 2. Technical Anatomy

```mermaid
flowchart LR
    CLIENT["Live Clients<br/>POST /quote"] -->|"HTTP/1.1"| NGINX["Nginx Reverse Proxy<br/>nginx -s reload (SIGHUP)<br/>proxy_next_upstream"]
    NGINX -->|"weight=9 / 100% Blue"| BLUE["app-blue (v1.0.0)<br/>/health/live | /health/ready"]
    NGINX -.->|"weight=1 Canary / 100% Green"| GREEN["app-green (v1.1.0)<br/>Feature Flag: OFF / Preview Header"]
    BLUE --> DB[("Shared Production PostgreSQL<br/>Expand-and-Contract Schema")]
    GREEN --> DB
```

### A. Liveness vs. Readiness Probes (`index.ts`)
- **`GET /health/live` (Liveness — "Restart me?"):** Checks *only* whether the Node event loop is responsive (`200 OK` in memory). **Never** queries PostgreSQL or external services—preventing a brief DB hiccup from triggering a fleet-wide **Cascading Restart Storm**.
- **`GET /health/ready` (Readiness — "Route traffic to me?"):** Checks both dependency health (`SELECT 1`) **and** drain state (`!isShuttingDown`). On `SIGTERM`, `startServer()` immediately marks `isShuttingDown = true` (returning `503 status: "draining"`), waits `DRAIN_DELAY_MS`, calls `server.close()`, and invokes `server.closeIdleConnections?.()` so keep-alive sockets never stall past Docker's `SIGKILL` grace period.

### B. The `B -> A -> C` Cutover State Machine (`shift-traffic.sh`)
1. **(B) Readiness Gate First:** Poll `app-green`'s `GET /health/ready` until `200 OK` confirms PostgreSQL and schema initialization are ready.
2. **(A) Graceful Proxy Cutover (`SIGHUP`):** Rewrite [nginx.conf](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/nginx/nginx.conf), validate syntax (`nginx -t`), and run `nginx -s reload`. Nginx spawns new worker processes with the updated weights while old workers finish active connections before exiting (`0` dropped requests).
3. **Soak / Bake Pause:** Keep `app-blue` warm (`down` in upstream) so an emergency rollback only repeats `(B) -> (A)` in sub-second time.
4. **(C) Safe Drain (`SIGTERM`):** Once Green is proven under production load, `docker compose stop app-blue` triggers `SIGTERM` $\to$ `/health/ready` `503` $\to$ clean drain.

### C. Deployment Strategies Comparison

| Strategy | Blast Radius | Extra Compute | Rollback Speed | Key Mechanism |
| :--- | :---: | :---: | :---: | :--- |
| **Recreate** | `100%` + Downtime | `0%` | Slow (cold boot) | `stop` old $\to$ `start` new |
| **Rolling Update** | Gradual (`1/N` $\to$ `100%`) | Low (`+1` pod) | Medium | Batch replacement gated by `/health/ready` |
| **Blue/Green** | `100%` (0s downtime) | High (`2x` fleet) | **Instant** | Parallel stacks + router flip (`B -> A -> C`) |
| **Canary Release** | **Tiny (`1%–10%`)** | Low–Medium | **Instant** | Weighted split (`weight=9` / `weight=1`) + Golden Signal gates |
| **Feature Flags** | **`0%` at deploy** | `0%` infra | **Sub-second (no deploy)** | Runtime conditional + QA header (`X-Feature-Preview`) + kill switch |

### D. Feature Flags & Expand-and-Contract DB Safety
- **Decoupling Deploy from Release ([feature-flags.ts](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/src/feature-flags.ts)):** `FEATURE_LOYALTY_BONUS` defaults to `false` so new binaries ship dark (`0%` customer impact). QA/PM engineers can test `total: 990` vs `1045` in production using `X-Feature-Preview: loyalty_tier_bonus` before toggling globally.
- **Database Compatibility:** Never drop or rename live columns in the same release as application code. Use **Expand** (add nullable column / backfill / dual-write) $\to$ deploy code $\to$ **Contract** (remove old column only after old version is retired).

---

## 🔥 3. Real-World Production Case Study: The Knight Capital $440M Flag & Cutover Failure

In 2012, Knight Capital deployed new trading software across 8 servers without automated atomic cutover or feature-flag hygiene:
1. One of the 8 servers missed the deployment (partial rollout drift).
2. A **repurposed legacy feature flag** activated dormant 8-year-old order-routing code on that mismatched fleet, flooding the NYSE with erroneous trades—losing **$440 million in 45 minutes**.

**Engineering Takeaway:** Always deploy immutable `@sha256` images atomically, verify every instance via readiness gates (`B -> A -> C`), keep Canary blast radius small, and aggressively delete retired feature flags.

---

## 🧠 4. Socratic Review Quiz

1. Why must `GET /health/live` **never** execute `SELECT 1` against PostgreSQL, whereas `GET /health/ready` **must**?
2. What breaks if a Blue/Green deploy script executes `B -> C -> A` instead of `B -> A -> C`?
3. Why does [nginx.conf](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/nginx/nginx.conf) document why `proxy_next_upstream ... non_idempotent` is safe for `POST /quote`, whereas a payment endpoint `POST /charge` requires extra protection?
