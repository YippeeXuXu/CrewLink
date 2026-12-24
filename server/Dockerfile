FROM node:24-bookworm-slim
WORKDIR /srv/crewlink
COPY package.json *.mjs ./
COPY web/ ./web/
USER node
EXPOSE 8787
CMD ["node", "main.mjs"]
