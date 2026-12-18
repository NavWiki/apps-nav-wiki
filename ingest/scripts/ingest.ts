/**
 * Builds data/catalog.json for the NavWiki webhook.
 * Runs standalone: no website code, no npm workspaces, no database.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { discoverPlatform, getIcon, getInstallCommands, getLatestRelease, getScreenshots, pickAsset, pmap, type App, type Download } from "../lib/github";
import { reposBatch } from "../lib/graphql";
import { PLATFORM_ORDER, type PlatformId } from "../lib/platforms";

const MIN_APPS = 50; // refuse to send a rate-limited, near-empty catalog

async function main() {
  if (!process.env.GITHUB_TOKEN && !process.env.GITHUB_APP_ID) console.warn("⚠ No GITHUB_TOKEN / GitHub App: expect rate-limit failures.");
  const t0 = Date.now();

  const apps = new Map<string, App>();
  const web = new Set<string>();
  for (const id of PLATFORM_ORDER) {
    const found = await discoverPlatform(id, 2);
    console.log(`discover ${id.padEnd(8)} ${found.length} repos`);
    for (const a of found) {
      if (!apps.has(a.fullName)) apps.set(a.fullName, a);
      if (id === "web") web.add(a.fullName);
    }
  }

  console.log(`checking releases for ${apps.size} repos (GraphQL, 25 repos/request)…`);
  const batch = await reposBatch([...apps.keys()]);
  console.log(`  graphql returned ${batch.size}/${apps.size}`);
  let done = 0;
  const out = await pmap([...apps.values()], 8, async (a): Promise<App | null> => {
    const downloads: Partial<Record<PlatformId, Download>> = {};
    const hit = batch.get(a.fullName.toLowerCase());
    const rel = hit ? hit.release : await getLatestRelease(a.owner, a.name); // REST only for repos GraphQL could not return
    if (rel) {
      for (const id of PLATFORM_ORDER) {
        if (id === "web") continue;
        const asset = pickAsset(rel.assets, id);
        if (asset) downloads[id] = { url: asset.url, name: asset.name, size: asset.size, file: true };
      }
    }
    // Web = self-hosted/web apps only. A repo that ships real installers (APK, EXE…) belongs to those platforms.
    if (web.has(a.fullName) && !Object.keys(downloads).length) {
      downloads.web = { url: a.homepage || a.url, name: a.homepage ? "Website" : "Source", size: 0, file: false };
    }
    if (++done % 100 === 0) console.log(`  ${done}/${apps.size}`);
    if (!Object.keys(downloads).length) return null;
    const icon = await getIcon(a.owner, a.name, true);
    const installs = await getInstallCommands(a.owner, a.name); // README via raw.githubusercontent.com
    const screenshots = await getScreenshots(a.owner, a.name, icon);
    return { ...a, version: rel?.tag, downloads, icon, ...(installs.length ? { installs } : {}), ...(screenshots.length ? { screenshots } : {}) };
  });

  const list = out.filter((a): a is App => a !== null).sort((a, b) => b.stars - a.stars);
  const count = (id: PlatformId) => list.filter((a) => a.downloads?.[id]).length;
  console.log(`with icon: ${list.filter((a) => a.icon).length}/${list.length}`);
  console.log("apps per platform:", Object.fromEntries(PLATFORM_ORDER.map((id) => [id, count(id)])));

  if (list.length < MIN_APPS) {
    console.error(`✗ Only ${list.length} apps (< ${MIN_APPS}); keeping the previous catalog.`);
    process.exit(1);
  }

  const generatedAt = new Date().toISOString();
  mkdirSync("data", { recursive: true });
  writeFileSync("data/catalog.json", JSON.stringify({ generatedAt, apps: list }));
  console.log(`✓ wrote data/catalog.json: ${list.length} apps in ${Math.round((Date.now() - t0) / 1000)}s`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
