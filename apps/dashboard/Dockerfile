# Build from the repository root: docker build -f apps/dashboard/Dockerfile .
FROM node:24-alpine AS build
RUN npm install --global pnpm@10.33.2
WORKDIR /repo
COPY . .
# Scripts are skipped because the Git hooks are not needed here.
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter "@roomtree/dashboard..." build
RUN pnpm --filter @roomtree/dashboard deploy --prod --legacy --ignore-scripts /out

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out ./
COPY LICENSE ./
USER node
EXPOSE 3000
HEALTHCHECK CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health/live" || exit 1
CMD ["node", "dist/main.js"]
