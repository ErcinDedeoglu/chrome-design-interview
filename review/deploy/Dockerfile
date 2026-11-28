FROM docker.io/library/node:26.0.0-bookworm-slim@sha256:3529ef69feecddd94e9c5ecd3d25a96f2f23ea40661f494f932ae2b12ab1977c

WORKDIR /opt/ux-feedback
ENV NODE_ENV=production \
    REVIEW_PORT=4178 \
    REVIEW_DB=/var/lib/ux-feedback/pilot.sqlite

COPY review/server/*.mjs review/server/
COPY review/pages/*.html review/pages/inbox.js review/pages/review.css review/pages/
COPY review/preview/package.mjs review/preview/
COPY review/widget/widget.js review/widget/
COPY chrome-extension/scripts/content.js chrome-extension/scripts/
COPY chrome-extension/styles/content.css chrome-extension/styles/

RUN install -d -m 0700 -o node -g node /var/lib/ux-feedback
USER 1000:1000
EXPOSE 4178
CMD ["node", "review/server/main.mjs"]
