FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.mjs auth.mjs storage.mjs storage.html storage.js storage.css lobby.css ./
COPY checks ./checks
RUN npm test
ENV PORT=8080
USER node
EXPOSE 8080
CMD ["node","server.mjs"]
