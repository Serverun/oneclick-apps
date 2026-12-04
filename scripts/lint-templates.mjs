#!/usr/bin/env node
// Template rule checker for oneclick-apps (plan §6).
//
// Usage:
//   node scripts/lint-templates.mjs                 # lint every apps/*/compose.yaml
//   node scripts/lint-templates.mjs --tag <tag>     # additionally validate a release tag
//   node scripts/lint-templates.mjs --write-manifest # regenerate manifest.json
//
// Requires Docker Compose (the same tool the platform's builder runs).
// Exits 1 on any error; warnings do not fail the run.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const APPS_DIR = join(ROOT, "apps");
const TAG_RE = /^([a-z0-9-]+)-(\d[\w.]*)-r(\d+)$/;
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const FLOATING_TAGS = new Set([
  "latest",
  "main",
  "master",
  "dev",
  "edge",
  "stable",
  "nightly",
]);
const ALLOWED_HOST_IPS = new Set([
  "",
  "0.0.0.0",
  "::",
  "127.0.0.1",
  "::1",
  "localhost",
]);
const MAX_PUBLISHED_PORTS = 20;

let errors = 0;
let warnings = 0;
const fail = (msg) => {
  errors += 1;
  console.error(`  ERROR   ${msg}`);
};
const warn = (msg) => {
  warnings += 1;
  console.warn(`  warning ${msg}`);
};
const info = (msg) => console.log(`  info    ${msg}`);

function composeConfig(file) {
  try {
    const out = execFileSync(
      "docker",
      ["compose", "-f", file, "config", "--format", "json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 << 20 },
    );
    return { ok: true, json: JSON.parse(out) };
  } catch (error) {
    const detail = (error.stderr || error.message || String(error)).toString().trim();
    return { ok: false, detail };
  }
}

// Raw-text checks: things `docker compose config` resolves away (env_file)
// plus the ${VAR} inventory for the manifest / web-side drift check (14.7d).
function scanRawVariables(raw) {
  const vars = [];
  const re = /\$\{([A-Za-z_][A-Za-z0-9_]*)(:-)?[^}]*\}/g;
  for (const match of raw.matchAll(re)) {
    const [, name, hasDefault] = match;
    let entry = vars.find((v) => v.name === name);
    if (!entry) {
      entry = { name, hasDefault: false, occurrences: 0 };
      vars.push(entry);
    }
    entry.occurrences += 1;
    if (hasDefault) entry.hasDefault = true;
  }
  return vars;
}

