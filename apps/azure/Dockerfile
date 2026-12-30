FROM node:20-alpine
WORKDIR /app

COPY package.json ./
COPY shared/*.js ./shared/
COPY apps/azure/*.js ./apps/azure/

USER node

CMD ["node", "apps/azure/server.js"]
