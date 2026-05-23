#!/usr/bin/env node
// blocks installs that would pull in npm packages published less than N days ago.
// hooked as preinstall + postinstall. preinstall validates the lockfile state already
// on disk; postinstall re-checks after the package manager has resolved + written
// any new entries, catching freshly-added young deps.
//
// bypass for emergencies: OPENARC_SKIP_AGE_CHECK=1 bun install

import fs from "node:fs";
import path from "node:path";

const MIN_AGE_DAYS = Number(process.env.OPENARC_MIN_PKG_AGE_DAYS || 7);
const MIN_AGE_MS = MIN_AGE_DAYS * 24 * 60 * 60 * 1000;
const SKIP_ENV = "OPENARC_SKIP_AGE_CHECK";
const PHASE = process.env.npm_lifecycle_event || "manual";

if (process.env[SKIP_ENV] === "1") {
    console.warn(`[pkg-age:${PHASE}] skipped via ${SKIP_ENV}=1 — make sure you trust every dep you just pulled in.`);
    process.exit(0);
}

const cwd = process.cwd();

const LOCKFILES = [
    "package-lock.json",
    "bun.lock",
    "bun.lockb",
    "pnpm-lock.yaml",
    "yarn.lock",
];

const present = LOCKFILES.filter((f) => fs.existsSync(path.join(cwd, f)));
if (present.length === 0) {
    console.warn(`[pkg-age:${PHASE}] no lockfile found — first install on a fresh checkout; nothing to check yet.`);
    process.exit(0);
}

const pkgs = new Map();
for (const f of present) {
    try {
        const found = parseLockfile(f);
        for (const [name, version] of found) {
            const key = `${name}@${version}`;
            if (!pkgs.has(key)) pkgs.set(key, { name, version });
        }
    } catch (e) {
        console.warn(`[pkg-age:${PHASE}] failed to parse ${f}: ${e.message}`);
    }
}

if (pkgs.size === 0) {
    console.warn(`[pkg-age:${PHASE}] could not parse any packages from ${present.join(", ")} — skipping.`);
    process.exit(0);
}

console.log(`[pkg-age:${PHASE}] checking ${pkgs.size} packages against ${MIN_AGE_DAYS}-day minimum age...`);

const cutoffMs = Date.now() - MIN_AGE_MS;
const BATCH = 25;
const entries = [...pkgs.values()];
const violations = [];
const errors = [];

for (let i = 0; i < entries.length; i += BATCH) {
    const batch = entries.slice(i, i + BATCH);
    await Promise.all(batch.map(async ({ name, version }) => {
        try {
            const url = `https://registry.npmjs.org/${encodeURIComponent(name).replace("%40", "@")}`;
            const res = await fetch(url, { headers: { accept: "application/json" } });
            if (!res.ok) {
                errors.push({ name, version, reason: `registry HTTP ${res.status}` });
                return;
            }
            const data = await res.json();
            const publishedAt = data.time?.[version];
            if (!publishedAt) {
                errors.push({ name, version, reason: "no publish time in registry response" });
                return;
            }
            const pubMs = Date.parse(publishedAt);
            if (Number.isNaN(pubMs)) {
                errors.push({ name, version, reason: `invalid publish time ${publishedAt}` });
                return;
            }
            if (pubMs > cutoffMs) {
                const ageDays = (Date.now() - pubMs) / (24 * 60 * 60 * 1000);
                violations.push({ name, version, ageDays, publishedAt });
            }
        } catch (e) {
            errors.push({ name, version, reason: e.message });
        }
    }));
}

if (errors.length > 0) {
    console.warn(`[pkg-age:${PHASE}] could not verify age of ${errors.length} package(s) (likely non-npm sources or network issue):`);
    for (const e of errors.slice(0, 5)) {
        console.warn(`  - ${e.name}@${e.version}: ${e.reason}`);
    }
    if (errors.length > 5) console.warn(`  ...and ${errors.length - 5} more`);
}

if (violations.length > 0) {
    console.error(`\n[pkg-age:${PHASE}] BLOCKED. ${violations.length} package(s) published less than ${MIN_AGE_DAYS} days ago:\n`);
    violations.sort((a, b) => a.ageDays - b.ageDays);
    for (const v of violations) {
        const age = v.ageDays < 1
            ? `${Math.round(v.ageDays * 24)}h`
            : `${v.ageDays.toFixed(1)}d`;
        console.error(`  - ${v.name}@${v.version}  (published ${age} ago, ${v.publishedAt})`);
    }
    console.error(`\nPin to an older version, wait it out, or bypass with: ${SKIP_ENV}=1 <install command>\n`);
    process.exit(1);
}

console.log(`[pkg-age:${PHASE}] OK — all ${pkgs.size} package(s) meet the ${MIN_AGE_DAYS}-day age floor.`);

function parseLockfile(file) {
    const full = path.join(cwd, file);
    const raw = fs.readFileSync(full, "utf8");
    const out = new Map();

    if (file === "package-lock.json") {
        const data = JSON.parse(raw);
        for (const [pkgPath, info] of Object.entries(data.packages || {})) {
            if (!pkgPath) continue;
            const m = pkgPath.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/);
            if (m && info && info.version && !info.link) {
                out.set(m[1], info.version);
            }
        }
        return out;
    }

    if (file === "bun.lock") {
        // bun.lock is JSONC with trailing commas. each package entry looks like
        //   "<name>": ["<name>@<version>", ...]
        // pull entries with a regex so we don't need a JSONC parser.
        const re = /^\s*"([^"]+)":\s*\[\s*"([^"]+)@([^"\s]+)"/gm;
        let m;
        while ((m = re.exec(raw)) !== null) {
            out.set(m[2], m[3]);
        }
        return out;
    }

    if (file === "bun.lockb") {
        // binary lockfile — can't parse without bun. let the bun.lock parser handle it,
        // or fall through silently and let other lockfiles cover.
        throw new Error("bun.lockb is binary; run `bun install --save-text-lockfile` to emit bun.lock");
    }

    if (file === "pnpm-lock.yaml") {
        // minimal yaml-ish: lines like "/foo/1.2.3:" or "/@scope/foo/1.2.3:"
        const re = /^\s+(\/(?:@[^/]+\/)?[^/]+)\/([^:\s]+):/gm;
        let m;
        while ((m = re.exec(raw)) !== null) {
            out.set(m[1].slice(1), m[2]);
        }
        return out;
    }

    if (file === "yarn.lock") {
        // yarn v1: entries like '"@scope/name@^1.0.0":\n  version "1.0.5"'
        const re = /^"?((?:@[^/]+\/)?[^@\s"]+)@[^"]*"?:\s*\n(?:\s+[^\n]+\n)*?\s+version\s+"([^"]+)"/gm;
        let m;
        while ((m = re.exec(raw)) !== null) {
            out.set(m[1], m[2]);
        }
        return out;
    }

    throw new Error(`no parser for ${file}`);
}
