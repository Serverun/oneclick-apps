#!/usr/bin/env node
// Template rule checker for oneclick-apps (plan §6).
//
// Usage:
//   node scripts/lint-templates.mjs                 # lint every apps/*/compose.yaml
//   node scripts/lint-templates.mjs --tag <tag>     # additionally validate a release tag
//   node scripts/lint-templates.mjs --write-manifest # regenerate manifest.json
//
// Each app folder carries:
//   compose.yaml  the deployable file (rules 1–9)
//   app.json      the gallery entry (metadata + inputs/secrets/license)
//   NOTES.md      upstream links, upgrade notes, caveats
//
// manifest.json (v2) is the generated inventory the web app fetches at
// runtime: app.json metadata merged with the compose facts below. It is
// deterministic (no timestamps) so `--write-manifest` + `git diff` is a
// clean CI freshness check.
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
const INPUT_TYPES = new Set(["text", "email", "password", "select"]);
const SECRET_KINDS = new Set(["password", "hex", "base64"]);
const STATUSES = new Set(["available", "coming_soon"]);
const ENV_VAR_RE = /^[A-Z][A-Z0-9_]*$/;
const INPUT_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const CATEGORY_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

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

// ── app.json (gallery entry) ────────────────────────────────────────────────

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function lintEnvVarEntry(prefix, entry, kind) {
  if (!entry || typeof entry !== "object") {
    fail(`${prefix}${kind} entry must be an object`);
    return null;
  }
  if (!ENV_VAR_RE.test(entry.envVar ?? ""))
    fail(`${prefix}${kind} envVar "${entry.envVar}" must match ${ENV_VAR_RE}`);
  if (!isNonEmptyString(entry.service))
    fail(`${prefix}${kind} service must be a non-empty string`);
  return entry;
}

function lintInput(prefix, input) {
  if (!input || typeof input !== "object") {
    fail(`${prefix}input entry must be an object`);
    return null;
  }
  if (!INPUT_KEY_RE.test(input.key ?? ""))
    fail(`${prefix}input key "${input.key}" must match ${INPUT_KEY_RE}`);
  lintEnvVarEntry(prefix, input, `input "${input.key}"`);
  if (!isNonEmptyString(input.label))
    fail(`${prefix}input "${input.key}": label must be a non-empty string`);
  if (!INPUT_TYPES.has(input.type))
    fail(`${prefix}input "${input.key}": unknown type "${input.type}"`);
  if (typeof input.required !== "boolean")
    fail(`${prefix}input "${input.key}": required must be a boolean`);
  if (input.type === "select") {
    if (!Array.isArray(input.options) || !input.options.length)
      fail(`${prefix}input "${input.key}": select needs a non-empty options array`);
    else
      for (const option of input.options)
        if (!option || !isNonEmptyString(option.value) || !isNonEmptyString(option.label))
          fail(`${prefix}input "${input.key}": option entries need value and label`);
  }
  if (input.pattern !== undefined) {
    try {
      new RegExp(input.pattern);
    } catch {
      fail(`${prefix}input "${input.key}": pattern is not a valid regular expression`);
    }
  }
  if (input.hint !== undefined && typeof input.hint !== "string")
    fail(`${prefix}input "${input.key}": hint must be a string`);
  return input;
}

function lintGeneratedSecret(prefix, secret) {
  if (!secret || typeof secret !== "object") {
    fail(`${prefix}generatedSecrets entry must be an object`);
    return null;
  }
  lintEnvVarEntry(prefix, secret, "generatedSecrets entry");
  if (!SECRET_KINDS.has(secret.kind))
    fail(`${prefix}generatedSecrets kind "${secret.kind}" must be one of ${[...SECRET_KINDS].join("/")}`);
  if (!Number.isInteger(secret.length) || secret.length < 8 || secret.length > 256)
    fail(`${prefix}generatedSecrets length must be an integer 8–256`);
  return secret;
}

/**
 * Validates apps/<slug>/app.json — the gallery entry the web app reads from
 * manifest.json. Returns the parsed object (or null) so lintApp can merge it
 * with the compose facts.
 */
