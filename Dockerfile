# =============================================================================
# Quran Video Generator — single-container image for Dokploy
# =============================================================================
#
# Runs BOTH, in one container:
#   1. the Next.js webapp  (operations console, port 3000 — set PORT to change)
#   2. the Python scheduler worker (worker/scheduler.py) which executes the
#      video-generation pipeline in the background, based on the settings the
#      operator manages in the webapp's "Auto Run" page.
#
# Required environment variables (set them in Dokploy's UI):
#   MONGODB_URI               MongoDB Atlas connection string
#   MONGODB_DB_NAME           (optional) default: quran_video_generator
#   CLOUDINARY_CLOUD_NAME     Cloudinary credentials for MP4 upload
#   CLOUDINARY_API_KEY
#   CLOUDINARY_API_SECRET
#
# Optional:
#   PORT                      webapp port (default 3000)
#   QVG_WORKER_ENABLED        "0" disables the background worker (webapp only)
#   QVG_WORKER_MAX_RUN_SECS  hard cap per pipeline run (default 14400)
#
# Build:  docker build -t quran-video-generator .
# Run:    docker run -p 3000:3000 --env-file .env quran-video-generator
# =============================================================================

# --- Stage 1: build the Next.js webapp (standalone output) -------------------
FROM node:20-bookworm-slim AS web-build
WORKDIR /build/webapp

# Install dependencies first (cached layer).
COPY webapp/package.json webapp/package-lock.json ./
RUN npm ci --no-audit --no-fund

# Build (next.config.js sets output: "standalone").
COPY webapp/ ./
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# --- Stage 2: runtime (Python + ffmpeg + node) -------------------------------
FROM python:3.12-slim-bookworm AS runtime

# ffmpeg → the pipeline encoder; curl → container healthcheck;
# libstdc++6 + libatomic1 → the standalone node binary.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ffmpeg \
        curl \
        ca-certificates \
        libstdc++6 \
        libatomic1 \
    && rm -rf /var/lib/apt/lists/*

# Node runtime (just the binary — the webapp build is standalone).
COPY --from=node:20-bookworm-slim /usr/local/bin/node /usr/local/bin/node

# Python dependencies for the pipeline + worker.
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Application code: pipeline (main.py + src/), worker, config.
COPY main.py ./
COPY config.example.yaml ./
COPY src/ ./src/
COPY worker/ ./worker/

# Webapp: standalone server + static assets.
COPY --from=web-build /build/webapp/.next/standalone ./webapp
COPY --from=web-build /build/webapp/.next/static ./webapp/.next/static
# public/ holds static assets when present (ships a .gitkeep placeholder).
COPY --from=web-build /build/webapp/public ./webapp/public

# Container entrypoint: webapp (foreground) + worker (background).
COPY docker/start.sh /app/docker/start.sh
RUN chmod +x /app/docker/start.sh

ENV NODE_ENV=production \
    PYTHONUNBUFFERED=1 \
    QVG_CONFIG_FILE=config.example.yaml \
    # Next standalone must bind 0.0.0.0 (Docker sets HOSTNAME to the container
    # id, which the server would otherwise try to bind to).
    HOSTNAME=0.0.0.0 \
    PORT=3000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD curl -fsS http://127.0.0.1:${PORT}/api/health || exit 1

ENTRYPOINT ["/app/docker/start.sh"]
