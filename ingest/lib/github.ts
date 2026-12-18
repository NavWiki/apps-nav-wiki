import type { App, Download } from "./types";
export type { App, Download };
import { CONFIG_FILES, configPackage, playPackage, playUrl } from "./playstore";
import type { CategoryId } from "./categories";
import { githubToken } from "./auth";
import { cacheGet, cacheSet } from "./diskcache";
import { apiBudgetLeft, spendApi } from "./budget";
import { PLATFORMS, type PlatformId, platformsFromAssets } from "./platforms";
import { scenarioQuery, type SortMode } from "./scenarios";

const API = "https://api.github.com";

export interface Asset {
  name: string;
  size: number;
  url: string;
  downloads: number;
  platforms: PlatformId[];
  /** GitHub's SHA-256 of the file, hex (absent on old uploads) */
  sha256?: string;
}

export interface Release {
  tag: string;
  name: string;
  body: string;
  publishedAt: string;
  prerelease?: boolean;
  assets: Asset[];
}

/** "sha256:ab12…" → "ab12…" */
export const sha256Of = (digest: unknown): string | undefined => (typeof digest === "string" ? digest.match(/^sha256:([0-9a-f]{64})$/i)?.[1].toLowerCase() : undefined);

/** status 404 = really missing; 403/429 = rate limited (temporary). */
export class GhError extends Error {
  constructor(public status: number, path: string) {
    super(`GitHub ${status} for ${path}`);
  }
  get missing() { return this.status === 404; }
}

/**
 * GitHub REST call, for the ingest and scan scripts. The website takes its data from the catalog and
 * ecosyste.ms (lib/repo.ts); its few calls here are anonymous, so they spend nobody's token allowance.
 *
 * Has a persistent cache:
 *  - fresh entry (< revalidate seconds): no request at all
 *  - stale entry: conditional request (If-None-Match); a 304 is free and does not count against the rate limit
 *  - rate limited / GitHub down: serve the stale copy instead of failing
 */
async function gh<T>(path: string, revalidate = 3600, anonymous = false): Promise<T> {
  const hit = cacheGet(path);
  if (hit && Date.now() - hit.at < revalidate * 1000) return JSON.parse(hit.body) as T;
  spendApi();
  const token = anonymous ? undefined : await githubToken();
  let res: Response;
  try {
    res = await fetch(API + path, {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(hit?.etag ? { "If-None-Match": hit.etag } : {}),
      },
      cache: "no-store",
    });
  } catch (e) {
    if (hit) return JSON.parse(hit.body) as T;
    throw e;
  }
  if (res.status === 304 && hit) {
    cacheSet(path, { ...hit, at: Date.now() });
    return JSON.parse(hit.body) as T;
  }
  if (!res.ok) {
    if (hit && res.status !== 404) return JSON.parse(hit.body) as T; // stale-if-error
    throw new GhError(res.status, path);
  }
  const body = await res.text();
  cacheSet(path, { etag: res.headers.get("etag") ?? undefined, at: Date.now(), body });
  return JSON.parse(body) as T;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toApp(r: any): App {
  return {
    owner: r.owner.login,
    name: r.name,
    fullName: r.full_name,
    description: r.description ?? "",
    stars: r.stargazers_count,
    forks: r.forks_count,
    license: r.license?.spdx_id && r.license.spdx_id !== "NOASSERTION" ? r.license.spdx_id : "",
    topics: r.topics ?? [],
    avatar: r.owner.avatar_url,
    language: r.language,
    homepage: r.homepage || null,
    url: r.html_url,
    pushedAt: r.pushed_at,
  };
}

/** Free/open-source only: must have an identifiable license. */
const isOpen = (a: App) => a.license !== "";

