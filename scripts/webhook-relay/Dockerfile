FROM node:22-alpine

LABEL org.opencontainers.image.source="https://github.com/arbory-digital-inc/arbory-streamx"
LABEL org.opencontainers.image.description="AEM Edge Delivery Services Webhook to GitHub repository_dispatch relay"

WORKDIR /app
COPY relay.mjs server.mjs ./

USER node
EXPOSE 8085
ENV PORT=8085

CMD ["node", "server.mjs"]
