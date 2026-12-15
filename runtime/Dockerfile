FROM oven/bun:1-alpine AS bun
FROM alpine:3.22
RUN --mount=type=bind,source=packages,target=/packages apk add --no-network /packages/*.apk && adduser -D -u 501 -G dialout aero && chown 501:20 /run
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY host-shim /usr/local/bin/
COPY relay.py /opt/relay.py
RUN for name in gh glab swift xcodebuild git-push mcp mcp-call paper-mac subagent; do ln -s host-shim /usr/local/bin/$name; done
RUN git config --system --add safe.directory /workspace
USER 501:20
ENV HOME=/home/aero
WORKDIR /workspace
