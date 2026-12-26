# PACT - Policy Approval & Creation Tracker
FROM node:22-alpine AS build
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=7228 DATA_DIR=/data
# su-exec drops to the "node" user. Chromium, Ghostscript and the Liberation fonts (metric
# matches for Arial) are the PDF engine: records packages and PDF/A copies are laid out by the same
# page code as Print / PDF, then saved as PDF/A-2b.
RUN apk add --no-cache su-exec chromium ghostscript font-liberation
ENV PACT_CHROME=/usr/bin/chromium-browser
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY public ./public
COPY help ./help
# RM-49.6: PACT's license and every third-party notice ship in the image
COPY LICENSE LICENSING.md THIRD-PARTY-NOTICES.md ./
COPY licenses /usr/share/licenses/pact
COPY tools/restore.js ./tools/restore.js
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN mkdir -p /data /backups && chown node:node /data /backups
VOLUME /data
EXPOSE 7228
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:7228/api/setup >/dev/null || exit 1
# Starts as root only long enough to fix the data folder's owner, then runs as "node".
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "server/index.js"]
