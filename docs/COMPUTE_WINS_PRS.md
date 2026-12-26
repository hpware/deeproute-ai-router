# DeepRoute compute audit and PR drafts

**No live PRs were opened.** Both `git status` and `git remote -v` reported that this scratch workspace has no Git repository. There is no configured remote, base commit or forge target. Five of the fourteen drafts describe changes applied and tested locally. No Git metadata was created.

## What changed under load

These are medians of six paired runs per version. Every pair used a fresh process, and the order reversed each time. The router used less CPU and memory and served more requests per second in all six pairs. Tail latency was noisy. The p99 was worse in three of six pairs, so treat the change in its median as inconclusive.

| Metric | Original | Final | Change |
|---|---:|---:|---:|
| Throughput (req/s) | 2567.97 | 4241.36 | 65.2% |
| Latency p50 (ms) | 26.8 | 16.57 | -38.2% |
| Latency p95 (ms) | 55.3 | 36.47 | -34.1% |
| Latency p99 (ms) | 67.08 | 64.07 | -4.5% |
| Router CPU (ms) | 898.72 | 444.65 | -50.5% |
| Sampled peak RSS (MiB) | 274.16 | 213.67 | -22.1% |
| Sampled peak heap used (MiB) | 103.17 | 74.29 | -28.0% |
| Loop delay p95 (ms) | 22.57 | 9.99 | -55.7% |
| Maximum loop delay (ms) | 37.38 | 20.31 | -45.7% |

**Reproduction.** Run `pnpm bench` to compile the server and run once. For repeats use `node server/dist/server/src/test/bench.js` after compilation. For the original baseline, compile the same harness against the pre-edit server sources. The raw measurements are in [COMPUTE_WINS_RESULTS.csv](./COMPUTE_WINS_RESULTS.csv). The baseline was saved separately before changing production files.

- macOS arm64, 12 logical CPUs, 24 GiB, Node 26.15.1, pnpm 10.28.2. In-memory SQLite, 8 providers, 24 accounts, 5 registered direct profiles, 1 alternating route. Loopback only. No provider charges, real model inference, disk latency, physical NIC capacity or Linux tunnel performance measured.
- Each run used 80 concurrent client loops, 240 warm-ups and 2,400 measured POSTs. Half JSON and half SSE, each with a 4 KiB prompt. The mock writes 32 deltas followed by a usage frame and DONE. Latency includes full response consumption. A separate process hosts the client and mock. All 28,800 measured requests passed byte and status checks, with expected token totals and zero leaked concurrency.
- CPU is router user plus system time from `process.cpuUsage()` including final telemetry flush. RSS and heap use `process.memoryUsage()` every 5 ms plus boundary samples and can miss transient peaks. Loop delay uses `monitorEventLoopDelay` at 1 ms resolution. The host was shared, with one-minute load averages around 21–29 in the final series. These figures are local comparisons, not capacity guarantees.
- A separate ten-run comparison isolated the routing snapshot before other changes. Median CPU fell from 976 to 553 ms and throughput rose from 1,510 to 2,724 req/s. The intermediate combined patch used 461 ms and 74 MiB heap versus 66 MiB for the snapshot alone. That series included much heavier host contention. The final patch releases the size-check string reference before waiting for long responses. Compare within each series only.
- For pruning, seed the production in-memory schema with 55,000 even IDs. Alternate the old `id NOT IN (SELECT id FROM request_logs ORDER BY id DESC LIMIT ?)` and new indexed cutoff at retention 50,000 inside separate transactions, rolling each back. Discard one warm-up per query and take the median of eleven timed deletes. Both removed exactly 5,000 rows and left minimum ID 10,002. This cost is outside the short traffic benchmark.

## Verification and history

`pnpm typecheck`, `pnpm test` and `pnpm build` passed before and after (9 → 13 tests). A timing-dependent failure during development is recorded in draft 8. Coverage includes alternating and fallback routes, JSON and SSE, five loopback bind profiles, disabled pins, WireGuard profile sanitization and export, 30 RPM and 200k TPD boundaries, privacy aliases, UTC windows, rollback and cross-connection refresh. The compiled app returned 200 for the UI shell, entry JS/CSS, health, analytics and model list. Both Compose files passed config validation, including optional profiles. No container build, browser profiling, live VPN connection or physical NIC test was performed.

