FROM node:20-alpine
WORKDIR /app

COPY package.json ./
COPY shared/*.js ./shared/
COPY apps/gcp/*.js ./apps/gcp/

USER node

CMD ["node", "apps/gcp/server.js"]
