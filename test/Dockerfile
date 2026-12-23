# Runs the kit's database tests against PostgreSQL 17, the major version of the apps' Cloud SQL
# instances. Built from the kit's root, this stage alone, and never published:
#   docker build -f test/Dockerfile --target test .
# Both bases are pinned by digest, so a rebuild of the same commit runs the same tests.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS node

FROM --platform=$BUILDPLATFORM postgres:17@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9 AS test
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && mkdir /kit && chown postgres:postgres /kit
# initdb refuses to run as root, so the tests run as postgres. The server offers TLS with a
# self-signed certificate, for test/data/tls.db-test.js; the other tests connect without it.
USER postgres
WORKDIR /kit
ENV npm_config_cache=/tmp/npm-cache npm_config_update_notifier=false npm_config_fund=false
COPY --chown=postgres:postgres package.json package-lock.json MIN_VERSION ./
COPY --chown=postgres:postgres bin ./bin
COPY --chown=postgres:postgres schema ./schema
COPY --chown=postgres:postgres src ./src
COPY --chown=postgres:postgres test ./test
# The image has no CA certificates; npm verifies the registry against the roots built into Node.
RUN set -eu; \
    initdb -D /tmp/pgdata -U postgres --auth=trust >/dev/null; \
    openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost \
      -keyout /tmp/pgdata/server.key -out /tmp/pgdata/server.crt 2>/dev/null; \
    pg_ctl -D /tmp/pgdata -o "-c listen_addresses=localhost -k /tmp -c ssl=on" -l /tmp/postgres.log -w start >/dev/null; \
    status=0; \
    npm ci && DATABASE_URL=postgres://postgres@localhost/postgres npm run test:db || status=$?; \
    pg_ctl -D /tmp/pgdata -m fast -w stop >/dev/null; \
    if [ "$status" -ne 0 ]; then tail -n 50 /tmp/postgres.log; fi; \
    exit "$status"