function lintService(name, svc, ctx) {
  const where = `service "${name}"`;

  if (svc.build) fail(`${where}: "build:" is forbidden (template rule 2)`);
  if (svc.env_file) fail(`${where}: "env_file" survived normalization (rule 6)`);
  if (svc.privileged) fail(`${where}: privileged mode is forbidden`);
  if (svc.network_mode && svc.network_mode !== "bridge")
    fail(`${where}: network_mode "${svc.network_mode}" is forbidden`);
  if (svc.devices && svc.devices.length)
    fail(`${where}: devices are forbidden`);
  if (svc.pid === "host" || svc.ipc === "host")
    fail(`${where}: host pid/ipc namespace is forbidden`);
  if (svc.expose && svc.expose.length)
    fail(`${where}: "expose:" does not create an endpoint and must not be used (rule 4)`);
  if (svc.secrets && svc.secrets.length)
    fail(`${where}: "secrets:" are forbidden (rule 2)`);
  if (svc.configs && svc.configs.length)
    fail(`${where}: "configs:" are forbidden (rule 2)`);

  // Image pinning (rule 1): exact tag + sha256 digest.
  const image = svc.image;
  if (!image) {
    fail(`${where}: missing "image:"`);
  } else {
    const at = image.lastIndexOf("@");
    const ref = at >= 0 ? image.slice(0, at) : image;
    const digestPart = at >= 0 ? image.slice(at + 1) : "";
    if (!/^sha256:[a-f0-9]{64}$/.test(digestPart))
      fail(`${where}: image "${image}" must be pinned with @sha256:<64 hex> (rule 1)`);
    const lastColon = ref.lastIndexOf(":");
    const lastSlash = ref.lastIndexOf("/");
    if (lastColon <= lastSlash) {
      fail(`${where}: image "${image}" has no tag (rule 1)`);
    } else {
      const tag = ref.slice(lastColon + 1);
      if (FLOATING_TAGS.has(tag))
        fail(`${where}: tag "${tag}" is floating; pin an exact version (rule 1)`);
      else if (/^\d+(\.\d+)?$/.test(tag))
        fail(`${where}: tag "${tag}" floats across patch/minor updates; pin x.y.z (rule 1)`);
    }
  }

  // Ports (rules 4/5): exactly one service in the stack publishes; tcp only;
  // bounded host IPs; ≤ 20 published ports overall.
  const ports = svc.ports || [];
  if (ports.length) ctx.portServices.push(name);
  for (const port of ports) {
    ctx.portCount += 1;
    if (port.protocol && port.protocol !== "tcp")
      fail(`${where}: port protocol "${port.protocol}" must be tcp (rule 4)`);
    const hostIp = port.host_ip;
    if (hostIp !== undefined && !ALLOWED_HOST_IPS.has(String(hostIp)))
      fail(`${where}: host IP "${hostIp}" is not allowed (rule 4)`);
    if (port.target === undefined || port.target === null || port.target === "")
      fail(`${where}: published port has no container target (rule 4)`);
  }

  // Volumes (rules 2/3): named volumes only.
  for (const volume of svc.volumes || []) {
    if (typeof volume !== "object" || volume === null) {
      fail(`${where}: volume entry is not in long form: ${JSON.stringify(volume)}`);
      continue;
    }
    if (volume.type !== "volume")
      fail(`${where}: volume type "${volume.type}" is forbidden; named volumes only (rules 2/3)`);
    else if (!volume.source)
      fail(`${where}: volume has no source name (rule 3)`);
  }

  // Rule 8: restart policy written on every service; unless-stopped for live
  // services; "no" for one-shot jobs. (The runner applies its own policy at
  // runtime; these keep the template honest for plain docker compose too.)
  const isJob = ctx.jobs.has(name);
  if (svc.restart === undefined) fail(`${where}: missing "restart:" (rule 8)`);
  else if (isJob && svc.restart !== "no")
    fail(`${where}: job service must use restart: "no" (got "${svc.restart}")`);
  else if (!isJob && svc.restart !== "unless-stopped")
    fail(`${where}: restart must be "unless-stopped" (rule 8)`);

  // Rule 8: healthchecks on every live service. Jobs exit, so they are exempt
  // (their result is the exit code the platform waits for).
  if (!isJob) {
    if (!svc.healthcheck || !svc.healthcheck.test || !svc.healthcheck.test.length)
      fail(`${where}: missing healthcheck (rule 8)`);
    else {
      const test = svc.healthcheck.test;
      const kind = test[0];
      if (!["CMD", "CMD-SHELL", "NONE"].includes(kind))
        fail(`${where}: healthcheck test must start with CMD/CMD-SHELL/NONE`);
      if (kind === "NONE")
        fail(`${where}: healthcheck NONE provides no signal (rule 8)`);
      if (kind === "CMD-SHELL" && test.length !== 2)
        fail(`${where}: CMD-SHELL takes exactly one command string`);
      for (const item of test) {
        if (typeof item === "string" && item.length > 4096)
          fail(`${where}: healthcheck test item exceeds 4096 bytes`);
        if (typeof item === "string" && /[\u0000-\u001f]/.test(item))
          fail(`${where}: healthcheck test item contains control characters`);
      }
      const { interval, timeout, retries, start_period: startPeriod } = svc.healthcheck;
      const secs = (v) => (v === undefined ? 0 : parseDuration(v));
      if (secs(interval) > 3600 || secs(timeout) > 3600 || secs(startPeriod) > 3600)
        fail(`${where}: healthcheck duration exceeds 1h`);
      if (retries !== undefined && retries > 100)
        fail(`${where}: healthcheck retries exceed 100`);
    }
  } else if (ports.length) {
    fail(`${where}: job services must not publish ports (rule 4)`);
  }
}

function parseDuration(value) {
  if (typeof value === "number") return value;
  const match = /^(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)?$/.exec(String(value));
  if (!match) return 0;
  const n = Number(match[1]);
  const unit = match[2] || "s";
  const mult = { ns: 1e-9, us: 1e-6, "µs": 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 };
  return n * (mult[unit] ?? 1);
}

function collectJobs(services) {
  const jobs = new Set();
  for (const svc of Object.values(services)) {
    const dependsOn = svc.depends_on || {};
    for (const [dep, spec] of Object.entries(dependsOn)) {
      const condition = typeof spec === "object" ? spec.condition : spec;
      if (condition === "service_completed_successfully") jobs.add(dep);
    }
  }
  return jobs;
}

