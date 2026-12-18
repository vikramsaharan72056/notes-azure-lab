# The migration as a one-shot job: full load, cut-over delta, then validation (non-zero exit blocks go-live).
# Build from the repo root: docker build -f migration/Dockerfile .
FROM node:24-alpine
# Pick up security fixes published since the base image was built (CI scans every image with Trivy).
RUN apk upgrade --no-cache
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci && npm cache clean --force
COPY migration ./migration
COPY legacy ./legacy
RUN mkdir -p docs && chown -R node:node /app
USER node
CMD ["sh", "-c", "npx tsx migration/src/run.ts full && npx tsx migration/src/run.ts delta && npx tsx migration/src/validate.ts"]
