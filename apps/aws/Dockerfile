FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS node-base

FROM node-base AS dependencies
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

FROM alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e AS runtime
# Compare stable distribution security updates; retain the pinned base and repository configuration.
RUN apk upgrade --no-cache && addgroup -g 1000 node && adduser -u 1000 -G node -s /bin/sh -D node && apk add --no-cache libstdc++ libatomic ca-certificates
# A rebuild must use the exact installed OS inventory validated by the native comparison gate.
# If the stable repository changes, stop and validate an intentional inventory update.
RUN case "$(uname -m)" in \
      x86_64) expected=63986b325d3f33a43f2167f74cb8df1e64b3778de8aefbfad85917316d467489 ;; \
      aarch64) expected=6fcfa82c9e02cc2add9ac47a4d40839cf14017f6c7284e25d8ca2c7ebe454ecb ;; \
      *) echo 'Unsupported runtime architecture' >&2; exit 1 ;; \
    esac && printf '%s  %s\n' "$expected" /lib/apk/db/installed | sha256sum -c -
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
