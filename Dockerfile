FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
# Opt in to Watchtower auto-updates, even when the container isn't started from docker-compose.yml.
LABEL com.centurylinklabs.watchtower.enable="true"
# Icon for Unraid's Docker tab (source: assets/navi-icon.svg).
LABEL net.unraid.docker.icon="https://raw.githubusercontent.com/hyrumrichardson/NaviDiscordBot/main/assets/navi-icon.png"
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
# The command guide is posted into Discord and re-synced on startup (src/guide.ts).
COPY docs ./docs
USER node
CMD ["node", "dist/index.js"]
