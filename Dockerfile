FROM node:18-alpine

WORKDIR /app

ARG ENDPOINT
ENV ENDPOINT=${ENDPOINT:-http://localhost:5005}

COPY node-sonos /app

RUN apk add --no-cache curl lame && \
  mkdir -p cache && \
  chown -R node:node static cache && \
  npm install --omit=dev && \
  npm install --prefix /app/openai --ignore-scripts --omit=dev ws@8.23.4 && \
  mv lib/helpers/try-download-tts.js lib/helpers/legacy-download-tts.js && \
  rm -rf /tmp/* /root/.npm

COPY openai/provider.js /app/openai/provider.js
COPY openai/capabilities.js openai/install.js /app/openai/
COPY openai/try-download-tts.js /app/lib/helpers/try-download-tts.js
RUN node openai/install.js
COPY announcements/manager.js /app/lib/helpers/announcement-manager.js
COPY announcements/stop.js /app/lib/actions/stopannouncement.js
COPY announcements/install.js /app/announcements/install.js
RUN node announcements/install.js

EXPOSE 5005

USER node

HEALTHCHECK --interval=1m --timeout=2s \
  CMD curl -LSfs ${ENDPOINT}/zones || exit 1

CMD npm start
