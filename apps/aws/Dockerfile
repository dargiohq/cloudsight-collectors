FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS node-base

FROM node-base AS dependencies
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

FROM alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e AS runtime
# Compare stable distribution security updates; retain the pinned base and repository configuration.
RUN apk upgrade --no-cache && addgroup -g 1000 node && adduser -u 1000 -G node -s /bin/sh -D node && apk add --no-cache libstdc++ libatomic ca-certificates
COPY --from=node-base /usr/local/bin/node /usr/local/bin/node
COPY --from=node-base /usr/local/bin/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
WORKDIR /app

COPY package*.json ./
COPY --from=dependencies /app/node_modules /app/node_modules
COPY shared/*.js ./shared/
COPY apps/aws/*.js ./apps/aws/

USER node

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "apps/aws/server.js"]
