# IEFMS API: compiled to JavaScript in a build stage, run as the non-root "node" user.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc -p . && cp src/schema-phase2.sql dist/

FROM node:24-alpine
# Pick up security fixes published since the base image was built (CI scans every image with Trivy).
RUN apk upgrade --no-cache
ENV NODE_ENV=production PORT=4100
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
EXPOSE 4100
HEALTHCHECK --interval=10s --timeout=3s CMD wget -qO- http://127.0.0.1:4100/health || exit 1
CMD ["node", "dist/server.js"]
