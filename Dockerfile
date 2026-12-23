FROM oven/bun:1.4.5 AS web
WORKDIR /app/web
COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile
COPY web/ ./
RUN bun run build

FROM oven/bun:1.4.5-slim
WORKDIR /app/server
COPY server/package.json server/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY server/src ./src
COPY --from=web /app/web/dist/paper-aero/browser /app/web/dist/paper-aero/browser
RUN mkdir /data && chown bun:bun /data
USER bun
ENV HOST=0.0.0.0 PORT=8787 DATA=/data
VOLUME /data
EXPOSE 8787
CMD ["bun", "src/main.ts"]
