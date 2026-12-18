# The migration as a one-shot job: full load, cut-over delta, then validation (non-zero exit blocks go-live).
# Build from the repo root: docker build -f migration/Dockerfile .
FROM node:24-alpine
# Pick up security fixes published since the base image was built (CI scans every image with Trivy).
RUN apk upgrade --no-cache
WORKDIR /app
COPY package.json package-lock.json ./
# Runtime dependencies only (tsx runs the TypeScript; the compiler is not needed). Then remove npm itself:
# nothing runs it at runtime, and its bundled tools carry known vulnerabilities.
RUN npm ci --omit=dev && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY migration ./migration
COPY legacy ./legacy
RUN mkdir -p docs && chown -R node:node /app
USER node
# DATABASE_URL and AZURE_STORAGE_CONNECTION_STRING come from the environment (compose, Kubernetes, Azure).
CMD ["sh", "-c", "./node_modules/.bin/tsx migration/src/run.ts full && ./node_modules/.bin/tsx migration/src/run.ts delta && ./node_modules/.bin/tsx migration/src/validate.ts"]
