FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0
COPY package.json package-lock.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY client/package.json ./client/
RUN npm ci --omit=dev --workspace=shared --workspace=server --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY shared/dist ./shared/dist
COPY server/dist ./server/dist
COPY client/dist ./client/dist
COPY role.mjs /app/role.mjs
