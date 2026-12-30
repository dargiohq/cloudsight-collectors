FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev
COPY shared/*.js ./shared/
COPY apps/aws/*.js ./apps/aws/

USER node

CMD ["node", "apps/aws/server.js"]
