FROM node:22-alpine

WORKDIR /app
COPY relay.mjs server.mjs ./

USER node
EXPOSE 8085
ENV PORT=8085

CMD ["node", "server.mjs"]
