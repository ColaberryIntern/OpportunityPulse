# Pre-migration write freeze — approved approach, operational detail

> **Changed 2026-12-21: approve first, then the workflow opens the window.** Nobody stops `op-backend` by hand any more. Dispatch `release.yml` with `expected_migrations` (empty if the release has none) and approve whenever it suits you: OP keeps serving while the run waits. After the approval, `deploy/release-window.sh` drains (waits up to 20 min for no ingestion run in flight, read twice a minute apart, and gives up **without stopping anything** if that never happens), arms the release guard, runs `docker stop -t 60 op-backend`, and takes the `pg_dump -Fc` itself. Then `deploy/migrate-in-window.sh` restore-tests, migrates and proves, and the rollout follows in the **same** window. Any failure before `commit migrating` / `commit rollout` restarts the same container on the old image. After a commit point the guard owns recovery. Sections 1 and 2 below describe the steps the scripts now perform; where they say "operator", read "the workflow". `migrate.yml` remains for a migration without a rollout, and it leaves OP stopped for `release.yml`.

**Nothing here has been executed.** Approach accepted in principle: a stopped-backend maintenance window, no separate pause-control release.

## Why the freeze is a stopped container, not a flag

`INGESTION_SCHEDULER_ENABLED` exists only in this release. **Production at `6936c99` does not read it.** Setting it would leave `docker exec op-backend printenv` reporting `false` while the old scheduler stayed armed — a gate that *passes while the thing it gates is still running*. Requiring its log line instead would block activation permanently.

`op-backend` is the only container running application code (`frontend` serves static assets, `backup` runs `pg_dump`, metrics services read). Stopping it prevents every write path at once — cron schedulers, the manual scraper trigger, CSV/JSON ingest, document upload, rescoring, deep-vet, any admin API call — with no route inventory required, because none of them has a process to run in.

**The migration runner cannot restart any of it.** `backend/Dockerfile` declares `CMD ["scripts/docker-entrypoint.sh"]` and **no `ENTRYPOINT`**; that script ends in `exec node src/server.js`. `docker compose run --rm --no-deps -T backend npx sequelize-cli db:migrate` replaces `CMD`, so the server and every scheduler never start. `migrate.yml` asserts the image has no `ENTRYPOINT` rather than trusting it.

---

## 1. Drain before stopping — and abort rather than force-stop

**Draining is an operator step performed while the backend is still up.** Order matters: you cannot drain a stopped process.

1. Stop *new* work from starting, then watch until nothing is in flight:
   `select count(*) from ingestion_logs where status = 'running';` must read **0**, and stay 0 across two reads a minute apart.
2. Only then stop the container, and stop it **gracefully** with room to finish:
   `docker compose -f docker-compose.prod.yml stop -t 60 backend`.
3. **Never** `kill`, and never `stop -t 0`. If a run will not finish, leave it alone and reschedule the window.

**`migrate.yml` enforces the outcome.** By the time it runs the writer is already stopped, so any row still in `status='running'` can only mean a run was *interrupted*. That is an **abort**, not a warning:

```
ABORT: N ingestion run(s) still marked running while op-backend is stopped.
  A writer was force-stopped mid-run. Do NOT migrate.
  Restart op-backend on the previous image, let the run reach a terminal
  status, drain again, then stop it gracefully and re-dispatch.
```

Migrating over a half-written ingestion run would bake its partial state into the baseline that every later comparison trusts.

## 2. The freeze persists between the two approvals

Migration and release are **separately approved**, so the window spans a human gate.

- `migrate.yml` never starts the backend. It uses `compose run --rm --no-deps` only, and **asserts at the end** that `op-backend` is still absent from `docker ps`, failing if anything restarted it.
- `release.yml` **asserts at the start** that `op-backend` is not running, so it cannot be dispatched into a half-recovered state.
- Both workflows share one serialization group — `concurrency: { group: production-release, cancel-in-progress: false }` — so a migration and a release can never interleave, and two releases cannot race.
- `ci.yml` has no deploy path at all after PR #7, so no merge can restart or replace the container.

