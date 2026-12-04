# oneclick-apps

Platform-owned repository of **one-click application templates** for Serverun.
Each folder under `apps/` is a Docker Compose template the Serverun web app
offers in its «اپلیکیشن‌های آماده» gallery. The web app references templates by
immutable git tag (`<slug>-<version>-r<N>`); the Provisioner clones this repo
and validates the compose file through its normal `ComposeConfig` path.

This repo is intentionally separate from the product monorepo: templates
release on their own cadence, and cloning it never exposes private product
code.

## Layout

```text
apps/
  <slug>/                 # folder name = catalog slug in the web app
    compose.yaml          # the only deployable file
    NOTES.md              # upstream links, upgrade notes, known caveats
scripts/lint-templates.mjs # rule checker (CI + local)
manifest.json             # generated inventory for the web-side drift check
.github/workflows/        # lint on PR; tag-format check on tags
```

## Template rules (enforced by `scripts/lint-templates.mjs`)

1. **Official images only**, pinned to an exact version tag **and** a
   `@sha256:` digest. Never `latest`/`main`/floating majors. Prefer
   ghcr.io/quay.io-hosted images where they exist (Docker Hub pull limits
   across runner IPs are a real risk).
2. **No `build:`**, no bind mounts, no `configs:`/`secrets:` file sources.
3. **Named volumes only** for persistence; no external volumes.
4. **Exactly one service publishes a port, and it is the HTTP one**, under
   `ports:` (short `"3000"` is fine). Protocol `tcp`; host IP only
   empty/`0.0.0.0`/`::`/`127.0.0.1`/`::1`/`localhost`; max 20 published
   ports. `expose:` does not create an endpoint — do not use it. Databases
   and caches publish nothing.
5. **No `.env` / `env_file`.** Parameterised values use `${VAR}` (or
   `${VAR:-default}` for optional/non-secret ones).
6. **Every `${VAR}` without a default must be listed in the web catalog
   entry** as a generated secret or a user input. **URL variables are the
   exception and MUST have a default** (e.g. `${ROOT_URL:-}`): the final URL
   only exists after the endpoint is configured, and the platform patches it
   in afterwards (plan R7). `scripts/lint-templates.mjs` prints the required
   vars per template; `manifest.json` carries them for the web-side check.
7. **Healthchecks on every long-running service** and `restart:
   unless-stopped` on every service. One-shot job services (a service another
   waits on with `condition: service_completed_successfully`) use
   `restart: "no"`, must not publish ports, and are exempt from healthchecks —
   their exit code is the signal.
8. **No secret the user must later read.** Generated secrets are write-only.
   Admin accounts come from the app's own first-run setup or a user-provided
   input.
9. **Tag format** `^<slug>-\d[\w.]*-r\d+$`. Tags are never moved or deleted;
   a fix is a new `-r<N+1>` revision.

Rules not machine-checkable (reviewed by a human on the PR): the image is
actually published by the upstream project (official), the footprint fits the
plan's resource ceiling, and the app is standalone (no external SMTP/OAuth/DB
prerequisites beyond what the template ships).

## Adding an app

1. Create `apps/<slug>/` with `compose.yaml` and `NOTES.md`. The folder name
   must equal the catalog slug you will add in `serverun/apps/web`.
2. Run the lint locally: `node scripts/lint-templates.mjs` (needs Docker).
3. Regenerate the inventory: `node scripts/lint-templates.mjs --write-manifest`.
4. Open a PR. CI runs the same lint.
5. After merge: **smoke-deploy the template on staging** (create → configure →
   deploy → app boots, volumes survive a restart) before tagging.
6. Tag ` <slug>-<version>-r1` and push the tag. Never move or delete tags.

## Releasing a fix for an existing app

Bump the image tag/digest (or fix the compose), run lint + staging smoke,
then tag `<slug>-<version>-r<N+1>` for the same version, or
`<slug>-<newversion>-r1` when the upstream version changed.

## Web-side integration

- `serverun/apps/web/lib/oneclick/catalog.ts` points `template.ref` at a tag
  in this repo and `template.composeFilePath` at `apps/<slug>/compose.yaml`.
- `scripts/check-oneclick-catalog.*` in the web repo verifies (via
  `git ls-remote --tags`) that every `available` catalog entry points at a
  tag that exists here, and cross-checks env vars against `manifest.json`.
- Governance gates (license review, logo/assets clearance, size presets)
  live in the web catalog, not here.

## CI

- `lint.yml` — every PR and push to `main`: full template lint.
- `tag.yml` — every pushed tag: full lint plus tag-format validation.
