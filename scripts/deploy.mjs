// Deploys the built `dist/` to the Bunny CDN storage zone `sarp-landing` over
// the Storage HTTP API, then purges the pull-zone cache (if a key is present).
//
// Run with:  npm run deploy   (loads .env if present; in CI the same variables
//                              come from GitHub Actions secrets)
//
// Order matters for an automated pipeline: files are uploaded FIRST (overwrite
// in place), every asset before the HTML pages that reference it, and only then
// are the objects that no longer exist in dist/ deleted, so the site is never
// empty or half-built while deploying. Hashed files are never deleted
// (_astro/ and tienda-app/assets/): a page cached or opened before the deploy
// still loads its stylesheet and the store's chunks (the PayNow overlay, the
// result page) later.
//
// Required env:
//   STORAGE_ZONE_REGION_ENDPOINT  e.g. https://br.storage.bunnycdn.com/sarp-landing
//   STORAGE_ZONE_PASSWORD         read-write storage zone access key
// Optional env (needed for the automatic cache purge):
//   BUNNY_API_KEY                 account-level API key (Bunny dashboard > Account > API)
//   BUNNY_PULLZONE_ID             numeric id of the `sarp-landing` pull zone
//   DEPLOY_DRY_RUN=1              only list what would be uploaded / deleted
//
// Never logs secret values: both keys are checked before any request (a value
// with spaces or control characters makes fetch reject the header with an error
// that quotes it) and a failed request is logged with a fixed text, its HTTP
// status or its error code, never with the exception's message or the server's
// reason phrase. The storage key only goes to a Bunny storage host
// (STORAGE_HOST) and the zone `sarp-landing`, and no request follows a redirect
// (fetch would resend the AccessKey header to wherever it points). Without the purge key, uploads still succeed and the
// script warns you to purge manually in the Bunny dashboard; in CI (CI=true, as
// GitHub Actions sets it) a missing key fails the job. A purge that Bunny
// rejects always fails it: the CDN would keep serving the old pages.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const CONCURRENCY = 8;
const DRY_RUN = process.env.DEPLOY_DRY_RUN === "1";

const endpoint = process.env.STORAGE_ZONE_REGION_ENDPOINT;
const accessKey = process.env.STORAGE_ZONE_PASSWORD;

if (!endpoint || !accessKey) {
  console.error(
    "[deploy] Missing STORAGE_ZONE_REGION_ENDPOINT or STORAGE_ZONE_PASSWORD (from .env locally, from Actions secrets in CI).",
  );
  process.exit(1);
}

// Keys travel in request headers: printable ASCII without spaces only.
const CREDENTIAL = /^[\x21-\x7e]+$/;

if (!CREDENTIAL.test(accessKey)) {
  console.error(
    "[deploy] STORAGE_ZONE_PASSWORD contains spaces, line breaks or other characters a key cannot have: check the secret.",
  );
  process.exit(1);
}

// The purge keys are optional, but if present they are checked now, before
// anything is uploaded: a bad secret should not leave a deploy without a purge.
const purgeApiKey = process.env.BUNNY_API_KEY;
const purgeZoneId = process.env.BUNNY_PULLZONE_ID;
if (
  (purgeApiKey && !CREDENTIAL.test(purgeApiKey)) ||
  (purgeZoneId && !/^\d+$/.test(purgeZoneId))
) {
  console.error(
    "[deploy] BUNNY_API_KEY contains spaces, line breaks or other characters a key cannot have, or BUNNY_PULLZONE_ID is not a number: check the secrets.",
  );
  process.exit(1);
}

// Bunny's storage endpoints: storage.bunnycdn.com (Falkenstein) or a region
// prefix (br., ny., la., uk., sg., se., jh., syd. …). The key is read-write:
// it is sent to no other host.
const STORAGE_HOST = /^(?:[a-z]{2,3}\.)?storage\.bunnycdn\.com$/;
const STORAGE_ZONE = "sarp-landing";

