# bin/stage-sandbox.cjs supplies an installed production closure, not source.
FROM node:22-alpine AS build
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY app/ ./
# Rebuild native optionals for the container platform, never reuse host binaries.
RUN CFLAGS="-Wno-error=incompatible-pointer-types" npm rebuild os-lock @napi-rs/keyring
RUN node -e "require('os-lock')"

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app ./
ENV IS_SANDBOX=true
RUN mkdir -p /workspace
WORKDIR /workspace
CMD ["node", "/app/dist/index.js"]
