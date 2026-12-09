# Rocket.Chat — notes

- Upstream: <https://github.com/RocketChat/Rocket.Chat>, docs: <https://docs.rocket.chat/docs/deploy-with-docker-docker-compose>
- Image: Docker Official Image `rocket.chat` (Debian base). Support window is
  six months per release; check the release notes before bumping the tag.
- License: MIT (server repository). Catalog `license.reviewed` must stay in
  sync with the governance gate in the web app.

## Shape of this template

- Exactly one published port: `rocketchat/3000`. MongoDB is private to the
  stack network.
- `mongodb` runs `mongod --replSet rs0`; `mongodb-init` is a one-shot job that
  calls `rs.initiate()` and exits 0 (the platform waits for it via
  `depends_on: condition: service_completed_successfully`). Rocket.Chat uses
  MongoDB change streams, which require a replica set — a standalone `mongod`
  makes the app restart-loop.
- `ROOT_URL` has an empty default on purpose. The platform patches it with the
  real `https://<subdomain>.<zone>` after the endpoint is configured and before
  deploy; nothing else in the template reads it at create time.

## First run

The first visit to the URL runs Rocket.Chat's own workspace setup (admin
account, organization name). No secret is generated for the user — template
rule 9.

## Upgrades

1. Pick the new upstream version, update `image:` (tag **and** digest), point
   `template.ref` in `app.json` at the tag you will cut, run
   `node scripts/lint-templates.mjs --write-manifest`, then tag
   `rocketchat-<new>-r1` (or bump `-r<N>` when re-releasing the same
   version).
2. Rocket.Chat runs its database migrations on start. Downgrading after a
   migration is not supported: restore from a backup instead.
3. MongoDB data lives in the named volume `mongodb_data`; backups/restore go
   through the platform's backup step.

## Known caveats

- No SMTP: outbound email is out of v1 scope; the workspace works without it.
- Single node, no NATS: fine for one workspace; horizontal scaling is not a
  goal of this template.
- Push notifications (mobile) require the upstream push gateway defaults;
  they work without extra configuration but are subject to upstream terms.
