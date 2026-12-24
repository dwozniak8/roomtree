# Built from the repository root, because the example page uses the SDK from this repository.
# The first steps are the same as in apps/Dockerfile, so Docker runs them only once.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
RUN npm install --global pnpm@10.33.2
WORKDIR /repo
# Dependencies are downloaded again only when the lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
# Scripts are skipped because the Git hooks are not needed here.
RUN pnpm install --frozen-lockfile --offline --ignore-scripts
RUN pnpm --filter @roomtree/sdk build
# The browser loads the modules of the SDK as they are, without a bundler.
RUN cp -r packages/sdk/dist examples/backend/page/sdk \
  && cp packages/sdk/node_modules/openapi-fetch/dist/index.mjs examples/backend/page/sdk/openapi-fetch.js \
  && cp docs/logo.svg examples/backend/page/

FROM node:24-alpine
WORKDIR /app
COPY examples/backend/package.json ./
RUN npm install --omit=dev --ignore-scripts
COPY examples/backend/server.js ./
COPY --from=build /repo/examples/backend/page ./page
USER node
CMD ["node", "server.js"]
