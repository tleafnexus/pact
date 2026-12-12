# PACT - Policy Approval & Creation Tracker
FROM node:22-alpine AS build
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=7228 DATA_DIR=/data
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY public ./public
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 7228
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:7228/api/setup >/dev/null || exit 1
CMD ["node", "server/index.js"]