function lintAppJson(slug, dir) {
  const file = join(dir, "app.json");
  if (!existsSync(file)) {
    fail(`missing app.json in apps/${slug}/ (gallery metadata)`);
    return null;
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    fail(`app.json is not valid JSON: ${error.message}`);
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    fail("app.json must be a JSON object");
    return null;
  }
  const prefix = `${slug}: `;

  if (!Number.isInteger(data.order) || data.order < 1)
    fail(`${prefix}order must be a positive integer`);
  if (!STATUSES.has(data.status))
    fail(`${prefix}status must be one of ${[...STATUSES].join("/")}`);
  for (const field of ["name", "tagline", "description", "category"])
    if (!isNonEmptyString(data[field]))
      fail(`${prefix}${field} must be a non-empty string`);
  if (isNonEmptyString(data.category) && !CATEGORY_RE.test(data.category))
    fail(`${prefix}category "${data.category}" must be kebab-case [a-z0-9-]`);

  // template.ref must be the release tag of THIS folder's slug.
  const ref = data.template?.ref;
  const refMatch = typeof ref === "string" ? TAG_RE.exec(ref) : null;
  if (!refMatch)
    fail(`${prefix}template.ref "${ref}" must match <slug>-<version>-r<N>`);
  else if (refMatch[1] !== slug)
    fail(`${prefix}template.ref "${ref}" must start with the folder slug "${slug}-"`);

  if (!Array.isArray(data.generatedSecrets)) fail(`${prefix}generatedSecrets must be an array`);
  else for (const secret of data.generatedSecrets) lintGeneratedSecret(prefix, secret);
  if (!Array.isArray(data.inputs)) fail(`${prefix}inputs must be an array`);
  else for (const input of data.inputs) lintInput(prefix, input);
  if (data.publicUrlEnvVars !== undefined) {
    if (!Array.isArray(data.publicUrlEnvVars)) fail(`${prefix}publicUrlEnvVars must be an array`);
    else
      for (const entry of data.publicUrlEnvVars)
        lintEnvVarEntry(prefix, entry, "publicUrlEnvVars entry");
  }
  if (data.docsUrl !== undefined && (typeof data.docsUrl !== "string" || !/^https?:\/\//.test(data.docsUrl)))
    fail(`${prefix}docsUrl must be an http(s) URL`);
  if (data.postDeployNote !== undefined && typeof data.postDeployNote !== "string")
    fail(`${prefix}postDeployNote must be a string`);
  if (data.tags !== undefined) {
    if (!Array.isArray(data.tags) || data.tags.some((t) => !isNonEmptyString(t)))
      fail(`${prefix}tags must be an array of non-empty strings`);
  }
  if (data.readyPath !== undefined && (typeof data.readyPath !== "string" || !data.readyPath.startsWith("/")))
    fail(`${prefix}readyPath must start with "/"`);
  if (data.backup !== undefined) {
    if (typeof data.backup !== "object" || typeof data.backup.eligible !== "boolean")
      fail(`${prefix}backup must be an object with a boolean "eligible"`);
  }

  if (typeof data.license !== "object" || data.license === null || !isNonEmptyString(data.license.name))
    fail(`${prefix}license.name must be a non-empty string`);
  else if (typeof data.license.reviewed !== "boolean")
    fail(`${prefix}license.reviewed must be a boolean`);
  if (data.status === "available" && data.license?.reviewed !== true)
    fail(`${prefix}available entries need license.reviewed = true (governance gate)`);
  if (typeof data.assetsCleared !== "boolean")
    fail(`${prefix}assetsCleared must be explicitly true or false`);
  if (data.icon !== undefined) {
    if (!isNonEmptyString(data.icon))
      fail(`${prefix}icon must be a file name relative to the app folder`);
    else if (!existsSync(join(dir, data.icon)))
      fail(`${prefix}icon "${data.icon}" does not exist in apps/${slug}/`);
    else if (data.assetsCleared === false)
      fail(`${prefix}assetsCleared is false but an icon is set (use the generic icon)`);
  }

  // Env-var consistency (rule 6, ported from the web-side drift check):
  // duplicate keys/vars; coverage against the compose happens in lintApp
  // once the compose has been parsed.
  const declaredVars = new Set();
  const inputs = Array.isArray(data.inputs) ? data.inputs : [];
  const secrets = Array.isArray(data.generatedSecrets) ? data.generatedSecrets : [];
  const urlVars = Array.isArray(data.publicUrlEnvVars) ? data.publicUrlEnvVars : [];
  const inputKeys = new Set();
  for (const input of inputs) {
    if (input?.key) {
      if (inputKeys.has(input.key)) fail(`${prefix}duplicate input key "${input.key}"`);
      inputKeys.add(input.key);
    }
    if (input?.envVar) {
      if (declaredVars.has(input.envVar)) fail(`${prefix}duplicate envVar "${input.envVar}"`);
      declaredVars.add(input.envVar);
    }
  }
  for (const entry of [...secrets, ...urlVars])
    if (entry?.envVar) {
      if (declaredVars.has(entry.envVar)) fail(`${prefix}duplicate envVar "${entry.envVar}"`);
      declaredVars.add(entry.envVar);
    }
  const userProvidedVars = new Set(
    [...inputs, ...secrets].map((entry) => entry?.envVar).filter(Boolean),
  );
  const serviceEntries = [...inputs, ...secrets, ...urlVars].filter(
    (entry) => entry && typeof entry.service === "string",
  );
  return { data, declaredVars, userProvidedVars, serviceEntries };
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
  const detailPath = join(dir, "DETAIL.md");
  if (!existsSync(detailPath))
    fail(`missing DETAIL.md in apps/${slug}/ (required per template structure)`);
  else if (!readFileSync(detailPath, "utf8").trim())
    fail(`DETAIL.md in apps/${slug}/ is empty`);

  const appJson = lintAppJson(slug, dir);

  const raw = readFileSync(composePath, "utf8");
  if (/^\s*env_file\s*:/m.test(raw))
    fail(`compose.yaml: "env_file" is forbidden (rule 6)`);
  if (/(^|\s)\.env(\s|$|["'])/.test(raw) && !/\$\{[^}]*:-[^}]*\}/.test(raw.replace(/env_file[^\n]*/g, "")))
    info(`compose.yaml: mentions ".env" — make sure it is not an env_file reference`);

  const envVars = scanRawVariables(raw);
  const required = envVars.filter((v) => !v.hasDefault);
  if (required.length)
    info(
      `required \${VAR}s without defaults (must be app.json inputs or generated secrets, rule 7): ${required
        .map((v) => v.name)
        .join(", ")}`,
    );

  const { ok, json, detail } = composeConfig(composePath);
  if (!ok) {
    fail(`docker compose config failed: ${detail}`);
    return appJson ? { appJson, facts: null } : null;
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

  // Rule 6 / app.json ↔ compose coverage (the old web-side drift check).
  if (appJson) {
    const prefix = `${slug}: `;
    const composeVarNames = new Set(envVars.map((v) => v.name));
    for (const envVar of appJson.declaredVars)
      if (!composeVarNames.has(envVar))
        fail(`${prefix}env var "${envVar}" is not used in compose.yaml`);
    for (const entry of appJson.serviceEntries)
      if (!names.includes(entry.service))
        fail(`${prefix}service "${entry.service}" (env var "${entry.envVar}") does not exist in compose.yaml`);
    for (const v of required)
      if (!appJson.userProvidedVars.has(v.name))
        fail(
          `${prefix}required \${${v.name}} has no default and is not declared as an input or generated secret (rule 6)`,
        );
    // URL variables must have a default (plan R7): the platform patches the
    // real endpoint in after configure; nothing can resolve it at create time.
    for (const entry of appJson.serviceEntries.filter((e) =>
      (appJson.data.publicUrlEnvVars ?? []).includes(e),
    )) {
      const found = envVars.find((v) => v.name === entry.envVar);
      if (found && !found.hasDefault)
        fail(`${prefix}publicUrlEnvVar "${entry.envVar}" must have a ":-" default (rule 6 / R7)`);
    }
  }

  const published = [];
  for (const [name, svc] of Object.entries(services)) {
    for (const port of svc.ports || [])
      published.push({ service: name, target: port.target, protocol: port.protocol || "tcp" });
  }

  const facts = {
    composeFilePath: `apps/${slug}/compose.yaml`,
    images: names.map((n) => services[n].image).filter(Boolean),
    envVars,
    requiredEnvVars: required.map((v) => v.name),
    publishedPorts: published,
    volumes: Object.keys(json.volumes || {}),
    jobServices: [...ctx.jobs],
    services: names,
  };
  return { appJson, facts };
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
  // manifest v2: app.json metadata merged with compose facts; deterministic
  // (no generatedAt) so the CI freshness check is a clean `git diff`.
  const manifest = { version: 2, apps: {} };
  for (const slug of slugs) {
    const result = lintApp(slug);
    if (!result) continue;
    const { appJson, facts } = result;
    if (!appJson || !facts) continue;
    const { template, ...meta } = appJson.data;
    manifest.apps[slug] = {
      slug,
      ...meta,
      template: { ref: template.ref, composeFilePath: facts.composeFilePath },
      ...facts,
    };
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
