/** The app's Google Play listing, found from the links in its README or the package name in its build files. */

const LINK = /(?:play\.google\.com\/store\/apps\/details\/?\?|market:\/\/details\?)([^\s"')\]<>]+)/gi;
const PACKAGE = /^[a-z]\w*(\.[a-z]\w*)+$/i;
const PRE_RELEASE = /\.(beta|alpha|debug|nightly|dev|canary)$/i;
/** Parts of a package name that say nothing about which app it is. */
const GENERIC = new Set(["com", "org", "net", "app", "apps", "android", "mobile", "github", "gitlab", "play", "free"]);

export const playUrl = (id: string) => `https://play.google.com/store/apps/details?id=${encodeURIComponent(id)}`;

const flat = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Where Android projects (native, Expo, Flutter, monorepo) usually declare their package name. */
export const CONFIG_FILES = [
  "app/build.gradle.kts", "app/build.gradle", "android/app/build.gradle.kts", "android/app/build.gradle",
  "app.json", "apps/mobile/app.json", "mobile/app.json",
];

const DECLARED = /(?:\bapplicationId\s*=?\s*|"package"\s*:\s*)["']([^"']+)["']/;

/** The package name a build file declares. Only one named after the project counts, so a fork or mod
 *  that keeps someone else's package name is not sent to their listing. */
export function configPackage(text: string, owner: string, repo: string): string | undefined {
  const id = DECLARED.exec(text)?.[1] ?? "";
  return PACKAGE.test(id) && !id.startsWith("com.example.") && namesProject(id, owner, repo) ? id : undefined;
}

/** Does the package name share a name with the repo or its owner? */
function namesProject(id: string, owner: string, repo: string): boolean {
  const names = [flat(owner), flat(repo)];
  if (names.some((n) => n.length >= 4 && flat(id).includes(n))) return true;
  // a short word inside a longer name ("tube" in SmartTube) is too weak a sign
  return id.split(".").map(flat).some((part) => !GENERIC.has(part) && names.some((n) => n === part || (part.length >= 5 && n.includes(part))));
}

/** Is the link at `at` wrapped around an image, i.e. a "Get it on Google Play" badge? */
function isBadge(md: string, at: number): boolean {
  const before = md.slice(Math.max(0, at - 400), at);
  const markdown = /\[!\[[^\]]*\](\([^)]*\)|\[[^\]]*\])\]\(\s*<?(https?:\/\/)?$/.test(before);
  const htmlLink = /<a\s[^>]*href=["'](https?:\/\/)?$/i.test(before) && /^[^>]*>\s*(<picture>[\s\S]{0,300}?)?<img\s/i.test(md.slice(at, at + 600));
  return markdown || htmlLink;
}

/**
 * READMEs also link to other people's apps ("install Termux first", "works with Anki"), so a link only counts when
 * the package is named after the project, or when it is the one app the README puts a store badge on.
 */
export function playPackage(md: string, owner: string, repo: string): string | undefined {
  const named: string[] = [];
  const badged = new Set<string>();
  for (const m of md.matchAll(LINK)) {
    const id = new URLSearchParams(m[1].replace(/&amp;/g, "&")).get("id") ?? "";
    if (id.length > 150 || !PACKAGE.test(id)) continue;
    if (namesProject(id, owner, repo)) named.push(id);
    if (isBadge(md, m.index)) badged.add(id);
  }
  if (named.length) return named.find((id) => !PRE_RELEASE.test(id)) ?? named[0];
  return badged.size === 1 ? [...badged][0] : undefined;
}
