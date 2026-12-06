FROM node:24-bookworm-slim
WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libgomp1 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/classifier

COPY docker/requirements.txt /tmp/classifier-requirements.txt
RUN /opt/classifier/bin/pip install --no-cache-dir \
      --extra-index-url https://download.pytorch.org/whl/cpu \
      torch==2.10.0+cpu torchvision==0.25.0+cpu -r /tmp/classifier-requirements.txt \
    && /opt/classifier/bin/pip check

COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY classifier ./classifier
COPY config ./config
COPY migrations ./migrations
COPY preview ./preview
RUN install -d -m 0755 /models
COPY --from=checkpoint --chown=node:node --chmod=0400 best_trash_classifier.pth /models/best_trash_classifier.pth

ENV NODE_ENV=production PYTHONDONTWRITEBYTECODE=1 \
    AISCALE_CLASSIFIER_PYTHON=/opt/classifier/bin/python \
    AISCALE_CLASSIFIER_WEIGHTS=/models/best_trash_classifier.pth
USER node
EXPOSE 8080
CMD ["node", "src/server.js"]
