# solix-bridge container. Build context: the directory holding the bundle
# (bazel build //bridge:bundle -> bazel-bin/bridge/solix-bridge.mjs) and this file.
FROM node:24-alpine

COPY solix-bridge.mjs /app/solix-bridge.mjs

ENV NODE_ENV=production \
    BRIDGE_DATA=/data \
    DBUS_SYSTEM_BUS_ADDRESS=unix:path=/run/dbus/system_bus_socket

# Runs as the image's unprivileged "node" user unless compose overrides it.
USER node
WORKDIR /data
ENTRYPOINT ["node", "/app/solix-bridge.mjs"]
