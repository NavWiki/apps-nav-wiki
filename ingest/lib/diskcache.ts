import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Entry { etag?: string; at: number; body: string }

/** Survives restarts (project .cache/, or the OS temp dir on read-only hosts). Failures are silent: it is only a cache. */
const dirs = [join(process.cwd(), ".cache", "github"), join(tmpdir(), "navwiki-github")];
let dir: string | null = null;

function ensure(): string | null {
  if (dir) return dir;
  for (const d of dirs) {
    try {
      mkdirSync(d, { recursive: true });
      dir = d;
      return d;
    } catch { /* try next */ }
  }
  return null;
}

const file = (key: string) => {
  const d = ensure();
  return d ? join(d, createHash("sha1").update(key).digest("hex") + ".json") : null;
};

export function cacheGet(key: string): Entry | null {
  try {
    const f = file(key);
    return f ? (JSON.parse(readFileSync(f, "utf8")) as Entry) : null;
  } catch {
    return null;
  }
}

export function cacheSet(key: string, e: Entry): void {
  try {
    const f = file(key);
    if (f) writeFileSync(f, JSON.stringify(e));
  } catch { /* ignore */ }
}
