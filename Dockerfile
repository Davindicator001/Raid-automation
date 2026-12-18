FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    HOME=/home/node \
    XDG_CONFIG_HOME=/home/node/.config \
    XDG_CACHE_HOME=/home/node/.cache \
    PORT=3000 \
    RAID_DATA_DIR=/data \
    PUPPETEER_CACHE_DIR=/opt/puppeteer \
    PUPPETEER_SKIP_DOWNLOAD=true

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates fonts-liberation fonts-noto-color-emoji tini \
    && PUPPETEER_SKIP_DOWNLOAD=false npx puppeteer browsers install chrome-headless-shell --install-deps \
    && ln -sf "$(node -e "console.log(require('puppeteer').executablePath({ headless: 'shell' }))")" /usr/local/bin/chrome-headless-shell \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data /home/node/.config /home/node/.cache \
    && chown -R node:node /data /home/node /opt/puppeteer

ENV CHROME_PATH=/usr/local/bin/chrome-headless-shell

COPY --chown=node:node . .
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
    && chmod +x /usr/local/bin/docker-entrypoint.sh \
    && chown -R node:node /app

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "--max-old-space-size=128", "raid.js", "--chrome"]
