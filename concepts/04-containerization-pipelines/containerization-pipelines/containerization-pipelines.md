# 04. Containerization & Pipelines: Multi-Stage Builds, BuildKit Caching & Ephemeral Compose

> **Milestone:** Phase 4 — Containerization & Pipelines  
> **Status:** Mastered  
> **Draw.io Diagram:** [containerization-pipelines.dio](file:///home/yossab/1-Project/CI-CD-learning/concepts/04-containerization-pipelines/containerization-pipelines/containerization-pipelines.dio)  
> **Hands-On Lab:** [Dockerfile](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/Dockerfile) | [.dockerignore](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/.dockerignore) | [compose.ci.yml](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/compose.ci.yml) | [cd.yml](file:///home/yossab/1-Project/CI-CD-learning/.github/workflows/cd.yml) | [ci.yml](file:///home/yossab/1-Project/CI-CD-learning/.github/workflows/ci.yml)

---

## 🏛️ 1. Historical Context: The Whiteout Illusion & Ephemeral Runner Amnesia

Early containerized pipelines treated a `Dockerfile` like a sequential VM provisioning script: install compilers and `devDependencies`, copy all source and test files, build, and then run `npm prune --omit=dev` or `rm -rf tests/` at the end. That pattern caused three production failures:

1. **The Union Filesystem Whiteout Illusion:** OCI container images are stacks of **immutable filesystem diff layers**. Running `npm prune` or `rm -rf` in a later `RUN` instruction never removes bytes from earlier layers—it only writes **whiteout markers** in a new top layer that hide those files at runtime. Bloated build tools, `devDependencies`, and source/test artifacts still get pushed to GHCR and pulled onto production nodes.
2. **Expanded Attack Surface:** Shipping `typescript`, raw `src/`, `tests/`, or native C++ build toolchains (`python3`, `make`, `g++` needed by packages such as `bcrypt`) inside a production container gives an attacker ready-made tooling and source visibility if an exploit occurs.
3. **Ephemeral Runner Amnesia:** Cloud CI runners (`ubuntu-latest`) boot from fresh VMs on every workflow execution and discard their local disk on exit. Without a remote BuildKit cache backend, `docker build` misses its layer cache and re-runs `npm ci` from scratch on every single tag release.

**The Solution:** Combine **Multi-Stage `Dockerfile` DAGs**, **BuildKit remote caching (`mode=max`)**, and **ephemeral Docker Compose CI stacks** for lean, fast, reproducible containers from laptop to production.

---

## ⚙️ 2. Technical Anatomy

```mermaid
flowchart LR
    BASE["Stage 0: base<br/>node:20-alpine + WORKDIR /app"] --> DEPS["Stage 1A: prod-deps<br/>npm ci --omit=dev"]
    BASE --> BUILD["Stage 1B: builder<br/>npm ci + npm run build:prod"]
    DEPS -->|"COPY --from=prod-deps<br/>/app/node_modules"| PROD["Stage 2: production<br/>USER node | CMD node dist/src/index.js"]
    BUILD -->|"COPY --from=builder<br/>/app/dist"| PROD
    PROD -->|"BuildKit cache-to: type=gha,mode=max"| GHA[("GitHub Actions Cache<br/>All DAG stages cached")]
    PROD -->|"Push immutable @sha256"| GHCR[("GHCR (ghcr.io)")]
```

### A. Multi-Stage DAGs & Cross-Stage Isolation (`Dockerfile`)
- **Parallel Stage Execution:** BuildKit resolves `FROM ... AS <name>` dependencies as a Directed Acyclic Graph (DAG). In [Dockerfile](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/Dockerfile), `prod-deps` and `builder` branch from `base` and execute **in parallel**.
- **Clean Runtime Extraction (`COPY --from=`):** The `production` stage starts from a clean `base` image and cherry-picks *only* `package.json`, `prod-deps`'s runtime-only `node_modules` (`pg`), and `builder`'s compiled `dist/src/` output (via [tsconfig.build.json](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/tsconfig.build.json)). `devDependencies` (`typescript`, `@types/*`), `src/`, `tests/`, and `npm` caches never enter `production`'s layer history.
- **Layer Cache Ordering & `.dockerignore`:** Copying `package.json` + `package-lock.json` before `src/` ensures code edits do not invalidate `npm ci`. Tightening [.dockerignore](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/.dockerignore) (`tests`, `compose*.yml`, `.git`, `.env*`) shrunk the Lab 01 build context from **29.22 kB** to **1.38 kB**, and reduced the final image from **234 MB** (`234,479,119` bytes) to **193 MB** (`192,861,119` bytes).

### B. BuildKit & Remote Layer Caching (`mode=max` vs. `mode=min`)
- **`docker/setup-buildx-action@v3`:** Provisions a BuildKit builder capable of remote `cache-from` / `cache-to` transport in [cd.yml](file:///home/yossab/1-Project/CI-CD-learning/.github/workflows/cd.yml).
- **Why `mode=max` Is Mandatory for Multi-Stage Builds:**
  - `mode=min` (default) exports cache layers *only* for the final `production` stage—meaning `builder` (`npm ci` + `tsc`) would still rebuild cold on every new runner VM.
  - `cache-to: type=gha,mode=max` exports intermediate layers from **every stage** (`prod-deps`, `builder`, `production`) to GitHub's co-located Actions cache.
- **`type=gha` vs. `type=registry`:**
  - `type=gha`: Fast co-located network inside GitHub Actions; keeps GHCR clean of cache tags; subject to GitHub's 10 GB per-repo cap and 7-day LRU eviction.
  - `type=registry`: Persists cache layers in GHCR indefinitely without the 10 GB cap and stays portable to developer laptops or external CI systems, at the cost of registry HTTP round-trips and cache tags/blobs in the registry.

### C. Ephemeral Docker Compose in CI
- **Local-to-CI Parity:** [compose.ci.yml](file:///home/yossab/1-Project/CI-CD-learning/labs/01-node-service/compose.ci.yml) runs `postgres:16-alpine`, the built `production` container (`app`), and an ephemeral `smoke-test` probe (`node:20-alpine`) inside an isolated bridge network.
- **Readiness & Deterministic Teardown:** `depends_on` with `condition: service_healthy` waits for `pg_isready` and `GET /health` before firing `POST /quote`. Running `docker compose -f compose.ci.yml up --build --abort-on-container-exit --exit-code-from smoke-test` followed by `down -v --remove-orphans` in [ci.yml](file:///home/yossab/1-Project/CI-CD-learning/.github/workflows/ci.yml) guarantees zero leftover containers or volumes.

---

## 🔥 3. Real-World Production Case Study: Autoscaling Cold-Start Latency & Toolchain Exposure

A microservices team shipping a Node.js API using a single-stage `Dockerfile` (with `src/`, `tests/`, `gcc`, `python3`, and `devDependencies` retained behind `npm prune` whiteouts) hit **1.2 GB** per image. During a Black Friday traffic spike:
1. Kubernetes autoscaled 40 new pods across fresh worker nodes—each node spent **90+ seconds** pulling bloated image layers before the container even started, prolonging `502` timeouts.
2. A security audit flagged native compilers (`g++`, `make`) and internal test fixtures inside the production container as unnecessary post-exploitation tools.

Switching to a 3-stage `Dockerfile` + `type=registry,mode=max` BuildKit cache cut the production image below **200 MB**, trimmed pod cold-pull time by >70%, and eliminated compiler toolchains from runtime nodes.

---

## 🧠 4. Socratic Review Quiz

1. Why did `npm prune --omit=dev` in Phase 03's single-stage `Dockerfile` fail to reclaim image bytes, whereas isolating `prod-deps` with `COPY --from=prod-deps` in Phase 04 reduced the image from 234 MB to 193 MB?
2. Suppose `cd.yml` uses `cache-to: type=gha` *without* `mode=max` on a multi-stage `Dockerfile`. Which stages miss the cache on the next `ubuntu-latest` runner?
3. Why does `ci.yml` pass `--exit-code-from smoke-test` and run `docker compose down -v --remove-orphans` with `if: always()`?
