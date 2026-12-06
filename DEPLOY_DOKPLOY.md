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

## 6. (Optional) Auto-posting to TikTok / Instagram / Facebook via Buffer

Auto Post picks the videos the pipeline produces (the /outputs gallery)
and publishes them for you through **Buffer** — no more manual posting.

**One-time setup (5 minutes, no env var needed):**

1. **Create a Buffer account** at <https://buffer.com> and connect your
   social channels (TikTok, Instagram, Facebook) inside Buffer:
   *publish.buffer.com → Channels*. Channels can only be connected
   inside Buffer — the API cannot connect them for you — but the webapp
   lists and validates them.
2. **Create a personal API key**: *publish.buffer.com → Settings → API*
   (the account email must be verified) → *+ New Key*.
3. In the webapp open **Auto Post** (sidebar → PUBLISHING), paste the key
   in **Buffer connection** and **Save key**.
4. Click **⟳ Refresh from Buffer** — the page fetches your organizations +
   channels **once** (1-2 API requests), caches them in the database and
   lists every channel, marking the ones auto-post can publish to as
   `Platform - Account` (e.g. `TikTok - Coran TikTok`). Click it again any
   time you connect/disconnect a channel in Buffer or change your account —
   that is the only moment account info is ever fetched.

**API quota (Buffer free plan ≈ 1000 requests / 30 days):** account info
(ids, platforms) is read from the database cache, never re-fetched per
post — a post costs **~2 requests** (upload + createPost, plus an
occasional processing-status check for slow videos). Every request is
recorded in the **BUFFER API USAGE** section of the Auto Post page: totals
per day / per month (switchable), the last-30-days total, and the complete
per-request log (name, datetime, status).

**Then configure:**

| Setting | Default | Meaning |
| --- | --- | --- |
| Auto post | OFF | the master toggle (same behaviour as auto-run) |
| Interval | 60 min | time between two scheduled posts |
| Max posts at once | 1 | parallel post executions |
| Platform | random | **random** = each post goes to the platform with the fewest posts so far (even spread); or a specific channel picked from the refreshed list (`TikTok - Coran TikTok`) |
| Publishing | now | every post is published **directly on the page, immediately** (Buffer `shareNow`) — never added to a queue, never scheduled for a later date |
| Random caption | ON | every post takes the **least-used caption** of the library (even spread); OFF = post only with the captions you pick (same least-used rule, restricted to the selection) |
| Random category | ON | every post takes a video from the category with the **fewest posted videos so far** (even spread — legacy outputs without a category form their own bucket); OFF = post only from the categories you pick (same least-posted rule, restricted to the selection; one pick = always it) |

**Captions** are managed on the **/captions** page (sidebar → PUBLISHING →
Captions): add / edit / delete with search, sort, filter and pagination.
Each caption is a unique name + the post text (`{{audio_name}}` and
`{{video_url}}` placeholders supported), and its usage count is
incremented per published post so the least-used rotation keeps them even.
**There is no default caption anymore: when no caption is available, the
post stops and nothing is published** (check the /captions page if every
post fails).

**Post categories** mirror that: the picker (search + `[name] [N posted ·
N ready]` options, one `[x]` per selected row, a category can be selected
once only) shows for each category how many of its videos were already
posted (the number the rotation minimizes) and how many are still ready to
post. **No category selected in "selected" mode = no post** (the worker
stops with a clear error), and a selection whose categories were all
deleted also stops — the same rules as captions.

**Manual post popup** — simplified with a single toggle at the top:

- **Use default config** (default ON): the run reuses the platform, the
  category policy AND the caption policy from the Auto Post settings — the
  popup just shows what will be used;
- OFF: the three per-run configs appear — **Platform** (random or a cached
  channel), **Categories** (random + min usage, or a hand-picked selection
  with the same searchable picker) and **Captions** (random + min usage, or
  a hand-picked selection with the same searchable picker) — then **Post
  now**.

**A caption can never be typed by hand, not even in the manual popup**: the
caption text always comes from the caption library. Want to use a caption?
Create it on the /captions page first, then select it (in the settings or
in the popup). Any legacy `caption` text sent to the API is rejected, and
the worker always picks from the library.

**How a post executes** (watch it live in the popup, same as a run):

1. the worker resolves the target from the **cached** account info —
   "random" picks the least-posted platform, then the least-used channel
   of that platform; a specific channel goes straight there;
2. it checks that a caption is available (library or selection) — **no
   caption = no post** — and resolves the category policy: random = the
   category with the fewest posted videos that still has an eligible
   video (uncategorized outputs count as their own bucket so legacy videos
   stay postable); selected = the same rotation restricted to the
   selection (one selected category = always that one). A selected mode
   with no valid category **stops the post** (nothing is published);
3. it claims a random **unposted, non-bad** video **from the chosen
   category bucket** — atomically with MongoDB `findOneAndUpdate`, so
   parallel posts can never pick the same video — and marks it claimed;
4. it uploads the MP4 to Buffer from its Cloudinary URL (the upload
   endpoint long-waits up to 30s server-side, so most videos need no
   status check at all) and picks the least-used caption;
5. it creates the post **with `mode: shareNow` so it goes live on the
   page right away**, plus the per-platform metadata Buffer requires
   (Instagram reels need `metadata.instagram.type`); on success the video
   is marked as **posted** on the /outputs page with the
   `Platform - Account` label (e.g. `TikTok - Coran TikTok`), the caption
   usage count is incremented, and on failure the claim is released so a
   later post can retry it.

Notes:
- Posts publish **immediately** on the page (Buffer `shareNow`) — nothing
  is ever queued or scheduled for a later date, so Buffer's free-plan
  limit of 10 scheduled posts per channel never applies.
- Posts appear in **Executions** with the `posts` type filter, with the
  same live logs, cancel, date filters and pagination as runs.
- Verified end to end against the live API: connection/refresh, channel
  listing, URL upload and a real `shareNow` post (Instagram reel) all
  confirmed working.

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
- **Auto-post lane**: the same worker also runs the Buffer publishing
  queue (`worker/poster.py`, managed from `/auto-post`) — a separate
  interval, its own concurrency limit, and the same live logs.
  A Buffer hiccup can never stall video production: the lanes are
  isolated.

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