let endpointUrl = null;
try {
  endpointUrl = new URL(endpoint);
} catch {
  // reported below
}
if (
  !endpointUrl ||
  // The whole text, before URL normalization (which drops surrounding spaces, ":443" and more): only a scheme, a
  // host and one path segment
  !/^https:\/\/[a-z0-9.-]+\/[a-z0-9-]+\/?$/.test(endpoint) ||
  /[?#]/.test(endpoint) ||
  endpointUrl.protocol !== "https:" ||
  endpointUrl.username ||
  endpointUrl.password ||
  endpointUrl.port ||
  // An explicit port, even the default one (URL drops ":443", so it is read from the text)
  /^[a-z][a-z0-9+.-]*:\/\/[^/]*:/i.test(endpoint) ||
  !STORAGE_HOST.test(endpointUrl.hostname) ||
  endpointUrl.pathname.replace(/\/+$/, "") !== `/${STORAGE_ZONE}`
) {
  console.error(
    `[deploy] STORAGE_ZONE_REGION_ENDPOINT must be https://<region>.storage.bunnycdn.com/${STORAGE_ZONE}, with nothing else.`,
  );
  process.exit(1);
}

// Base for per-file PUTs, built from the validated parts (no trailing slash)
const storageBase = `${endpointUrl.origin}/${STORAGE_ZONE}`;

// URL of a zone path ("a/b.js", or "a/" for a folder): every segment is encoded, so a name with "#", "?", "%" or a
// space is sent as that name and never read as a fragment, a query or another path
const objectUrl = (path) =>
  `${storageBase}/${path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")}`;

// A name Bunny lists that this script can name back safely: no separators, no "." or "..", no control characters.
// Anything else is never recursed into nor deleted (it is not one of ours).
const isSafeObjectName = (name) =>
  typeof name === "string" &&
  name.length > 0 &&
  name !== "." &&
  name !== ".." &&
  !/[\/\\\u0000-\u001f\u007f]/.test(name);

/** An error whose message this script wrote (safe to print). */
class DeployError extends Error {}

/** What to print for any error: our own text, or a fixed one plus its code. */
function describeError(err) {
  if (err instanceof DeployError) return err.message;
  const code = err?.cause?.code ?? err?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code)
    ? `unexpected error (${code})`
    : "unexpected error";
}

/** fetch() whose own failures (network, bad header) never carry their message. */
async function request(url, init, what) {
  try {
    // A redirect is a failure: fetch would follow it with the AccessKey header
    return await fetch(url, { ...init, redirect: "error" });
  } catch (err) {
    throw new DeployError(`${what}: request failed, ${describeError(err)}`);
  }
}

const CONTENT_TYPES = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  ico: "image/x-icon",
  txt: "text/plain; charset=utf-8",
  webmanifest: "application/manifest+json",
  woff2: "font/woff2",
};

