# Stage 1: Build React + TypeScript + Vite SPA
FROM node:20-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

ARG VITE_API_URL=http://localhost:8080
ARG VITE_WS_URL=ws://localhost:8080
ENV VITE_API_URL=${VITE_API_URL} \
    VITE_WS_URL=${VITE_WS_URL}

COPY . .
RUN npm run build

# Stage 2: Production Nginx Server (Cloud Run $PORT & Docker Compose compatible)
FROM nginx:alpine

ENV PORT=8080 \
    BACKEND_UPSTREAM=http://backend:8080

COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 8080

CMD ["sh", "-c", "sed -i \"s|listen 8080;|listen ${PORT:-8080};|g; s|http://backend:8080|${BACKEND_UPSTREAM:-http://backend:8080}|g\" /etc/nginx/conf.d/default.conf && exec nginx -g 'daemon off;'"]