function lintApp(slug) {
  const dir = join(APPS_DIR, slug);
  const composePath = join(dir, "compose.yaml");
  console.log(`\napps/${slug}`);

  if (!SLUG_RE.test(slug))
    fail(`folder name "${slug}" must be kebab-case [a-z0-9-]`);
  if (!existsSync(composePath)) {
    fail(`missing compose.yaml in apps/${slug}/`);
    return null;
  }
  if (!existsSync(join(dir, "NOTES.md")))
    fail(`missing NOTES.md in apps/${slug}/ (required per template structure)`);

  const raw = readFileSync(composePath, "utf8");
  if (/^\s*env_file\s*:/m.test(raw))
    fail(`compose.yaml: "env_file" is forbidden (rule 6)`);
  if (/(^|\s)\.env(\s|$|["'])/.test(raw) && !/\$\{[^}]*:-[^}]*\}/.test(raw.replace(/env_file[^\n]*/g, "")))
    info(`compose.yaml: mentions ".env" — make sure it is not an env_file reference`);

  const envVars = scanRawVariables(raw);
  const required = envVars.filter((v) => !v.hasDefault);
  if (required.length)
    info(
      `required \${VAR}s without defaults (must be catalog inputs or generated secrets, rule 7): ${required
        .map((v) => v.name)
        .join(", ")}`,
    );

  const { ok, json, detail } = composeConfig(composePath);
  if (!ok) {
    fail(`docker compose config failed: ${detail}`);
    return { slug, envVars };
  }

  const services = json.services || {};
  const names = Object.keys(services);
  if (!names.length) fail("no services defined");

  const ctx = { jobs: collectJobs(services), portServices: [], portCount: 0 };
  for (const [name, svc] of Object.entries(services)) lintService(name, svc, ctx);

  if (ctx.portServices.length === 0)
    fail("exactly one service must publish a port under \"ports:\" (rule 4)");
  else if (ctx.portServices.length > 1)
    fail(`exactly one service may publish ports; found: ${ctx.portServices.join(", ")} (rule 4)`);
  if (ctx.portCount > MAX_PUBLISHED_PORTS)
    fail(`${ctx.portCount} published ports exceed the ${MAX_PUBLISHED_PORTS}-port limit (rule 4)`);

  if (json.secrets) fail('top-level "secrets:" are forbidden (rule 2)');
  if (json.configs) fail('top-level "configs:" are forbidden (rule 2)');
  for (const [name, vol] of Object.entries(json.volumes || {})) {
    if (vol && vol.external !== undefined)
      fail(`volume "${name}": external volumes are forbidden (rule 3)`);
  }

  const published = [];
  for (const [name, svc] of Object.entries(services)) {
    for (const port of svc.ports || [])
      published.push({ service: name, target: port.target, protocol: port.protocol || "tcp" });
  }

  return {
    slug,
    composeFilePath: `apps/${slug}/compose.yaml`,
    images: names.map((n) => services[n].image).filter(Boolean),
    envVars,
    requiredEnvVars: required.map((v) => v.name),
    publishedPorts: published,
    volumes: Object.keys(json.volumes || {}),
    jobServices: [...ctx.jobs],
  };
}

function lintTag(tag) {
  console.log(`\ntag ${tag}`);
  const match = TAG_RE.exec(tag);
  if (!match) {
    fail(`tag must match <slug>-<version>-r<N> (got "${tag}")`);
    return;
  }
  const [, slug] = match;
  if (!existsSync(join(APPS_DIR, slug)))
    fail(`tag slug "${slug}" has no apps/${slug}/ folder`);
  else info(`slug "${slug}" exists; version ${match[2]}, revision ${match[3]}`);
}

function main() {
  const args = process.argv.slice(2);
  const tagIndex = args.indexOf("--tag");
  const tag = tagIndex >= 0 ? args[tagIndex + 1] : null;
  const writeManifest = args.includes("--write-manifest");

  if (!existsSync(APPS_DIR)) {
    console.error("apps/ directory not found");
    process.exit(1);
  }
  const slugs = readdirSync(APPS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  if (!slugs.length) {
    console.error("no app folders found under apps/");
    process.exit(1);
  }

  console.log(`linting ${slugs.length} template(s)`);
  const manifest = { generatedAt: new Date().toISOString(), apps: {} };
  for (const slug of slugs) {
    const result = lintApp(slug);
    if (result) manifest.apps[slug] = result;
  }
  if (tag) lintTag(tag);

  if (writeManifest && errors === 0) {
    writeFileSync(join(ROOT, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log("\nwrote manifest.json");
  }

  console.log(`\n${errors} error(s), ${warnings} warning(s)`);
  process.exit(errors ? 1 : 0);
}

main();
