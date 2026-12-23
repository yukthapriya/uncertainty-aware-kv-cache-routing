FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npx vite build

FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist /usr/share/nginx/html
ENV ROUTER_UPSTREAM=router:8000
# Lets the entrypoint export NGINX_LOCAL_RESOLVERS (used by `resolver` in nginx.conf)
ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1
EXPOSE 80
# Healthy only when the static UI is served AND the proxy reaches the router:
# a 502/503/504 from /health means nginx cannot reach it. (Any other status,
# e.g. 400 when 127.0.0.1 is not in KVROUTE_ALLOWED_HOSTS, still proves the
# router answered.)
HEALTHCHECK --interval=5s --timeout=3s --retries=10 CMD wget -qO /dev/null http://127.0.0.1/ && ! (wget -qO /dev/null http://127.0.0.1/health 2>&1 | grep -qE ' 50[234]') || exit 1
