# One image for every process (api, worker, migrate, admin); compose picks the command.
# Tags are pinned so that a rebuild gives the same result (DEP-20).
FROM node:24.24.0-alpine3.25 AS base
WORKDIR /app
RUN corepack enable
# Only the files the install needs, so that editing source code keeps the cached node_modules.
COPY package.json pnpm-lock.yaml ./

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod

# Also the image of the mock receiver and the acceptance run: they need dev dependencies and tools/.
FROM base AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

# What runs in production: no build tools, no source, no tools/ (DEP-21).
FROM node:24.24.0-alpine3.25 AS app
WORKDIR /app
# The worker reads its version from package.json for the User-Agent header.
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
CMD ["node", "dist/apps/api/main.js"]
