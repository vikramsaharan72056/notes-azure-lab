# IEFMS UI: Vite build served by nginx, which also proxies /api to the API (one origin, no CORS).
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:1.30-alpine
# Pick up security fixes published since the base image was built (CI scans every image with Trivy).
RUN apk upgrade --no-cache
# WEB_AUTH_MODE=entra plus the three ENTRA_* values switch the app to Microsoft sign-in (set by Terraform in Azure).
ENV API_UPSTREAM=http://api:4100 WEB_AUTH_MODE=dev ENTRA_CLIENT_ID="" ENTRA_TENANT_ID="" ENTRA_API_SCOPE=""
COPY nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
