# Deploying on Dokploy

This guide takes you from a fresh Dokploy install to a running Quran
Video Generator with **webapp + background auto-production in one
container**.

> Why one container? The webapp (Next.js) and the scheduler worker
> (Python) share the same image so a single Dokploy service runs
> everything: the `/auto-run` settings you change in the UI are picked up
> by the worker within seconds, and every execution's logs stream back
> into the webapp live.

---

## 0. Prerequisites

- A Dokploy instance (any VPS with Docker + Dokploy installed).
- **MongoDB Atlas** cluster (M0 free tier is enough) — get the
  connection string `mongodb+srv://…`.
- **Cloudinary** account — cloud name, API key, API secret.
- This repository available on GitHub.

## 1. Allow your server's IP in MongoDB Atlas

Network Access → Add IP Address → add your Dokploy server's public IP
(or `0.0.0.0/0` to allow anywhere — fine for testing, tighten later).

## 2. Create the project + service

1. In Dokploy, create a **Project** (e.g. `quran-video-generator`).
2. Inside it, create a service → **Docker** type → **Git** provider.
3. Connect the `za-zo/quran-video-generator` repository, branch `main`.
4. Either source type works:
   - **Dockerfile**: Dokploy autodetects the repo-root `Dockerfile` — keep it.
   - **Docker Compose**: Dokploy uses `docker-compose.yml`. The published
     port follows the `PORT` variable from the service's *Environment* tab
     (default `3000`).
5. **Port**: the webapp listens on `3000` by default. If the host's 3000
   is already taken — **Dokploy's own UI listens on 3000** — set
   `PORT=3034` (or any free port) in the *Environment* tab before the
   first deploy. With the Compose source, `PORT` moves the published host
   port too; with the Dockerfile source, just set the service's *Port*
   field to `3000` and access the app through a Dokploy domain.

## 3. Environment variables

In the service's *Environment* tab, add:

| Variable                   | Required | Value                                            |
| -------------------------- | -------- | ------------------------------------------------ |
| `MONGODB_URI`              | yes      | `mongodb+srv://user:password@cluster0.xxx.mongodb.net` |
| `MONGODB_DB_NAME`          | no       | `quran_video_generator` (default)                |
| `CLOUDINARY_CLOUD_NAME`    | yes      | your Cloudinary cloud name                       |
| `CLOUDINARY_API_KEY`       | yes      | your Cloudinary API key                          |
| `CLOUDINARY_API_SECRET`    | yes      | your Cloudinary API secret                       |

Optional:

| Variable                    | Default | Purpose                                              |
| --------------------------- | ------- | ---------------------------------------------------- |
| `PORT`                      | `3000`  | webapp port inside the container **and** (Compose
                                       source) the host-published port. Set e.g.
                                       `3034` if the host's 3000 is taken        |
| `QVG_WORKER_ENABLED`        | `1`     | `0` runs the webapp only (disables auto-production) |
| `QVG_WORKER_MAX_RUN_SECONDS`| `14400` | hard cap per pipeline run (4 hours)                  |

## 4. Build & deploy

1. Press **Deploy**. The build:
   - compiles the Next.js webapp (`output: "standalone"`),
   - installs Python deps (pymongo, cloudinary, librosa, …),
   - installs ffmpeg.
   First build takes a few minutes; subsequent builds are cached.
2. When it's running, the container healthcheck (`/api/health`) turns
   green.

## 5. First-run checklist

1. Open the webapp → **Dashboard**. Register your media: **Audios** →
   add an audio URL, **Categories** → add a category, **Videos** → add
   background videos (one category can hold several).
2. (Optional, one time) run a smoke test to validate the whole chain
   end-to-end: **Auto Run → Run now** with *Smoke test* ON
   (1 audio · 1 clip · 15s).
3. Open **Executions** and click the new run: its logs stream live in
   the popup, statuses update without refreshing.
4. When satisfied, go to **Auto Run**, toggle **AUTO PRODUCTION ON**,
   set the interval (default 1 hour) and how many runs may run at once
   (default 1), then **Save configuration**.

That's it. From now on videos are produced in the background, entirely
managed from the webapp.

---

## How the background production works

```
webapp /auto-run  ──PUT──►  MongoDB scheduler_config (enabled, interval,
                            max_concurrent_runs, params)
                                    │  (polled every 5s)
                            scheduler worker (worker/scheduler.py)
                                    │
              ┌─────────────────────┴──────────────────────┐
              ▼ when the countdown reaches zero (or a manual
                "Run now" is queued by the webapp)
        python main.py generate --execution-id … (subprocess)
              │ stdout+stderr captured
              ▼
        MongoDB execution_logs ──SSE──► webapp logs popup (live)
```

- **Toggle / interval / params / concurrency** are live settings: the
  worker re-reads them every tick — saving in `/auto-run` is enough.
- **Runs never overlap** beyond `max_concurrent_runs`: extra runs wait
  in the queue (status `queued`) and start when a slot frees.
- **Logs** are capped to the last 5 000 lines per run.
- **Graceful stop**: on redeploy the worker sends SIGTERM to running
  pipelines, which mark their run + pending slices `canceled`. Queued
  runs simply execute after the restart.
- **Crash-safety**: if the container restarts mid-run, the run is
  marked `failed` with a clear message on the next boot.

## GitHub Actions

The old scheduled workflow (`.github/workflows/generate-videos.yml`) has
its cron **disabled** — auto-production now lives in the container. The
`workflow_dispatch` (manual) trigger is kept as an emergency fallback;
it works exactly as before, but its logs are NOT captured in the webapp
(runs triggered from the webapp are the ones with live logs).

## Local testing with the same image

```bash
cp .env.example .env   # fill in your credentials
# port 3000 taken? add PORT=3034 to .env
docker compose up --build
# open http://localhost:3034 (or http://localhost:3000)
```

## Troubleshooting

| Symptom                              | Fix                                                        |
| ------------------------------------ | ---------------------------------------------------------- |
| Deploy fails: **`Bind for 0.0.0.0:3000 failed: port is already allocated`** | Another service (often Dokploy's own UI) owns the host's 3000. Set `PORT=3034` (or any free port) in the service's *Environment* tab and redeploy — the Compose file maps `"${PORT:-3000}:${PORT:-3000}"`. |
| `/auto-run` shows **SCHEDULER OFFLINE** | The worker isn't heartbeating — check container logs (`docker service logs …`). Verify `QVG_WORKER_ENABLED` is not `0`. |
| Runs stay **queued** forever         | Same as above — the worker is what starts queued runs.     |
| Run fails fast, logs mention missing Cloudinary/Mongo credentials | The env vars aren't set on the service. |
| No media found during a run          | Register audios/videos in the webapp first; each needs a directly downloadable URL. |
| Want to re-run a failed run          | Executions → ▸ Run now (params pre-filled from the config). |

## Scaling note

Keep **one replica** of this service: the worker holds the execution
queue and is designed to run single-instance (an advisory lock in
MongoDB prevents double-starting, but the intended deployment is one
container).
