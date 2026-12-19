FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg python3 ca-certificates curl \
  && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod a+rx /usr/local/bin/yt-dlp \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY server ./server
COPY web ./web

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4321
ENV TACT_DATA_DIR=/data

EXPOSE 4321
VOLUME ["/data"]

CMD ["node", "server/server.js"]