export async function pmap<T, R>(items: T[], limit: number, fn: (t: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

async function search(q: string, perPage: number, page = 1, licensedOnly = true, sort: SortMode = "stars"): Promise<App[]> {
  const data = await gh<{ items: unknown[] }>(
    `/search/repositories?q=${encodeURIComponent(q)}&sort=${sort}&order=desc&per_page=${perPage}&page=${page}`,
  );
  const apps = data.items.map(toApp);
  return licensedOnly ? apps.filter(isOpen) : apps;
}

const JUNK = /(source|src|debug|sha\d*|checksum|\.sig|\.asc|\.sbom|\.blockmap|\.yml|\.txt|\.json)/i;

/** Best release file for a platform (skips checksums, sources, debug builds). */
export function pickAsset(assets: Asset[], id: PlatformId): Asset | undefined {
  const re = PLATFORMS[id].asset;
  return assets.find((a) => re.test(a.name) && !JUNK.test(a.name));
}

export interface DiscoveryOptions extends Pick<ScenarioFields, "minStars" | "maxStars" | "pushedDays"> {
  pages?: number;
  sort?: SortMode;
  topics?: string[];
}
type ScenarioFields = {
  minStars?: number;
  maxStars?: number;
  pushedDays?: number;
};

/** Candidate repos for a platform: `pages` x 100 results per topic, using the selected scenario's query. */
export async function discoverPlatform(id: PlatformId, options: DiscoveryOptions = {}): Promise<App[]> {
  const p = PLATFORMS[id];
  const pages = options.pages ?? 2;
  const topics = options.topics?.length ? options.topics : p.topics;
  const jobs = topics.flatMap((t) => Array.from({ length: pages }, (_, k) => ({ t, page: k + 1 })));
  const lists: App[][] = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const now = new Date();
  for (const j of jobs) {
    // Stop before the hard budget: discovery is cheap, but the later icon/release work is not.
    if (apiBudgetLeft() < 5) {
      console.warn(`  API budget nearly exhausted; stopping ${id} discovery`);
      break;
    }
    // sequential + spaced: the search API allows ~30 requests/minute
    let got: App[] | null = null;
    for (let attempt = 1; attempt <= 3 && !got; attempt++) {
      try {
        const q = scenarioQuery(options, id, j.t, now);
        got = await search(q, 100, j.page, true, options.sort ?? "stars");
      } catch (e) {
        console.warn(`  search ${id}/${j.t} p${j.page} failed (try ${attempt}): ${(e as Error).message}`);
        if (apiBudgetLeft() < 5) break;
        await sleep(20_000);
      }
    }
    lists.push(got ?? []);
    await sleep(2500);
  }
  const seen = new Set<string>();
  return lists.flat().filter((a) => (seen.has(a.fullName) ? false : seen.add(a.fullName)));
}

export interface Developer {
  login: string;
  name: string;
  avatar: string;
  type: string; // "User" | "Organization"
  bio: string;
  url: string;
  followers: number;
  publicRepos: number;
  blog: string;
}

export async function getLatestRelease(owner: string, repo: string, revalidate = 3600, anonymous = false): Promise<Release | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await gh<any>(`/repos/${owner}/${repo}/releases/latest`, revalidate, anonymous);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const assets: Asset[] = (r.assets ?? []).map((a: any) => ({
      name: a.name,
      size: a.size,
      url: a.browser_download_url,
      downloads: a.download_count,
      platforms: platformsFromAssets([a.name]),
      sha256: sha256Of(a.digest),
    }));
    return { tag: r.tag_name, name: r.name || r.tag_name, body: r.body ?? "", publishedAt: r.published_at, assets };
  } catch {
    return null;
  }
}

export interface RepoAdvisory {
  ghsa_id: string;
  summary: string;
  severity: string | null;
  html_url: string;
  vulnerabilities: { patched_versions: string | null }[] | null;
}

/** A repo's live star count. The catalog and ecosyste.ms can be weeks behind, so NavWiki's own button asks GitHub (one call an hour). */
export async function getStarCount(owner: string, repo: string): Promise<number> {
  const r = await gh<{ stargazers_count: number }>(`/repos/${owner}/${repo}`, 3600, true);
  return r.stargazers_count;
}

