FROM node:20-alpine
WORKDIR /app

COPY package.json ./
COPY shared/*.js ./shared/
COPY apps/openai-sync/*.js ./apps/openai-sync/

USER node

CMD ["node", "apps/openai-sync/server.js"]
