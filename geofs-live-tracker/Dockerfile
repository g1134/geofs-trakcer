FROM node:22-alpine
WORKDIR /app
COPY server.js photos.js remote.js accounts.js package.json ./
COPY data/airports.json ./data/airports.json
COPY public ./public
COPY userscript ./userscript
# photos and the photo list live in /data: mount a volume there so they survive restarts
RUN mkdir -p /data && chown node:node /data
ENV PORT=3000 DATA_DIR=/data
VOLUME /data
EXPOSE 3000
USER node
CMD ["node", "server.js"]
