FROM node:24-bookworm-slim
WORKDIR /opt/worker
COPY deployment/native-judge/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && node -e "const fs = require('node:fs'); const p = 'node_modules/@hydrooj/hydrojudge/src/judge/objective.ts'; const s = fs.readFileSync(p, 'utf8'); if (!s.includes('Math.floor(fullScore / 2)')) throw new Error('Unexpected Hydrojudge objective source'); fs.writeFileSync(p, s.replace('Math.floor(fullScore / 2)', 'fullScore / 2'));"
COPY deployment/native-judge/worker.cjs deployment/native-judge/judge.json deployment/native-judge/testlib-default.cpp ./
COPY apps/web/src/lib/native-judge-languages.json ./languages.json
ENV CONFIG_FILE=/opt/worker/judge.json
USER node
CMD ["node", "/opt/worker/worker.cjs"]
