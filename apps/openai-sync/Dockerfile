FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
WORKDIR /app

COPY package.json ./
COPY shared/*.js ./shared/
COPY apps/openai-sync/*.js ./apps/openai-sync/

USER node

CMD ["node", "apps/openai-sync/server.js"]
