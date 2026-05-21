FROM oven/bun:1.3.14-alpine AS runtime

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY index.ts tsconfig.json ./

USER bun

ENTRYPOINT ["bun", "run", "index.ts"]
