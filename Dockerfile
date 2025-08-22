# Dockerfile for Railway/Render
FROM node:lts-slim

# Install ffmpeg for audio chunking
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
