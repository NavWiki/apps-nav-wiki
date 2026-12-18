/**
 * Builds data/catalog.json for the NavWiki webhook.
 * Runs standalone: no website code, no npm workspaces, no database.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { apiBudgetLimit, apiBudgetUsed } from "../lib/budget";
import { discoverPlatform, getIcon, getInstallCommands, getLatestRelease, getScreenshots, pickAsset, pmap, type App, type Download } from "../lib/github";
import { reposBatch } from "../lib/graphql";
import { PLATFORM_ORDER, type PlatformId } from "../lib/platforms";
import { resolveScenario } from "../lib/scenarios";

async function main() {
  if (!process.env.GITHUB_TOKEN && !process.env.GITHUB_APP_ID) console.warn("⚠ No GITHUB_TOKEN / GitHub App: expect rate-limit failures.");
  const t0 = Date.now();
  const scenario = resolveScenario();
  console.log(`scenario ${scenario.id}: ${scenario.label} (sort=${scenario.sort}, platforms=${scenario.platforms.join(",")})`);

  const apps = new Map<string, App>();
  const web = new Set<string>();
  for (const id of scenario.platforms) {
    const found = await discoverPlatform(id, {
      pages: scenario.pages,
      sort: scenario.sort,
      minStars: scenario.minStars,
      maxStars: scenario.maxStars,
      pushedDays: scenario.pushedDays,
      topics: scenario.topics?.[id],
    });
    console.log(`discover ${id.padEnd(8)} ${found.length} repos`);
    for (const a of found) {
      if (!apps.has(a.fullName)) apps.set(a.fullName, a);
      if (id === "web") web.add(a.fullName);
    }
    if (apps.size >= scenario.maxRepos) {
      console.log(`  candidate cap ${scenario.maxRepos} reached; skipping the remaining platforms`);
      break;
    }
  }

  const candidates = [...apps.values()].slice(0, scenario.maxRepos);
  console.log(`checking releases for ${candidates.length} repos (GraphQL, 25 repos/request)…`);
  const batch = await reposBatch(candidates.map((a) => a.fullName));
  console.log(`  graphql returned ${batch.size}/${candidates.length}`);
  let done = 0;
  const out = await pmap(candidates, 8, async (a): Promise<App | null> => {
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
    if (++done % 100 === 0) console.log(`  ${done}/${candidates.length}`);
    if (!Object.keys(downloads).length) return null;
    const icon = await getIcon(a.owner, a.name, true);
    const installs = await getInstallCommands(a.owner, a.name); // README via raw.githubusercontent.com
    const screenshots = await getScreenshots(a.owner, a.name, icon);
    return { ...a, version: rel?.tag, downloads, icon, ...(installs.length ? { installs } : {}), ...(screenshots.length ? { screenshots } : {}) };
  });

  const rank = (a: App, b: App) => scenario.sort === "forks" ? b.forks - a.forks
    : scenario.sort === "updated" ? (Date.parse(b.pushedAt) || 0) - (Date.parse(a.pushedAt) || 0)
      : b.stars - a.stars;
  const list = out.filter((a): a is App => a !== null).sort(rank);
  const count = (id: PlatformId) => list.filter((a) => a.downloads?.[id]).length;
  console.log(`with icon: ${list.filter((a) => a.icon).length}/${list.length}`);
  console.log("apps per platform:", Object.fromEntries(PLATFORM_ORDER.map((id) => [id, count(id)])));

  if (list.length < scenario.minApps) {
    console.error(`✗ Only ${list.length} apps (< ${scenario.minApps}); keeping the previous catalog.`);
    process.exit(1);
  }

  const generatedAt = new Date().toISOString();
  mkdirSync("data", { recursive: true });
  writeFileSync("data/catalog.json", JSON.stringify({ generatedAt, apps: list }));
  console.log(`✓ wrote data/catalog.json: ${list.length} apps in ${Math.round((Date.now() - t0) / 1000)}s`);
  console.log(`API budget: ${apiBudgetUsed()}/${apiBudgetLimit()}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