**What this does not cover:** a human running `docker compose up -d` on the server by hand. The concurrency group serializes *workflows*, not people. Announce the window and keep off the box.

### Outage duration is an estimate, not a guarantee

**The outage runs from the stop until the approved release completes readiness.** Because the release needs its own approval, that span includes human response time and is **not bounded by the technical work**.

- *Technical work*, with the image pre-built outside the window: roughly **2–4 minutes** — additive DDL on ~5.3k rows (seconds), plus container start and readiness polling.
- *Actual outage*: technical work **plus** however long the release approval takes.

Treat 2–4 minutes as the machine time only. If the release approval will not be immediate, do not open the window.

## 3. Recovery — precise

### The rollback anchor

Both workflows capture the **immutable image ID** the running container was created from, **before** any candidate build, and print it:

```
PREV_IMAGE="$(docker inspect -f '{{.Image}}' op-backend 2>/dev/null || echo none)"
```

Recovery uses **that ID**, never a tag: `backend:latest` moves when the candidate is built. `migrate.yml` also writes it to the run evidence.

### What is and is not restored

| Failure point | Action | Schema | Data |
|---|---|---|---|
| Drain or freeze check fails | Nothing has run. Restart `PREV_IMAGE` | untouched | untouched |
| Migration fails **before commit** | Restart `PREV_IMAGE` | untouched — the migration runs in a transaction | untouched |
| Migration **committed**, later problem | Restart `PREV_IMAGE` | **The additive schema REMAINS.** 23 nullable columns + 5 empty tables + trigger persist. Safe: the old code ignores them | untouched |
| Rollout fails readiness | Redeploy `PREV_IMAGE` | additive schema remains | untouched |
| Regression after the window | `release.yml` with the previous SHA | **Never drop the evidence tables as routine rollback** | preserved |

So "schema and data untouched" applies **only where the migration did not commit**. After a successful migration the additive schema is permanent until deliberately reversed, and reversing it is its own authorized action requiring the three evidence tables to be exported first.

### The server-side release guard (added 2026-12-13)

On 2026-12-12 the only safety restart was a watcher in the operator's session. The session ended, `op-backend` stayed stopped about 25 hours, and the nightly `docker system prune` deleted the stopped container. `deploy/release-guard.sh` moves that safety net onto the server.

Install once per release from the merged commit, then arm it **immediately before stopping the backend**:

```
install -m 0755 deploy/release-guard.sh /usr/local/sbin/op-release-guard
/usr/local/sbin/op-release-guard arm 150     # minutes, 30 to 240; records PREV_IMAGE now
docker stop -t 60 op-backend
```

| Situation when the timer fires | What the guard does |
|---|---|
| `release.yml` verified the rollout | Nothing: release.yml disarms only **after** post-rollout verification |
| A workflow is running (heartbeat under 5 min old) | Waits, re-checks every 5 min, at most 36 times (180 min), then restores anyway |
| Container exists on `PREV_IMAGE` (approval never came) | `docker start op-backend` |
| Container exists on another image (rollout failed readiness) | Removes it and recreates it on `PREV_IMAGE` |
| Container missing (pruned) | Recreates it on `PREV_IMAGE` |

Arm also pins the image as `opportunity-pulse-backend:guard-prev` so it is never dangling while needed. Before removing any container the guard checks `PREV_IMAGE` still exists; if it does not, it leaves the container as it is and logs `RESTORE FAILED`. A host reboot while armed loses the transient timer: `op-release-guard status` then shows `timer running: no`, so restore by hand.

Recreating re-points the compose tag at the recorded **ID** and runs `compose up --no-build`, so the container gets the full compose config and never a moved tag. The guard then checks the new container's image ID equals `PREV_IMAGE`, and logs `RESTORE FAILED` if not. Log: `/var/lib/op-release/guard.log`. State: `op-release-guard status`.

**Between the two approvals** the guard stays armed. If it fires in the gap between `migrate.yml` and `release.yml`, the backend is back up on `PREV_IMAGE`; stop it again (`docker stop -t 60 op-backend`) before dispatching `release.yml`, whose freeze check requires it.

