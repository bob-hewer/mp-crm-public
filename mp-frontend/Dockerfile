FROM node:26.14.0-bookworm-slim AS development

WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=cache,target=/root/.local/share/pnpm/store \
    npm install --global "$(node -p 'require("./package.json").packageManager')" \
    && pnpm install --frozen-lockfile \
    && mkdir -p node_modules/.vite node_modules/.vite-temp \
    && chown node:node node_modules/.vite node_modules/.vite-temp
COPY . .
USER node
EXPOSE 3201
CMD ["node", "node_modules/vite/bin/vite.js", "--host", "0.0.0.0"]
