FROM node:26.14.0-bookworm-slim AS development

WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches/*.patch patches/
COPY --from=gantt package.json /mp-packages/fullcalendar-gantt/
COPY --from=gantt patches/*.patch /mp-packages/fullcalendar-gantt/patches/
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=cache,target=/root/.local/share/pnpm/store \
    npm install --global "$(node -p 'require("./package.json").packageManager')" \
    && pnpm install --frozen-lockfile \
    && mkdir -p node_modules/.vite node_modules/.vite-temp \
    && chown node:node node_modules/.vite node_modules/.vite-temp
COPY --from=gantt src/ /mp-packages/fullcalendar-gantt/src/
COPY --from=gantt styles.css /mp-packages/fullcalendar-gantt/
COPY . .
USER node
EXPOSE 3201
CMD ["node", "node_modules/vite/bin/vite.js", "--host", "0.0.0.0"]