The restart has the same ingestion consequences as any `PREV_IMAGE` restart (next section): it is choice **(a)**, ingestion resumes. Disarm (`op-release-guard disarm`) if you have deliberately chosen **(c)**.

### Nightly backup status

`op-backup` writes one line to `/backups/last_status` after every nightly run: `BACKUP_OK <time> <file> bytes=<n>` or `BACKUP_FAILED <time> pg_dump_exit=<n>`. Check it before a release: `docker exec op-backup cat /backups/last_status`. After any change to `deploy/backup/`, force-recreate the container (`docker compose -f docker-compose.prod.yml --env-file .env.prod -p opportunity-pulse up -d --no-deps --force-recreate backup`): its two files are single-file bind mounts, which keep the old content otherwise.

### Restarting the old image RE-ARMS ingestion

This is the part not to gloss over. The previous image has **no `INGESTION_SCHEDULER_ENABLED` gate**, so starting it re-arms its generic ingestion scheduler.

**Ingestion resumes on recovery unless you prevent it separately.** Consequences:

- The **old parser** can rewrite `close_date` on re-scrape. Existing-values-unchanged proofs taken during the window stop holding the moment the old code runs.
- No evidence rows are written (the old image has no evidence writer), so the gov tables stay empty — but the pilot can no longer be described as the first write to `close_date` since the migration.
- **The pilot-only freeze does not survive this restart.** Do not claim it does. If a rollback happens, the one-record pilot must be re-planned from a fresh baseline.

What you *can* control on the old image:

| Flag | Read by old code? | Effect |
|---|---|---|
| `BONFIRE_SCRAPER_ENABLED=false` | **yes** | Bonfire scraper stays off |
| `BONFIRE_SCRAPER_CRON_ENABLED=false` | **yes** | its cron stays unarmed |
| `BONFIRE_ENGINE_ENABLED=false` | **yes** | engine + strategist scheduler stay off |
| `INGESTION_SCHEDULER_ENABLED=false` | **no** | ignored — the generic ingestion scheduler still arms |

The only flag-level lever against the generic scheduler on the old image is an **invalid** `INGESTION_SCHEDULE`, which makes `startScheduler` log an error and return null. That is a configuration hack, not a designed switch; the designed switch ships in this release.

**Therefore, state the choice explicitly in the recovery decision:**

- **(a)** Restart `PREV_IMAGE` and **accept that ingestion resumes** (with the three readable flags set false to limit it to the generic scheduler), or
- **(b)** Restart `PREV_IMAGE` with an intentionally invalid `INGESTION_SCHEDULE` to keep the generic scheduler unarmed, or
- **(c)** Leave the backend **stopped** — an extended outage — until the problem is fixed and the intended release can go out.

(c) is the only option that preserves a true freeze, and it trades availability for it.

---

## Sequence

Since 2026-12-21. The operator only dispatches and approves.

| # | Step | Serving? |
|---|---|---|
| 1 | Dispatch **`release.yml`**: full SHA, `DEPLOY`, `expected_config`, `expected_migrations`. Preflight validates every input with no approval needed | yes |
| 2 | **Approve** the `production` gate, whenever convenient. No time limit, no outage while it waits | yes |
| 3 | python3 precondition; `release-window.sh open`: drain, arm guard, `stop -t 60`, refuse if a run was interrupted, `pg_dump -Fc` after the stop | **no** from the stop |
| 4 | `migrate-in-window.sh` (only with `expected_migrations`): dump SHA-256, restore test into a scratch DB, build, one-shot assertion, `commit migrating`, migrate, prove | **no** |
| 5 | Freeze checks, baselines, pending-migration gate, `commit rollout`, `up -d --build`, readiness, post-rollout verification, guard disarm | **no** |
| 6 | **Window closes** when readiness passes | yes |

Outage = steps 3 to 6, machine time only: about 5 min for the dump, the restore test, and the build plus readiness. Human response time is no longer part of it.
