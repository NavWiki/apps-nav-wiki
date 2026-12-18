/**
 * Sends the freshly built catalog to the running site. The webhook upserts into SQLite, so the site
 * picks up the change without a rebuild or container restart.
 */
import { readFileSync } from "node:fs";

async function main() {
  const url = process.env.CATALOG_WEBHOOK_URL;
  if (!url) {
    console.log("CATALOG_WEBHOOK_URL is not set; skipping notification.");
    return;
  }
  const secret = process.env.CATALOG_WEBHOOK_SECRET;
  if (!secret) throw new Error("CATALOG_WEBHOOK_SECRET is required when CATALOG_WEBHOOK_URL is set");

  const body = readFileSync("data/catalog.json", "utf8");
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Webhook-Secret": secret,
    },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`webhook ${res.status}: ${text.slice(0, 500)}`);
  console.log(`✓ notified ${url}: ${text.slice(0, 500)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
