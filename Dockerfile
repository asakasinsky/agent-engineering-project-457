FROM node:26-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends git make ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && npm install --global pnpm@12.11.2
ENV APP_PNPM_STORE=/opt/incident-pnpm-store HOST=0.0.0.0 PORT=8080

# Зависимости каждой известной версии incident-lab ложатся в хранилище: рабочие копии ставят их без сети.
COPY vendor/seeds/ /opt/incident-seeds/
COPY vendor/incident-lab/package.json vendor/incident-lab/pnpm-lock.yaml /opt/incident-seeds/template/
RUN for seed in /opt/incident-seeds/*/; do \
    (cd "$seed" && pnpm install --frozen-lockfile --ignore-scripts --store-dir "$APP_PNPM_STORE") || exit 1; \
  done

WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --retries=12 CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["make", "start"]
