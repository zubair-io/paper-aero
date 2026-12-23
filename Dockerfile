FROM oven/bun:1.4.5 AS web
WORKDIR /app/web
COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile
COPY web/ ./
RUN bun run build

FROM oven/bun:1.4.5-slim
WORKDIR /app
COPY core/package.json core/bun.lock ./core/
COPY standalone/package.json standalone/bun.lock ./standalone/
RUN (cd core && bun install --frozen-lockfile --production) && (cd standalone && bun install --frozen-lockfile --production)
COPY core/src ./core/src
COPY standalone/src ./standalone/src
COPY --from=web /app/web/dist/standalone/browser ./web/dist/standalone/browser
RUN mkdir /data && chown bun:bun /data
USER bun
ENV HOST=0.0.0.0 PORT=8787 DATA=/data
VOLUME /data
EXPOSE 8787
CMD ["bun", "standalone/src/main.ts"]
