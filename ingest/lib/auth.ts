import { createSign } from "node:crypto";

/**
 * GitHub credentials, in order of preference:
 *  1. GitHub App (GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY + GITHUB_APP_INSTALLATION_ID): 5,000–12,500 req/h, no personal token.
 *  2. Personal access token (GITHUB_TOKEN): 5,000 req/h.
 *  3. Nothing: 60 req/h.
 */
let cached: { token: string; exp: number } | null = null;

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");

function appJwt(id: string, key: string): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64(JSON.stringify({ iat: now - 30, exp: now + 540, iss: id }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(key);
  return `${head}.${body}.${b64(sig)}`;
}

export async function githubToken(): Promise<string | undefined> {
  const { GITHUB_APP_ID: id, GITHUB_APP_INSTALLATION_ID: inst, GITHUB_APP_PRIVATE_KEY: rawKey } = process.env;
  if (id && inst && rawKey) {
    if (cached && cached.exp - Date.now() > 120_000) return cached.token;
    try {
      const key = rawKey.includes("BEGIN") ? rawKey.replace(/\\n/g, "\n") : Buffer.from(rawKey, "base64").toString("utf8");
      const res = await fetch(`https://api.github.com/app/installations/${inst}/access_tokens`, {
        method: "POST",
        headers: { Authorization: `Bearer ${appJwt(id, key)}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
        cache: "no-store",
      });
      if (res.ok) {
        const j = (await res.json()) as { token: string; expires_at: string };
        cached = { token: j.token, exp: Date.parse(j.expires_at) };
        return cached.token;
      }
    } catch {
      /* fall through to the personal token */
    }
  }
  return process.env.GITHUB_TOKEN || undefined;
}