async function listFiles(dir, base = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = `${dir}${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(`${full}/`, base)));
    } else {
      files.push(full);
    }
  }
  return files;
}

/** dist-relative key with forward slashes (Windows uses backslashes). */
const relKey = (absPath) => absPath.slice(DIST.length).replace(/\\/g, "/");

async function uploadFile(absPath) {
  const rel = relKey(absPath);
  if (DRY_RUN) return rel;
  const ext = rel.split(".").pop()?.toLowerCase() ?? "";
  const body = await readFile(absPath);
  const res = await request(
    objectUrl(rel),
    {
      method: "PUT",
      headers: {
        AccessKey: accessKey,
        "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream",
      },
      body,
    },
    `upload ${rel}`,
  );
  if (res.status !== 201 && res.status !== 200) {
    throw new DeployError(`upload ${rel}: HTTP ${res.status}`);
  }
  return rel;
}

// Lists the objects directly under a storage-zone path (relative to the zone
// root, e.g. "" or "images/"). Returns the raw Bunny objects.
async function listZone(relDir = "") {
  const res = await request(
    objectUrl(relDir),
    { headers: { AccessKey: accessKey } },
    `list ${relDir || "/"}`,
  );
  if (res.status === 404) return [];
  if (!res.ok) {
    throw new DeployError(`list ${relDir || "/"}: HTTP ${res.status}`);
  }
  try {
    return await res.json();
  } catch {
    throw new DeployError(`list ${relDir || "/"}: the response is not a listing`);
  }
}

/**
 * Every file key currently in the zone, plus every directory key ("a/b/"), and the directories that hold an object this
 * script skipped (`kept`): deleting a directory in Bunny deletes everything under it, so those are never cleaned up.
 */
async function listZoneRecursive(relDir = "", files = [], dirs = [], kept = new Set()) {
  const listing = await listZone(relDir);
  if (!Array.isArray(listing)) {
    throw new DeployError(`list ${relDir || "/"}: the response is not a listing`);
  }
  for (const obj of listing) {
    if (!isSafeObjectName(obj?.ObjectName)) {
      console.warn(`[deploy] ⚠ Skipping an object with an unexpected name under ${relDir || "/"} (left untouched).`);
      const parts = relDir.split("/").slice(0, -1);
      parts.forEach((_, i) => kept.add(parts.slice(0, i + 1).join("/") + "/"));
      continue;
    }
    const path = `${relDir}${obj.ObjectName}${obj.IsDirectory ? "/" : ""}`;
    if (obj.IsDirectory) {
      dirs.push(path);
      await listZoneRecursive(path, files, dirs, kept);
    } else {
      files.push(path);
    }
  }
  return { files, dirs, kept };
}

async function deleteObject(path) {
  if (DRY_RUN) return path;
  const res = await request(
    objectUrl(path),
    { method: "DELETE", headers: { AccessKey: accessKey } },
    `delete ${path}`,
  );
  if (!res.ok && res.status !== 404) {
    throw new DeployError(`delete ${path}: HTTP ${res.status}`);
  }
  return path;
}

async function runPool(items, worker) {
  let i = 0;
  let ok = 0;
  const failures = [];
  async function next() {
    while (i < items.length) {
      const idx = i++;
      try {
        await worker(items[idx]);
        ok++;
      } catch (err) {
        failures.push(describeError(err));
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, next));
  return { ok, failures };
}

// True when the cache was purged (or there was nothing to purge in a dry run).
async function purgeCache() {
  // Both were checked at startup (shape only; empty = not configured).
  const apiKey = purgeApiKey;
  const pullZoneId = purgeZoneId;
  if (DRY_RUN) {
    console.log(
      apiKey && pullZoneId
        ? "[deploy] (dry run) would purge the pull-zone cache."
        : "[deploy] (dry run) the cache purge would be skipped: BUNNY_API_KEY and BUNNY_PULLZONE_ID are not set (a real deploy in CI would fail).",
    );
    return true;
  }
  if (!apiKey || !pullZoneId) {
    const log = process.env.CI === "true" ? console.error : console.warn;
    log(
      "\n[deploy] ⚠ Cache purge SKIPPED — set BUNNY_API_KEY and BUNNY_PULLZONE_ID to enable it.",
    );
    log(
      "[deploy]   Files were uploaded, but the CDN will keep serving the cached version until you purge manually in the Bunny dashboard.",
    );
    return process.env.CI !== "true";
  }
  let res;
  try {
    res = await request(
      `https://api.bunny.net/pullzone/${pullZoneId}/purgeCache`,
      { method: "POST", headers: { AccessKey: apiKey } },
      "purge",
    );
  } catch (err) {
    console.error(`[deploy] ✖ Cache purge failed: ${describeError(err)}`);
    return false;
  }
  if (!res.ok) {
    console.error(`[deploy] ✖ Cache purge failed: HTTP ${res.status}`);
    return false;
  }
  console.log("[deploy] ✓ Cache purged.");
  return true;
}

