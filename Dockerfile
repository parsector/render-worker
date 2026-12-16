FROM mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe

ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
    NODE_OPTIONS=--no-warnings

# Browsers installed at a fixed path, pinned to the same Playwright version the
# server depends on. The base image already carries uid 1000; reuse it.
RUN mkdir -p /opt/pw-browsers \
 && npx --yes playwright@1.66.0 install chromium \
 && chmod -R a+rX /opt/pw-browsers \
 && rm -rf /root/.npm /tmp/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev --no-audit --no-fund \
 && chown -R 1000:1000 /app

RUN --mount=type=bind,target=/pins node /pins/tools/check_images.mjs
COPY Dockerfile ./
COPY docs/image-pins.md ./docs/
COPY src ./src
COPY bin ./bin
COPY seccomp ./seccomp
COPY docs/seccomp-profile-v1.md ./docs/
COPY test ./test
COPY tools ./tools
COPY deploy/compose.yaml deploy/Dockerfile.proxy ./deploy/

# Refuse to ship a setuid helper inside the browser tree; list the base image's
# own setuid binaries for the record (harmless under no-new-privileges).
RUN set -e; \
    hits=$(find /opt/pw-browsers /ms-playwright -perm -4000 -type f 2>/dev/null || true); \
    if [ -n "$hits" ]; then echo "setuid inside browser tree:"; echo "$hits"; exit 1; fi; \
    echo "no setuid in browser tree"

USER 1000:1000
ENV HOME=/tmp

ENTRYPOINT ["node", "bin/supervise.mjs"]
