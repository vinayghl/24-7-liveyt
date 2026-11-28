FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --include=dev --no-audit --no-fund

COPY . .
RUN npm run build \
  && mkdir -p data storage/videos storage/thumbnails \
  && npm cache clean --force

ENV NODE_ENV=production

EXPOSE 3000 8080

CMD ["node", "--max-old-space-size=384", "server.ts"]