async function main() {
  let files;
  try {
    files = await listFiles(DIST);
  } catch {
    console.error("[deploy] dist/ not found. Run `npm run build` first.");
    process.exit(1);
  }
  if (files.length === 0) {
    console.error("[deploy] dist/ is empty. Run `npm run build` first.");
    process.exit(1);
  }
  if (DRY_RUN) console.log("[deploy] DRY RUN — nothing will be written.");

  // 1) Snapshot what the zone holds now (to delete the stale part afterwards).
  let zone;
  try {
    zone = await listZoneRecursive();
  } catch (err) {
    console.error(`[deploy] ✖ Could not list the storage zone: ${describeError(err)}`);
    process.exit(1);
  }

  // 2) Upload everything (overwrites in place; the site stays online): assets
  //    first, then the HTML pages, so no page goes live pointing at a file that
  //    isn't there yet.
  console.log(
    DRY_RUN
      ? `[deploy] (dry run) would upload ${files.length} files to the storage zone.`
      : `[deploy] Uploading ${files.length} files to the storage zone…`,
  );
  const isHtml = (file) => relKey(file).toLowerCase().endsWith(".html");
  const assets = await runPool(files.filter((f) => !isHtml(f)), uploadFile);
  const pages = assets.failures.length
    ? { ok: 0, failures: [] }
    : await runPool(files.filter(isHtml), uploadFile);
  const ok = assets.ok + pages.ok;
  const failures = [...assets.failures, ...pages.failures];
  if (!DRY_RUN) console.log(`[deploy] Uploaded ${ok}/${files.length} files.`);
  if (failures.length) {
    console.error(`[deploy] ${failures.length} upload(s) failed:`);
    failures.forEach((f) => console.error("  - " + f));
    console.error("[deploy]   Skipping the cleanup so nothing is removed on a partial deploy.");
    process.exit(1);
  }

  // 3) Remove what is no longer built (old hashed assets, deleted pages…),
  //    then any directory left empty (deepest first).
  const wanted = new Set(files.map(relKey));
  // Hashed files stay: a page cached by the CDN or open in a browser still
  // points at the previous ones until it is reloaded.
  const KEEP_PREFIXES = ["_astro/", "tienda-app/assets/"];
  const stale = zone.files.filter(
    (f) => !wanted.has(f) && !KEEP_PREFIXES.some((p) => f.startsWith(p)),
  );
  const wantedDirs = new Set(
    [...wanted].flatMap((f) => {
      const parts = f.split("/").slice(0, -1);
      return parts.map((_, i) => parts.slice(0, i + 1).join("/") + "/");
    }),
  );
  const staleDirs = zone.dirs
    .filter(
      (d) =>
        !wantedDirs.has(d) &&
        // A directory holding a skipped object: deleting it would delete that object too
        !zone.kept.has(d) &&
        !KEEP_PREFIXES.some((p) => d.startsWith(p) || p.startsWith(d)),
    )
    .sort((a, b) => b.length - a.length);
  if (stale.length || staleDirs.length) {
    console.log(
      `[deploy] ${DRY_RUN ? "(dry run) would remove" : "Removing"} ${stale.length} stale file(s) and ${staleDirs.length} empty folder(s)…`,
    );
    if (DRY_RUN) [...stale, ...staleDirs].forEach((p) => console.log("  - " + p));
    const del = await runPool(stale, deleteObject);
    for (const d of staleDirs) {
      try {
        await deleteObject(d);
      } catch (err) {
        del.failures.push(describeError(err));
      }
    }
    if (del.failures.length) {
      console.warn(`[deploy] ⚠ ${del.failures.length} deletion(s) failed (site is still complete):`);
      del.failures.forEach((f) => console.warn("  - " + f));
    }
  } else {
    console.log("[deploy] Nothing stale to remove.");
  }

  if (!(await purgeCache())) {
    console.error("[deploy] ✖ Deployed, but the CDN cache was not purged: purge it in the Bunny dashboard.");
    process.exit(1);
  }
  console.log("[deploy] Done.");
}

main();
