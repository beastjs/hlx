FROM oven/bun:1
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY media ./media
COPY convex/_generated ./convex/_generated
COPY spike/transcode.ts ./spike/transcode.ts
COPY src/spike-contract.ts ./src/spike-contract.ts
ENV HLX_MEDIA_HOST=0.0.0.0
USER bun
EXPOSE 3050
CMD ["bun", "media/container.ts"]
