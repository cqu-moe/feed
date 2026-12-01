FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    tini curl unzip xvfb xauth fonts-liberation fonts-noto-cjk \
    libnss3 libatk-bridge2.0-0 libatk1.0-0 libcups2 libdrm2 libxkbcommon0 \
    libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 \
    libpango-1.0-0 libcairo2 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
# Pinned Chrome keeps the tested non-zero CDP port available without any imported profile.
RUN curl --fail --location --http1.1 --retry 3 --retry-all-errors --max-time 180 \
      https://storage.googleapis.com/chrome-for-testing-public/148.0.7778.96/linux64/chrome-linux64.zip \
      --output /tmp/chrome.zip \
    && echo "e58a0612f6156ad287ff392c681f6e1154d0c938feccf631d0c5d7abf3bbf81a  /tmp/chrome.zip" | sha256sum --check \
    && unzip -q /tmp/chrome.zip -d /opt/chrome && rm /tmp/chrome.zip
ENV CHROME_EXECUTABLE=/opt/chrome/chrome-linux64/chrome
WORKDIR /app
COPY browser.mjs direct-pdf.mjs scrape.mjs article-content.mjs list-state.mjs server.mjs ./
USER node
# Load the packaged runtime entry and verify its initial health response. The
# server keeps the event loop alive, so an explicit exit ends the probe.
RUN node --import ./server.mjs --input-type=module <<'PROBE'
import assert from 'node:assert/strict';

const response = await fetch('http://127.0.0.1:8080/health', {
  signal: AbortSignal.timeout(10000),
});
assert.equal(response.status, 200);
assert.deepEqual(await response.json(), { ready: true, busy: false });
process.exit(0);
PROBE
# Exercise real Chrome process cleanup while building the Linux image. The test
# file is mounted only for this step and is not shipped in the runtime image.
RUN --mount=type=bind,source=browser.test.mjs,target=/app/browser.test.mjs \
    /usr/bin/tini -g -- xvfb-run -a -s "-screen 0 1440x1000x24 -nolisten tcp" \
    node --test /app/browser.test.mjs
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "xvfb-run", "-a", "-s", "-screen 0 1440x1000x24 -nolisten tcp"]
CMD ["node", "server.mjs"]
