FROM node:20-alpine
WORKDIR /app
COPY package.json server.mjs feedback_store.mjs design_first.mjs conversation.mjs question_board.mjs ./
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 3005
CMD ["node", "server.mjs"]
