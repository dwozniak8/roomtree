# One file for every service. Build from the repository root and name the service:
#   docker build -t roomtree-chat -f apps/Dockerfile --build-arg APP=chat .
# The code is JavaScript, so one build serves every platform.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
RUN npm install --global pnpm@10.33.2
WORKDIR /repo
# Dependencies are downloaded again only when the lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
# Scripts are skipped because the Git hooks are not needed here.
RUN pnpm install --frozen-lockfile --offline --ignore-scripts
ARG APP
RUN test -n "$APP" || { echo "Name the service: --build-arg APP=chat" >&2; exit 1; }
RUN pnpm --filter "@roomtree/$APP..." build
RUN pnpm --filter "@roomtree/$APP" deploy --prod --legacy --ignore-scripts /out

FROM node:24-alpine
ARG APP
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out ./
COPY LICENSE ./
# Every image can migrate the shared database. A service with its own database can migrate that too.
RUN ln -s /app/node_modules/@roomtree/core/dist/migrate-cli.js /usr/local/bin/roomtree-core-migrate \
  && if [ -f dist/migrate-cli.js ]; then \
    chmod +x dist/migrate-cli.js \
    && ln -s /app/dist/migrate-cli.js "/usr/local/bin/roomtree-$APP-migrate"; \
  fi
USER node
EXPOSE 3000
HEALTHCHECK CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health/live" || exit 1
CMD ["node", "dist/main.js"]
