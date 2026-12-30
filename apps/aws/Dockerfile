FROM node:20-alpine
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev
COPY shared/*.js ./shared/
COPY apps/aws/*.js ./apps/aws/

USER node

CMD ["node", "apps/aws/server.js"]
