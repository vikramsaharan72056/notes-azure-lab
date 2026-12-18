# EscalateOverdue Azure Function in the official Functions runtime image (same host as Azure).
FROM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
# --ignore-scripts: skip the Core Tools download (a local dev tool, not needed in the image)
RUN npm ci --ignore-scripts
COPY tsconfig.json host.json ./
COPY src ./src
RUN npx tsc && npm prune --omit=dev --ignore-scripts

FROM mcr.microsoft.com/azure-functions/node:4-node22
ENV AzureWebJobsScriptRoot=/home/site/wwwroot \
    AzureFunctionsJobHost__Logging__Console__IsEnabled=true
COPY --from=build /src/host.json /src/package.json /home/site/wwwroot/
COPY --from=build /src/dist /home/site/wwwroot/dist
COPY --from=build /src/node_modules /home/site/wwwroot/node_modules