Reviewed all 180 recorded items in [Build a Multi Provider AI Router](t3-thread://v2/a3e79d31-8723-4533-93eb-b38f2f954513/8d95b42f-20bc-44b5-ae20-9c14b0b33442) and 92 in [Build DeepRoute shadcn/ui frontend](t3-thread://v2/a3e79d31-8723-4533-93eb-b38f2f954513/thread:delegated-task:command%3Amcp%3A427de318-51df-4a3c-9125-f38469ee3dbd%3Adelegate-task%3Adeeproute-ui-opus-5-6) at audit time, plus recent project examples in draft 13. Historical evidence supports repeated checks, timeouts, cancellations and a provider funding failure. It does not establish historical CPU saturation, RAM exhaustion, lost UI work, excessive polling by agents or unnecessary model use. Runtime resource claims come from the local measurements above.

## Ranked PRs

Ranks prioritize measured impact, then exposure and risk. Large, Medium and Small refer to the workload named in each draft. Estimated savings do not add together. Each block below is a standalone PR description. The title is also the suggested forge title. Split the test harness first if opening the implementation patches independently.

| Rank | Title | Win | Risk | Local |
|---:|---|---|---|---|
| 1 | Cache routing inputs and reuse SQLite lookups | Large | Low | Implemented |
| 2 | Prune request logs by indexed cutoff | Large | Low | Implemented |
| 3 | Bound buffering and stop abandoned upstream work | Large | High | Proposed |
| 4 | Batch telemetry rollups by key and reuse all-time aggregates | Medium | Medium | Proposed |
| 5 | Choose exits per outbound attempt and avoid repeated candidate work | Medium | High | Proposed |
| 6 | Reduce dashboard polling and defer chart downloads | Medium | Medium | Proposed |
| 7 | Avoid duplicate verification and recover agent work from checkpoints | Medium | Low | Proposed |
| 8 | Make concurrency verification deterministic and add an isolated benchmark | Medium | Low | Implemented |
| 9 | Cut proxy copying and UTC counter allocations | Small | Low | Implemented |
| 10 | Skip unchanged overview chart renders | Small | Low | Implemented |
| 11 | Share the Docker package store and trim image work | Small | Medium | Proposed |
| 12 | Limit probe bursts and make UI checks independent of external uptime | Small | Medium | Proposed |
| 13 | Check provider availability before dispatching reviews | Small | Low | Proposed for workflow documentation |
| 14 | Validate off-peak windows and account for in-flight quota | Small | High | Proposed |

### Draft 1

````markdown
COMPUTE WINS

# Cache routing inputs and reuse SQLite lookups

Rank 1 · Large win · Low risk · Implemented

**Evidence**

`server/src/engine/router.ts:33–53,152` used to list providers, joined accounts and exits per request. Under the fixture that is 7,200 bulk reads and 88,800 rows decoded per 2,400 calls. In ten runs with 8 providers, 24 accounts and 5 exits, caching alone cut median CPU from 976 to 553 ms.

**Change**

Reuse ID maps while SQLite total_changes and data_version match. Rebuild after writes including telemetry batches. Skip caching uncommitted rows. Prepare the three point lookups once in `server/src/db/database.ts:93–96`. Read current auth, limits, time, rotation and privacy on each request. No response cache.

**Verification**

Run `pnpm test` and `pnpm bench`. Exercise key rotation, privacy changes, disabled pins, cascades, rollback and a second connection. Monitor both CPU and retained heap for larger route sets.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 2

````markdown
COMPUTE WINS

# Prune request logs by indexed cutoff

Rank 2 · Large win · Low risk · Implemented

**Evidence**

`server/src/db/telemetry.ts:181–190` rebuilt a 50,000-ID exclusion set every twentieth nonempty flush. On 55,000 rows, median delete time fell from 32.00 to 1.35 ms (96% lower for that statement).

**Change**

Select the first expired ID by offset and delete through that ID. A missing cutoff matches nothing. Preserve the transaction, retention floor and rollups.

**Verification**

Use the gapped-ID regression test and check exactly-at-limit and below-limit counts. Time eleven deletes per query with rollback on 55,000 even IDs and verify exactly 50,000 retained. Monitor event-loop stalls at the retention boundary.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 3

````markdown
COMPUTE WINS

# Bound buffering and stop abandoned upstream work

Rank 3 · Large win · High risk · Proposed

**Evidence**

`server/src/engine/proxy.ts:376,455–496,569–580,681` clears first-byte timing on headers, ignores write backpressure and keeps incomplete lines and full JSON bodies. At 80 simultaneous 8 MiB replies, payload buffers alone can reach 640 MiB before decoding. This is a scenario, not an observed peak.

**Change**

Pause and resume on drain, cancel on downstream close even before headers, distinguish header and body timeouts, cap the usage tap and make large JSON handling configurable. Preserve transparent SSE bytes and never retry after client output. Also bound discovery and probe bodies in `server/src/engine/local.ts:17` and `server/src/engine/egress.ts:231`.

**Verification**

Test delayed first chunks, stalled readers, disconnects, large embeddings and long SSE lines. Compare RSS, upstream cancellations, billing, byte equality and single limiter release at 80 clients.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 4

````markdown
COMPUTE WINS

# Batch telemetry rollups by key and reuse all-time aggregates

Rank 4 · Medium win · Medium risk · Proposed

**Evidence**

`server/src/db/telemetry.ts:73–178,207–307` writes up to 1,001 statements per 250 successes and runs two unbounded history groupings per overview. At a three-second interval that is up to 40 history groupings per minute per visible tab.

**Change**

Keep every request log. Sum by hourly bucket, account and virtual API within each transaction. A batch sharing one of each needs 254 statements. Prepare flush SQL once. Cache only aggregate breakdowns until flush or relevant metadata writes, keeping live counters and current names fresh.

**Verification**

Replay mixed hours, errors, deleted providers, direct traffic, 1B tokens and rollback. Compare all rows and admin results, then time p95 flush and overview against a year of buckets.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 5

````markdown
COMPUTE WINS

# Choose exits per outbound attempt and avoid repeated candidate work

Rank 5 · Medium win · High risk · Proposed

**Evidence**

`server/src/engine/router.ts:91–107,202,242–250,316–323` advances the pool for every candidate before selection. Ten selections with five priority targets and five exits used one first exit in all ten. Five full pool filters ran per selection. Least-loaded sorting also takes two runtime snapshots per comparison.

**Change**

Filter the pool once and advance only for actual unpinned outbound attempts. Retain explicit pin and local rules. Decide the behavior of empty pools and deleted pins explicitly before rollout. Compute load once per candidate and keep the tie order stable.

**Verification**

Verify single- and five-account distributions, retries, skips, alternating and weighted splits, pinned routes, offline profiles and local fallback. Confirm actual source addresses on a five-NIC Linux host.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 6

````markdown
COMPUTE WINS

# Reduce dashboard polling and defer chart downloads

Rank 6 · Medium win · Medium risk · Proposed

**Evidence**

`web/src/components/router-data.tsx:28–41` schedules up to 84 repeat reads/minute per visible tab. `web/src/pages/logs.tsx:19,64` adds up to 20 reads of 200 rows (4,000 rows/min). `web/src/hooks/use-resource.ts:31` stringifies every result. The entry and overview bundles are 133.87 and 120.08 kB gzip respectively.

**Change**

Keep the health and overview signals, subscribe to accounts and routes only where needed, and refresh after mutations. Dropping those two three-second polls saves up to 40 reads/minute on Overview. Preserve hidden-tab suppression. Use cheap revisions for unchanged data and load Recharts on demand when charts become visible. Pages already use lazy imports.

**Verification**

Trace 10 minutes each on Overview, Logs and inactive tabs. Compare requests, bytes, browser CPU, React commits and chart readiness. Check navigation, manual refresh, live logs and kill-switch freshness.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 7

````markdown
COMPUTE WINS

# Avoid duplicate verification and recover agent work from checkpoints

Rank 7 · Medium win · Low risk · Proposed

**Evidence**

[Build a Multi Provider AI Router](t3-thread://v2/a3e79d31-8723-4533-93eb-b38f2f954513/8d95b42f-20bc-44b5-ae20-9c14b0b33442) items 46, 79 and 99 ran server test/build pairs. Items 115 and 161 ran full typecheck/test/build chains. Build itself invokes both compilers, so those two chains added four standalone compiler passes. Intervening edits make some reruns appropriate. Six of 11 recorded runs were cancelled. Items 57–63 report a restart concern, while item 103 and [Build DeepRoute shadcn/ui frontend](t3-thread://v2/a3e79d31-8723-4533-93eb-b38f2f954513/thread:delegated-task:command%3Amcp%3A427de318-51df-4a3c-9125-f38469ee3dbd%3Adelegate-task%3Adeeproute-ui-opus-5-6) show successful completion.

**Change**

Document a changed-package check during edits and one final test/build per unchanged tree, preserving explicitly requested gates. Record the stage, inputs and output path before a handoff. Resume from the last verified artifact and consume completion events instead of relaunching work. Keep the requested model for reasoning and use deterministic scripts for repeated checks.

**Verification**

Compare command counts and elapsed time across a web-only edit, shared-type edit and interrupted run. Confirm one final integration check and no duplicate delegate. There is no historical CPU meter or proof that a restart lost the UI build.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 8

````markdown
COMPUTE WINS

# Make concurrency verification deterministic and add an isolated benchmark

Rank 8 · Medium win · Low risk · Implemented

**Evidence**

`server/src/test/router.test.ts:486–589` previously relied on 60 ms timers. A busy-host repeat reached only 49 simultaneous requests and failed its threshold of 50. The earlier parent run at [Build a Multi Provider AI Router](t3-thread://v2/a3e79d31-8723-4533-93eb-b38f2f954513/8d95b42f-20bc-44b5-ae20-9c14b0b33442) items 43–46 also shows a failed test followed by a rerun after shared quota state.

**Change**

Gate replies until all 60 arrive, with a five-second escape. Assert exactly 60, a 30/30 split and zero leaks. Add the compiled benchmark, include all test files and keep new database tests isolated. The benchmark tracks the router process separately from the mock and client.

**Verification**

Run `pnpm test` repeatedly under contention and `pnpm bench`. Require byte-exact responses, expected token sums and zero active requests. Follow up by moving remaining shared quota fixtures to individual contexts before running them independently.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 9

````markdown
COMPUTE WINS

# Cut proxy copying and UTC counter allocations

Rank 9 · Small win · Low risk · Implemented

**Evidence**

`server/src/engine/proxy.ts:118,332–337,445–507,580` used an outbound Buffer and split every SSE chunk into a line array. `server/src/engine/limiter.ts:53` built an ISO day string on each check and recording operation, typically 12 per successful request.

**Change**

Reuse the normalized JSON string on the first attempt when all forwarded fields are unchanged. Serialize separately for rewrites and clamps. Release the original string reference before awaiting the response. End the request with the string, cap retry snippets at 8 KiB, bypass single-chunk concatenation, scan lines with a streaming UTF-8 decoder and estimate the prompt once. Use epoch-day arithmetic.

**Verification**

Test multibyte size boundaries, split characters, exact stream usage, clamps, failover and midnight. Compare combined results with cache-only. Avoid attributing the full gain to this change. Profile long streams with large prompts to verify retained memory.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 10

````markdown
COMPUTE WINS

# Skip unchanged overview chart renders

Rank 10 · Small win · Low risk · Implemented

**Evidence**

`web/src/pages/overview.tsx:15–35` consumed an entire shared context. Uptime alone changes up to 12 times/minute, previously rebuilding chart inputs and rendering four charts even when idle.

**Change**

Memoize the overview content using stable analytics and error props plus a minute tick to advance idle time ranges. Preserve range changes and independent data refreshes. With stable props this reduces uptime-driven work to at most one content update per minute.

**Verification**

Typecheck and production-build the UI. Use the React profiler to confirm commit counts, then check range changes, errors and hour/day rollovers. The render reduction is inferred from dependencies, not a browser timing measurement.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 11

````markdown
COMPUTE WINS

# Share the Docker package store and trim image work

Rank 11 · Small win · Medium risk · Proposed

**Evidence**

`Dockerfile:8–23,40–55` prepares pnpm in two stages, runs two installs and recursively changes ownership of the entire app. `.dockerignore` lets TypeScript build metadata into the context. Both Compose files already rotate logs. The VPN and Ollama services are opt-in.

**Change**

Use a shared BuildKit pnpm store mount and an explicit store path for both installs, exclude build metadata, and restrict ownership changes to writable paths. Keep production-only dependencies, shared TypeScript exports and VPN tools. Retain opt-in sidecars. Do not impose unmeasured CPU or RAM caps.

**Verification**

Compare cold and warm build times, downloaded bytes and layer sizes on Node 24. Smoke-test the non-root container with a mounted DB, validate both Compose variants, and separately test Linux VPN and host networking. Target one download per common package on warm builds.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 12

````markdown
COMPUTE WINS

# Limit probe bursts and make UI checks independent of external uptime

Rank 12 · Small win · Medium risk · Proposed

**Evidence**

[Build DeepRoute shadcn/ui frontend](t3-thread://v2/a3e79d31-8723-4533-93eb-b38f2f954513/thread:delegated-task:command%3Amcp%3A427de318-51df-4a3c-9125-f38469ee3dbd%3Adelegate-task%3Adeeproute-ui-opus-5-6) item 83 reported three pending probes at a ten-second timeout. `server/src/routes/admin.ts:311–314` uses Promise.all over all enabled exits and `server/src/engine/egress.ts:224` sets a ten-second socket timeout. The UI activity also includes 23 PNG reads. These are review artifacts with no measured token cost.

**Change**

Use a deterministic probe fixture for UI checks. Bound live probe concurrency, coalesce identical in-flight calls and retain per-profile errors. For example, four workers bound a 40-exit burst to four simultaneous probes. Save full screenshots for changed states and summarize repetitive checks.

**Verification**

Simulate success, timeout and mixed results across 40 profiles. Check queue time, peak sockets, total duration and status accuracy. Compare visual coverage and tool payload size before changing screenshot defaults.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 13

````markdown
COMPUTE WINS

# Check provider availability before dispatching reviews

Rank 13 · Small win · Low risk · Proposed for workflow documentation

**Evidence**

[Judge 1: open-design/deepseek-v4.1-flash-eco](t3-thread://v2/a3e79d31-8723-4533-93eb-b38f2f954513/thread:delegated-task:command%3Amcp%3Aa40261ff-0b22-42e8-8918-78036987b885%3Adelegate-task%3Apanel%253Ajudge%253A0) item 1 failed for insufficient balance. [Set Agent History Retention to Six Months](t3-thread://v2/a3e79d31-8723-4533-93eb-b38f2f954513/1f59a222-39a2-420a-b544-6d09518c8eed) and [Connect to VPN 39312](t3-thread://v2/a3e79d31-8723-4533-93eb-b38f2f954513/ec95e149-5f2c-46d1-af1f-5bd8fcd31e1b) items 2–3 each recorded two missing MCP executables. These separate project tasks provide availability evidence only. No DeepRoute upstream outage is established.

**Change**

Document a lightweight prerequisite check before expensive delegations. Use known provider status, validate required tools once, and stop repeat attempts on a definitive billing error. Keep model choice explicit and request authorization for a switch. Do not change billing or global tool settings.

**Verification**

Simulate unavailable and healthy providers. Require one failure report per blocked provider, no repeat model calls on a definitive error, and uninterrupted independent local checks.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

### Draft 14

````markdown
COMPUTE WINS

# Validate off-peak windows and account for in-flight quota

Rank 14 · Small win · High risk · Proposed

**Evidence**

`server/src/routes/admin.ts:47–60` accepts syntactically shaped invalid times. `server/src/engine/limiter.ts:22–32,221–254,346–365` treated 25:61 as active in a local reproduction. Daily tokens post at completion. The existing integration fixture accepts 210k against a 200k threshold before locking later calls, an overshoot of 10k.

**Change**

Reject invalid times on write and define migration behavior for stored schedules. Preserve the documented overnight interval. For strict budgets, design optional reservation and reconciliation for concurrent requests, including failure and restart behavior. Keep the current limiter contract until the change is reviewed.

**Verification**

Test invalid and equal hours, exact boundaries, midnight, off-peak multipliers, 30/31 RPM, simultaneous streams crossing a daily cap and release after abort. Quantify rejected capacity as well as avoided overage.

Prepared by Codex (GPT 6.3 Astra) for DeepRoute.
````

