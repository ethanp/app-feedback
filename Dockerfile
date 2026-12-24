FROM node:20-alpine
WORKDIR /app
COPY package.json server.mjs feedback_store.mjs feedback_tokens.mjs ./
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 3005
CMD ["node", "server.mjs"]
