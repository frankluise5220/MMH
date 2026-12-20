FROM node:24-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV TIP_HOST=0.0.0.0 \
    TIP_PORT=6191 \
    TIP_DB_PATH=/data/tips.db

VOLUME ["/data"]
EXPOSE 6191

CMD ["node", "src/server.mjs"]
