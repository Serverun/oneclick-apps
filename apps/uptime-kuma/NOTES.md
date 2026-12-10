# Uptime Kuma — notes

- Upstream: <https://github.com/louislam/uptime-kuma>, docs: <https://github.com/louislam/uptime-kuma/wiki>
- Image: project-official image `louislam/uptime-kuma` (Docker Hub). The
  vendor does not publish to ghcr.io/quay; this is the namespace the
  upstream README points at.
- License: MIT (code). First-run creates the admin account in the web UI —
  no secret is generated for the user (template rule 9).

## Shape of this template

- Exactly one published port: `uptime-kuma/3000`. No other service.
- Persistence is the named volume `uptime_kuma_data` (`/app/data`): monitors,
  users, notifications and the SQLite database all live there.
- No `${VAR}` without a default: the app needs no configuration to boot.
  URL-insensitive (plan Wave 1 note).

## First run

The first visit to the URL runs the setup page (admin username + password).
Then add monitors (HTTP/TCP/ping) from the dashboard.

## Upgrades

1. Pick the new upstream version, update `image:` (tag **and** digest), point
   `template.ref` in `app.json` at the tag you will cut, run
   `node scripts/lint-templates.mjs --write-manifest`, then tag
   `uptime-kuma-<new>-r1` (or bump `-r<N>` when re-releasing the same
   version).
2. Uptime Kuma runs SQLite migrations on start; downgrade after a migration
   is not supported — restore from a backup instead.
3. Data lives in `uptime_kuma_data`; backups/restore go through the
   platform's backup step.

## Known caveats

- Notification channels (Telegram, email, webhook, …) are configured inside
  the app; outbound email needs the channel's own SMTP settings (out of
  platform v1 scope).
- SQLite is fine for a single workspace; very large monitor counts
  (thousands) should be revisited.
