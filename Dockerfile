# syntax=docker/dockerfile:1

# The to-do app of Aviz Academy. One image, two programs:
#
#   nginx, port 80      the web pages, from /usr/share/nginx/html
#                       and everything under /api/ goes on to Node.js
#   Node.js, port 3000  the API. It keeps the tasks in Amazon DynamoDB
#
# On ECS a shared disk (Amazon EFS) lies over /usr/share/nginx/html and hides
# what the image has there. So the pages travel in /opt/app/site, and
# docker-entrypoint.sh copies them to the disk at the first start.

ARG NODE_VERSION=24-alpine
ARG NGINX_VERSION=1.30-alpine

# ---------- Stage 1: the packages ----------
FROM node:${NODE_VERSION} AS deps
WORKDIR /opt/app
# These two files first: as long as they do not change, Docker reuses the layer.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# ---------- Stage 2: the image that runs ----------
FROM nginx:${NGINX_VERSION} AS runner

LABEL org.opencontainers.image.title="aviz-lab-todo" \
      org.opencontainers.image.description="To-do app: nginx, Node.js and Amazon DynamoDB" \
      org.opencontainers.image.vendor="Aviz Academy"

# nodejs     runs the API
# su-exec    starts it as the user nginx, not as root
# dumb-init  is process number 1 and passes the stop signal on to both programs
# The upgrade brings security repairs that are newer than the nginx image. The
# last line removes the welcome page of nginx, so that the folder is empty.
RUN apk upgrade --no-cache \
 && apk add --no-cache nodejs su-exec dumb-init \
 && rm -rf /usr/share/nginx/html/*

ENV NODE_ENV=production \
    AWS_REGION=ap-south-1 \
    DDB_TABLE=aviz-lab-todo \
    TIME_ZONE=Asia/Kolkata \
    SEED_WEB_ROOT=always

WORKDIR /opt/app
# What changes rarely comes first, what changes often comes last.
COPY --from=deps /opt/app/node_modules ./node_modules
COPY nginx/default.conf /etc/nginx/conf.d/default.conf
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY package.json server.js ./
COPY public/ ./site/
RUN nginx -t

EXPOSE 80

# Asks only nginx, never the database. If it asked the database, one missing
# right in IAM would restart the container for ever, and nobody could read why.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1/healthz || exit 1

# The nginx image asks for the signal QUIT. Our start script waits for TERM, the
# signal that Docker and ECS normally send.
STOPSIGNAL SIGTERM

ENTRYPOINT ["dumb-init", "--single-child", "--", "/usr/local/bin/docker-entrypoints.sh"]
CMD ["nginx", "-g", "daemon off;"]
