#!/usr/bin/env node
// Static export for S3 + CloudFront.
//
// The dashboard is a client-side app: it talks to the backend over a
// WebSocket and draws tiles from our own proxy, so nothing needs a server at
// request time. The only server routes are placeholder-audio fallbacks, and
// every real clip is already a static file under public/voice, so dropping
// them from the export costs a generic placeholder for a clip key that does
// not exist — which is better surfaced than quietly substituted.
//
// `next build` refuses to export a route handler at all, so those two routes
// are moved aside for the build and put back afterwards, including on
// failure and on Ctrl-C. Local dev keeps them.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stash = join(root, ".static-export-stash");

/** Route handlers that cannot exist in a static export. */
const SERVER_ROUTES = ["src/app/voice", "src/app/api"];

const moved = [];

function stashRoutes() {
  mkdirSync(stash, { recursive: true });
  for (const rel of SERVER_ROUTES) {
    const from = join(root, rel);
    if (!existsSync(from)) continue;
    const to = join(stash, rel.replace(/[\\/]/g, "__"));
    renameSync(from, to);
    moved.push([to, from]);
  }
}

function restoreRoutes() {
  while (moved.length) {
    const [from, to] = moved.pop();
    try {
      mkdirSync(dirname(to), { recursive: true });
      renameSync(from, to);
    } catch (e) {
      console.error(`could not restore ${to}: ${e.message}`);
    }
  }
  try {
    rmSync(stash, { recursive: true, force: true });
  } catch {
    // Leaving an empty stash directory behind is harmless.
  }
}

// Restore on any exit path, so an interrupted build never leaves the repo
// missing source files.
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    restoreRoutes();
    process.exit(130);
  });
}

let code = 0;
try {
  stashRoutes();
  execFileSync("npx", ["next", "build"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, STATIC_EXPORT: "1" },
  });
} catch {
  code = 1;
} finally {
  restoreRoutes();
}

if (code === 0) {
  console.log("\nStatic export written to out/");
}
process.exit(code);
