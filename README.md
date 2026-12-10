# oneclick-apps

Platform-owned repository of **one-click application templates** for Serverun.
Each folder under `apps/` is a Docker Compose template the Serverun web app
offers in its «اپلیکیشن‌های آماده» gallery. **This repo is the source of truth
for the whole gallery entry**: the web app fetches `manifest.json` from
`main` at runtime, so adding or updating an app needs no web redeploy. The
web app references templates by immutable git tag (`<slug>-<version>-r<N>`);
the Provisioner clones this repo and validates the compose file through its
normal `ComposeConfig` path.

This repo is intentionally separate from the product monorepo: templates
release on their own cadence, and cloning it never exposes private product
code.

## Layout

```text
apps/
  <slug>/                 # folder name = catalog slug in the web app
    compose.yaml          # the deployable file
    app.json              # gallery metadata: name/description/icon/inputs/
                          # secrets/license — the web-side catalog entry
    NOTES.md              # upstream links, upgrade notes, known caveats
    DETAIL.md             # user-facing Persian detail page content (fetched
                          # by the web app at /oneclick/<slug>)
scripts/lint-templates.mjs # rule checker (CI + local)
manifest.json             # generated inventory (v2) the web app fetches:
                          # app.json metadata + compose facts, deterministic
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
6. **Every `${VAR}` without a default must be declared in `app.json`** as a
   generated secret or a user input (the lint enforces the coverage both
   ways). **URL variables are the exception and MUST have a default**
   (e.g. `${ROOT_URL:-}`): the final URL only exists after the endpoint is
   configured, and the platform patches it in afterwards (plan R7).
   `manifest.json` carries the vars for the web side.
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

1. Create `apps/<slug>/` with `compose.yaml`, `app.json`, `NOTES.md` and
   `DETAIL.md`. The folder name must equal the slug; `app.json` holds the
   whole gallery entry (name, description, category, inputs, secrets,
   license gate, `template.ref` of the tag you will cut, optional `icon`
   file). `DETAIL.md` is the user-facing Persian content rendered on the
   app's detail page (what you get, who it's for, caveats, first-run
   steps) — keep `NOTES.md` for operators. The lint rejects an `available`
   entry whose license is not reviewed, an icon when `assetsCleared` is
   false, a missing/empty `DETAIL.md`, and any env var that does not match
   the compose.
2. Run the lint locally: `node scripts/lint-templates.mjs` (needs Docker).
3. Regenerate the inventory: `node scripts/lint-templates.mjs --write-manifest`.
4. Open a PR. CI runs the same lint plus a manifest freshness check
   (`--write-manifest` + `git diff --exit-code` — the manifest is
   deterministic, so this is a clean check).
5. After merge: tag `<slug>-<version>-r1` and push the tag (never move or
   delete tags). The web gallery picks up `manifest.json` from `main` within
   minutes and points `template.ref` at the new tag.
6. **Smoke-deploy the template from the gallery** (create → configure →
   deploy → app boots, volumes survive a restart) before announcing it. If
   something is broken, fix it and cut a `-r<N+1>` revision.

## Releasing a fix for an existing app

Bump the image tag/digest (or fix the compose), update `template.ref` in
`app.json` to the new tag, run lint + `--write-manifest`, merge, then tag
`<slug>-<version>-r<N+1>` for the same version, or
`<slug>-<newversion>-r1` when the upstream version changed.

## Web-side integration

- The web app fetches `manifest.json` from this repo's `main` at runtime
  (`raw.githubusercontent.com`, short cache) and renders the gallery from
  it: `app.json` supplies name/description/icon/inputs/secrets/license,
  the compose facts supply images/ports/volumes. `appVersion` is derived
  from `template.ref`; a relative `icon` path becomes a raw GitHub URL.
  Each app's detail page fetches `apps/<slug>/DETAIL.md` the same way
  (raw URL, short cache) and falls back to `description` if it is missing.
- Adding an app = one folder + one tag here. **No web redeploy.**
- Governance gates (license review, logo/assets clearance) are enforced by
  `scripts/lint-templates.mjs`: an `available` entry must have
  `license.reviewed: true`, and `assetsCleared: false` forbids an icon.
- The web repo keeps only the TypeScript types plus an offline fallback
  snapshot of this manifest for when GitHub is unreachable.

## CI

- `lint.yml` — every PR and push to `main`: full template lint.
- `tag.yml` — every pushed tag: full lint plus tag-format validation.
