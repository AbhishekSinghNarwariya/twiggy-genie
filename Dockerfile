FROM node:24-slim

WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN npm run build && npm run typecheck

ENV PORT=3000
ENV NODE_ENV=production
EXPOSE 3000
CMD ["npm", "start"]
