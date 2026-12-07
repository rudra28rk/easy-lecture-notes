FROM node:20-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip ffmpeg tesseract-ocr ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY requirements.txt ./
RUN pip3 install --no-cache-dir -r requirements.txt
COPY server.js .env.example ./
COPY public ./public
COPY test ./test
ENV NODE_ENV=production
ENV PYTHON_BIN=/usr/bin/python3
EXPOSE 8080
CMD ["node", "server.js"]

