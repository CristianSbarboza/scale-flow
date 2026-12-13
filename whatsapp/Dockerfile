FROM node:24-slim

WORKDIR /app

# Instala dependências mantendo o lockfile (inclui tsx usado no script start)
COPY package.json package-lock.json ./
RUN npm ci

ENV NODE_ENV=production
ENV PORT=3100
ENV SESSION_DIR=/app/data/session

# Copia o código-fonte e configuração TypeScript
COPY tsconfig.json ./
COPY src ./src

# Diretório persistente pai da sessão do Baileys (permite recriar SESSION_DIR após logout sem EBUSY)
RUN mkdir -p /app/data/session && chown -R node:node /app

USER node

EXPOSE 3100

CMD ["npm", "run", "start"]
