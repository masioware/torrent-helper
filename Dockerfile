FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm install --omit=dev

COPY server.js index.html ./

ENV PORT=3000 \
    TORRENT_HELPER_DATA_DIR=/data \
    TORRENT_HELPER_DOWNLOAD_DIR=/downloads \
    TORRENT_HELPER_TORRENT_PORT=6881 \
    TORRENT_HELPER_DHT_PORT=6882

EXPOSE 3000 6881/tcp 6881/udp 6882/udp
VOLUME ["/data", "/downloads"]

CMD ["node", "server.js"]
