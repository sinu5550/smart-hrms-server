# HRMS API server (Express + Prisma 5 + bcrypt) - production image
# Debian slim (not Alpine): bcrypt's prebuilt binary and the schema's Prisma binaryTargets need glibc.
# Dokploy: Build Type = Dockerfile, Docker File = Dockerfile (Build Path = this folder),
# Docker Context Path = empty, Docker Build Stage = empty, Build-time Arguments = empty.
# All env vars (DATABASE_URL, secrets, ...) stay in Dokploy's normal Environment tab: read at runtime.

# 1) Install production deps (prisma CLI is a dependency here; postinstall runs "prisma generate")
FROM node:24-slim AS deps
# python3/make/g++ only in this stage: a fallback in case bcrypt has to compile instead of downloading its binary
RUN apt-get update && apt-get install -y --no-install-recommends openssl python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev --no-audit --no-fund

# 2) Run (listens on PORT from Dokploy env, default 7000)
FROM node:24-slim AS run
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY . .
EXPOSE 7000
CMD ["node", "src/app.js"]
