FROM node:24-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000 NODE_OPTIONS=--disable-warning=MODULE_TYPELESS_PACKAGE_JSON
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
COPY --from=build /app/migrations ./migrations
# Sample data for DATA_MODE=mock, so the image runs without a clone. Live mode never reads it.
COPY tests/fixtures ./tests/fixtures
COPY config ./config
COPY --from=build /app/node_modules/zod ./node_modules/zod
# enrich-missing.ts reads Form 4 XML and does decimal math: its runtime packages, in case the standalone trace bundled them away.
COPY --from=build /app/node_modules/decimal.js ./node_modules/decimal.js
COPY --from=build /app/node_modules/fast-xml-parser ./node_modules/fast-xml-parser
COPY --from=build /app/node_modules/@nodable/entities ./node_modules/@nodable/entities
COPY --from=build /app/node_modules/fast-xml-builder ./node_modules/fast-xml-builder
COPY --from=build /app/node_modules/path-expression-matcher ./node_modules/path-expression-matcher
COPY --from=build /app/node_modules/xml-naming ./node_modules/xml-naming
COPY --from=build /app/node_modules/is-unsafe ./node_modules/is-unsafe
COPY --from=build /app/node_modules/strnum ./node_modules/strnum
COPY --from=build /app/node_modules/anynum ./node_modules/anynum
COPY --from=build /app/src ./src
COPY --from=build /app/scripts/watch-add.ts /app/scripts/watch-remove.ts /app/scripts/poll-now.ts /app/scripts/enrich-missing.ts /app/scripts/rescore-remarks.ts ./scripts/
EXPOSE 3000
CMD ["node", "server.js"]