/** How often GitHub has served the APKs of each release, newest release first. */
export async function getApkDownloads(owner: string, repo: string): Promise<{ tag: string; count: number }[]> {
  const list = await gh<{ tag_name: string; assets: { name: string; download_count: number }[] }[]>(`/repos/${owner}/${repo}/releases?per_page=30`, 600, true);
  return list.map((r) => ({ tag: r.tag_name, count: r.assets.reduce((n, a) => n + (/\.apk$/i.test(a.name) ? a.download_count : 0), 0) }));
}

const ICON_RULES: { re: RegExp; score: number }[] = [
  { re: /^fastlane\/metadata\/android\/[^/]+\/images\/icon\.(png|webp|jpe?g)$/i, score: 100 },
  { re: /(^|\/)ic_launcher-web\.png$/i, score: 98 },
  { re: /(^|\/)mipmap-xxxhdpi\/ic_launcher(_round)?\.(png|webp)$/i, score: 94 },
  { re: /(^|\/)mipmap-xxhdpi\/ic_launcher(_round)?\.(png|webp)$/i, score: 92 },
  { re: /(^|\/)(Square(310x310|150x150)Logo|StoreLogo)[\w.-]*\.png$/i, score: 88 },
  { re: /(^|\/)(app[-_]?icon|icon|logo)\.(svg|png)$/i, score: 80 },
  { re: /(^|\/)[\w-]*(icon|logo)[\w-]*\.(png|svg)$/i, score: 50 },
];
const ICON_SKIP = /(node_modules|(^|\/)(examples?|samples?|manual_tests?|legacy_project|demos?|testdata|fixtures?|test_apps|[\w-]*_tests?)\/|\/tests?\/|docs?\/|screenshot|_still|favicon|banner|badge|sprite|foreground|background|monochrome|notification|tray|\/dist\/|\/build\/|\.idea|vendor|third[-_]party|contrast|lockscreen|splash|wide|dark[-_]?mode)/i;

const BADGE = /(shields\.io|badge|travis-ci|circleci|codecov|coveralls|\/(actions|workflows)\/|dev\.azure|badgen|star-history|contrib\.rocks|visitor|hits\.|wakatime|sonarcloud|snyk|gitter|discord|opencollective|buymeacoffee|ko-fi|liberapay|crowdin|weblate|readthedocs|codacy|fossa|bestpractices|pypi|npmjs|crates\.io|docs\.rs|screenshot|screen[-_]?shot|demo|preview|capture|\.gif)/i;

/** Wide promotional art by its file name: never an icon. */
const WIDE_ART = /(feature[-_ ]?graphic|banner|hero|cover|header|social|og[-_]?image|wordmark)[^/]*$/i;

/** First real image in the README (usually the project logo), skipping badges/screenshots. */
/** README text straight from raw.githubusercontent.com: these downloads do not count against the API rate limit. */
export async function fetchReadme(owner: string, repo: string): Promise<string> {
  const key = `raw:readme:${owner}/${repo}`.toLowerCase();
  const hit = cacheGet(key);
  if (hit && Date.now() - hit.at < 86_400_000) return hit.body;
  for (const file of ["README.md", "readme.md", "Readme.md", "README.markdown", "README"]) {
    try {
      const res = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${file}`, { cache: "no-store" });
      if (res.ok) {
        const body = (await res.text()).slice(0, 120_000);
        cacheSet(key, { at: Date.now(), body });
        return body;
      }
      if (res.status === 429) return hit?.body ?? "";
    } catch {
      return hit?.body ?? ""; // a failed request says nothing about the repo: do not remember it
    }
  }
  if (hit) return hit.body;
  cacheSet(key, { at: Date.now() - 82_800_000, body: "" }); // remember "no readme" for ~1h
  return "";
}

async function readmeImage(owner: string, repo: string): Promise<string | undefined> {
  const text = (await fetchReadme(owner, repo)).slice(0, 20_000);
  const re = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?[^)]*\)|<img[^>]+?src=["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let url = (m[1] || m[2] || "").trim();
    if (!url || BADGE.test(url) || WIDE_ART.test(url)) continue;
    const looksImage = /\.(png|jpe?g|svg|webp)(\?|#|$)/i.test(url) || /github\.com\/[^/]+\/[^/]+\/assets\/|githubusercontent\.com/i.test(url);
    if (!looksImage) continue;
    if (url.startsWith("//")) url = "https:" + url;
    const blob = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/i);
    if (blob) url = `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3].replace(/\?.*$/, "")}`;
    if (!/^https?:/i.test(url)) url = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${url.replace(/^\.?\/+/, "")}`;
    return url;
  }
  return undefined;
}

