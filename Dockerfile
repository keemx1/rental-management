# Rental Messaging / GUTENBERG ELITE — production image for Coolify.
# Chromium is installed from Debian packages because PDF generation and the
# WhatsApp gateway both launch a browser (see backend/config/puppeteerChrome.js).

FROM node:20-bookworm-slim

ENV NODE_ENV=production \
    PORT=3003 \
    HOST=0.0.0.0 \
    TZ=Africa/Nairobi \
    CRON_TZ=Africa/Nairobi \
    PUPPETEER_SKIP_DOWNLOAD=1 \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    AGREEMENTS_INBOX_DIR=/app/agreements_inbox

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium fonts-liberation fonts-noto-color-emoji ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# Runtime folders. Coolify mounts persistent volumes on these paths (see docs/DEPLOY_COOLIFY.md).
RUN mkdir -p backend/storage/documents backend/whatsapp/sessions backend/uploads/offline agreements_inbox

EXPOSE 3003

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "backend/server.js"]
