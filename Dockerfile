FROM denoland/deno:alpine-2.9.3

# Link the published GHCR package back to its source repo and describe it.
LABEL org.opencontainers.image.source="https://github.com/exsilium/lhv-token-proxy" \
      org.opencontainers.image.description="Multi-account LHV token-refresh proxy for Odysseus"

WORKDIR /app

# Cache deps first for faster rebuilds. handler.ts is imported by main.ts, so it must be
# present before `deno cache`; deno.json + deno.lock provide the import map and pinned versions.
COPY deno.json deno.lock main.ts handler.ts ./
RUN deno cache main.ts

# accounts.json is NOT baked into the image — it is mounted at runtime under /config.
ENV ACCOUNTS_PATH=/config/accounts.json
EXPOSE 8080

# Least-privilege perms: network out, env read, and read+WRITE within /config only
# (write is required because LHV rotates the refresh token and we persist it).
CMD ["run", "--allow-net", "--allow-env", "--allow-read=/config", "--allow-write=/config", "main.ts"]