async function treeIcon(owner: string, repo: string): Promise<string | undefined> {
  try {
    const t = await gh<{ tree: { path: string; type: string; size?: number }[] }>(
      `/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`,
      86_400,
    );
    let best: string | undefined;
    let bestScore = 0;
    for (const f of t.tree) {
      if (f.type !== "blob" || ICON_SKIP.test(f.path)) continue;
      const size = f.size ?? 0;
      if (size < 300 || size > 2_000_000) continue;
      const rule = ICON_RULES.find((r) => r.re.test(f.path));
      if (!rule) continue;
      let score = rule.score - (f.path.split("/").length - 1) * 3;
      if (/(-(can|dev|pre|int|universal|universaldev|canary|nightly|beta|insiders?)\b|canary|nightly|beta|insider|\/dev\/|\/debug\/)/i.test(f.path)) score -= 15; // prefer the stable build's icon
      if (/scale-(200|400)/i.test(f.path)) score += 3; // sharper
      if (score > bestScore && score >= 40) {
        bestScore = score;
        best = f.path;
      }
    }
    return best
      ? `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${best.split("/").map(encodeURIComponent).join("/")}`
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The app's own icon. Default: a dedicated icon file in the repo tree (API calls, cached on disk for 24h), then the README logo.
 * deep = false: README logo only, via raw.githubusercontent.com (zero API calls), for long lists.
 */
/** Where apps usually keep their icon. */
const ICON_PATHS = [
  "fastlane/metadata/android/en-US/images/icon.png",
  "app/src/main/res/mipmap-xxxhdpi/ic_launcher.png",
  "apps/mobile/assets/images/icon.png",
  "assets/images/icon.png",
  "assets/icon.png",
  "src-tauri/icons/icon.png",
  "build/icon.png",
  "public/icon.png",
  "icon.png",
  "logo.png",
];

/** For when the file list can't be read (GitHub's anonymous API limit): asks raw.githubusercontent.com directly. */
async function knownPathIcon(owner: string, repo: string): Promise<string | undefined> {
  const urls = ICON_PATHS.map((p) => `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${p}`);
  const found = await Promise.all(urls.map((u) => fetch(u, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false)));
  return urls[found.indexOf(true)];
}

export async function getIcon(owner: string, repo: string, deep = true): Promise<string | undefined> {
  if (deep) return ((await treeIcon(owner, repo).catch(() => undefined)) ?? (await knownPathIcon(owner, repo)) ?? (await readmeImage(owner, repo)));
  return readmeImage(owner, repo);
}

/** Never throws: pages render an empty/error state instead of failing. */
export async function safe<T>(p: Promise<T>, fallback: T): Promise<T> {
  try {
    return await p;
  } catch (e) {
    console.error(e);
    return fallback;
  }
}

export interface InstallCmd { manager: string; cmd: string }

const MANAGERS: [string, RegExp][] = [
  ["npm", /^(npm|npx|pnpm|yarn|bun|bunx)\s+(i|install|add|create|dlx|exec|run|-g)?\s*\S/],
  ["pip", /^(pip3?|pipx|uv(x| tool| pip)?|python3? -m pip)\s+\S*(install|tool|run)?\s*\S/],
  ["cargo", /^cargo\s+(install|binstall|add)\s+\S/],
  ["go", /^go\s+(install|get)\s+\S/],
  ["brew", /^brew\s+(install|tap)\s+\S/],
  ["gem", /^gem\s+install\s+\S/],
  ["composer", /^composer\s+(global\s+)?(require|create-project)\s+\S/],
  ["dotnet", /^dotnet\s+tool\s+install\s+\S/],
  ["docker", /^docker\s+(pull|run|compose up)\s+\S/],
  ["winget", /^(winget|choco|scoop)\s+install\s+\S/],
  ["linux", /^(sudo\s+)?(apt(-get)?|snap|flatpak|dnf|pacman|yay|nix-env|nix profile)\s+(-S\s+|install\s+)\S/],
  ["shell", /^curl\s[^|]*\|\s*(sudo\s+)?(ba|z)?sh/],
];

/** Install commands people copy from the README (npm, pip, cargo, brew, docker…). Max 6, one per manager first. */
export async function getInstallCommands(owner: string, repo: string): Promise<InstallCmd[]> {
  try {
    const md = await fetchReadme(owner, repo);
    if (!md) return [];
    const out: InstallCmd[] = [];
    const seen = new Set<string>();
    for (const block of md.matchAll(/```[\w-]*\n([\s\S]*?)```/g)) {
      for (const raw of block[1].split("\n")) {
        const cmd = raw.replace(/^\s*[$>%]\s*/, "").trim();
        if (cmd.length < 6 || cmd.length > 160 || cmd.startsWith("#") || seen.has(cmd)) continue;
        const m = MANAGERS.find(([, re]) => re.test(cmd));
        if (!m || !/install|add|create|setup|npx|dlx|pull|run|tap|require|\|/.test(cmd)) continue;
        // only commands that name THIS project: drops dev-setup lines like `npx expo prebuild` or `docker compose up`
        const flat = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
        if (!flat(cmd).includes(flat(repo)) && !flat(cmd).includes(flat(owner))) continue;
        // `npm install`, `npm run dev`, `yarn` etc. set up a checkout of the project; they don't install a package
        if (m[0] === "npm" && (/^(npm|pnpm|yarn|bun)\s+(i|install|add|ci)?\s*$/.test(cmd) || /^(npm|pnpm|yarn|bun)\s+(run|start|dev|build|test)\b/.test(cmd) || /^(npm|pnpm|yarn|bun)\s+(i|install)\s+-[-\w]*\s*$/.test(cmd))) continue;
        if (m[0] === "pip" && /\s-r\s|requirements|\s-e\s+\./.test(cmd)) continue;
        seen.add(cmd);
        out.push({ manager: m[0], cmd });
      }
    }
    // keep variety: first command per manager, then fill
    const first = new Map<string, InstallCmd>();
    for (const c of out) if (!first.has(c.manager)) first.set(c.manager, c);
    const rest = out.filter((c) => !first.has(c.manager) || first.get(c.manager) !== c);
    return [...first.values(), ...rest].slice(0, 6);
  } catch {
    return [];
  }
}

/** HTTP status of a Play listing, or 0 if Play can't be reached. */
const playStatus = (id: string) =>
  fetch(playUrl(id), { method: "HEAD", signal: AbortSignal.timeout(3000) }).then((r) => r.status, () => 0);

/** The package name declared in the repo's own build files (via raw.githubusercontent.com: no API calls). */
async function declaredPackage(owner: string, repo: string): Promise<string | undefined> {
  const key = `raw:package:${owner}/${repo}`.toLowerCase();
  const hit = cacheGet(key);
  if (hit && Date.now() - hit.at < 86_400_000) return hit.body || undefined;
  const ids = await Promise.all(CONFIG_FILES.map((file) =>
    fetch(`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${file}`, { cache: "no-store" })
      .then(async (r) => (r.ok ? configPackage(await r.text(), owner, repo) : undefined), () => undefined),
  ));
  const id = ids.find(Boolean);
  cacheSet(key, { at: Date.now(), body: id ?? "" });
  return id;
}

/**
 * The package name of the app's Google Play listing: from the README's link, else (for apps that release an APK)
 * from the build files.
 */
export async function getPlayPackage(owner: string, repo: string, hasApk: boolean): Promise<string | undefined> {
  const linked = playPackage(await fetchReadme(owner, repo), owner, repo);
  // READMEs keep links to listings Google has removed; hide those. If Play can't be reached, trust the README.
  if (linked && (await playStatus(linked)) !== 404) return linked;
  if (!hasApk) return undefined;
  const declared = await declaredPackage(owner, repo);
  // a package name alone doesn't mean the app is published, so the listing has to answer
  return declared && (await playStatus(declared)) === 200 ? declared : undefined;
}

const NOT_SHOT = /(shields\.io|badge|travis-ci|circleci|codecov|coveralls|\/(actions|workflows)\/|badgen|star-history|contrib\.rocks|visitor|hits\.|wakatime|sonarcloud|snyk|gitter|discord|opencollective|buymeacoffee|ko-fi|liberapay|crowdin|weblate|readthedocs|codacy|fossa|bestpractices|pypi|npmjs|crates\.io|docs\.rs|sponsor|avatar|emoji|logo|icon|banner|favicon|contributors|stargazers|google-play|play-badge|app-?store-badge|download-on|get-it-on|f-droid|apple-badge|qr)/i;
const SHOT = /(screen[-_ ]?shot|screen|preview|demo|capture|mockup|gallery|showcase|ui[-_/]|interface|app[-_]|phone|mobile|desktop|dark|light|home|detail)/i;

/**
 * Screenshots from the README (via raw.githubusercontent.com: no API calls).
 * Images whose URL or alt text says screenshot/preview/demo come first; badges, logos and store buttons are skipped.
 */
export async function getScreenshots(owner: string, repo: string, exclude?: string, max = 8): Promise<string[]> {
  const md = (await fetchReadme(owner, repo)).slice(0, 60_000);
  const re = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?[^)]*\)|<img[^>]*?\ssrc=["']([^"']+)["'][^>]*?>/gi;
  const picked: { url: string; score: number }[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(md))) {
    let url = (m[2] || m[3] || "").trim();
    const alt = (m[1] || (m[0].match(/alt=["']([^"']*)["']/i)?.[1] ?? "")).trim();
    if (!url || /^data:/i.test(url)) continue;
    if (url.startsWith("//")) url = "https:" + url;
    const blob = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/i);
    if (blob) url = `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3].replace(/\?.*$/, "")}`;
    if (!/^https?:/i.test(url)) url = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${url.replace(/^\.?\/+/, "")}`;
    const isImage = /\.(png|jpe?g|webp|gif|avif)(\?|#|$)/i.test(url) || /github\.com\/user-attachments\/assets\/|github\.com\/[^/]+\/[^/]+\/assets\/|private-user-images|user-images\.githubusercontent\.com/i.test(url);
    if (!isImage || /\.svg(\?|$)/i.test(url)) continue; // svgs are nearly always badges/diagrams
    if (NOT_SHOT.test(url) || NOT_SHOT.test(alt)) continue;
    if (url === exclude || seen.has(url)) continue;
    seen.add(url);
    picked.push({ url, score: SHOT.test(url) || SHOT.test(alt) ? 2 : 1 });
  }
  const strong = picked.filter((p) => p.score === 2);
  const list = strong.length >= 2 ? strong : picked;
  return list.slice(0, max).map((p) => p.url);
}
