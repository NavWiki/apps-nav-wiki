import { createHash } from "node:crypto";
import { githubToken } from "./auth";
import { spendApi } from "./budget";
import { cacheGet, cacheSet } from "./diskcache";
import { GhError, pickAsset, sha256Of, type App, type Download, type Release } from "./github";
import { PLATFORM_ORDER, type PlatformId } from "./platforms";

/**
 * GitHub GraphQL: one request returns repo facts + latest release + its files for many repos.
 * That replaces ~3 REST calls per repo, and GraphQL has its own rate-limit budget.
 */
const REPO = `
fragment R on Repository {
  name nameWithOwner description stargazerCount forkCount url homepageUrl pushedAt isFork isArchived
  licenseInfo { spdxId }
  primaryLanguage { name }
  owner { login avatarUrl }
  repositoryTopics(first: 12) { nodes { topic { name } } }
  latestRelease {
    tagName name description publishedAt isPrerelease
    releaseAssets(first: 60) { nodes { name size downloadUrl downloadCount digest } }
  }
}`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = any;

export interface RepoData { app: App; release: Release | null }

function toRepo(n: Node): RepoData {
  const lic = n.licenseInfo?.spdxId;
  const release: Release | null = n.latestRelease
    ? {
        tag: n.latestRelease.tagName,
        name: n.latestRelease.name || n.latestRelease.tagName,
        body: n.latestRelease.description ?? "",
        publishedAt: n.latestRelease.publishedAt,
        prerelease: n.latestRelease.isPrerelease,
        assets: (n.latestRelease.releaseAssets?.nodes ?? []).map((a: Node) => ({
          name: a.name,
          size: a.size,
          url: a.downloadUrl,
          downloads: a.downloadCount,
          platforms: [],
          sha256: sha256Of(a.digest),
        })),
      }
    : null;
  const downloads: Partial<Record<PlatformId, Download>> = {};
  if (release) {
    for (const id of PLATFORM_ORDER) {
      if (id === "web") continue;
      const a = pickAsset(release.assets, id);
      if (a) downloads[id] = { url: a.url, name: a.name, size: a.size, file: true };
    }
  }
  const app: App = {
    owner: n.owner.login,
    name: n.name,
    fullName: n.nameWithOwner,
    description: n.description ?? "",
    stars: n.stargazerCount,
    forks: n.forkCount,
    license: lic && lic !== "NOASSERTION" ? lic : "",
    topics: (n.repositoryTopics?.nodes ?? []).map((t: Node) => t.topic.name),
    avatar: n.owner.avatarUrl,
    language: n.primaryLanguage?.name ?? null,
    homepage: n.homepageUrl || null,
    url: n.url,
    pushedAt: n.pushedAt,
    version: release?.tag,
    downloads: Object.keys(downloads).length ? downloads : undefined,
  };
  return { app, release };
}

/** GitHub refused part of the query as too large and left empty fields in the answer. Ask for less. */
class TooBig extends GhError {}

async function gql<T>(query: string, variables: Record<string, unknown> = {}, ttl = 3600): Promise<T> {
  const key = "gql:" + createHash("sha1").update(query + JSON.stringify(variables)).digest("hex");
  const hit = cacheGet(key);
  if (hit && Date.now() - hit.at < ttl * 1000) return JSON.parse(hit.body) as T;
  spendApi();
  const token = await githubToken();
  if (!token) throw new GhError(401, "graphql (no token)");
  try {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      cache: "no-store",
    });
    if (!res.ok) throw new GhError(res.status, "graphql");
    const j = (await res.json()) as { data?: T; errors?: { type?: string; message: string }[] };
    // such an answer looks like missing releases and files, so never use or cache it
    if (j.errors?.some((e) => e.type === "RESOURCE_LIMITS_EXCEEDED")) throw new TooBig(502, "graphql (query too large)");
    // NOT_FOUND on single aliases is normal (renamed/deleted repos); only fail when there is no data at all
    if (!j.data) throw new GhError(j.errors?.some((e) => /rate/i.test(e.type ?? e.message)) ? 403 : 502, "graphql");
    cacheSet(key, { at: Date.now(), body: JSON.stringify(j.data) });
    return j.data;
  } catch (e) {
    if (hit) return JSON.parse(hit.body) as T; // stale-if-error
    throw e;
  }
}

const SAFE = /^[\w.-]+$/;

const BATCH = 25; // 40 repos with their release files is over GitHub's resource limit

async function fetchInto(chunk: string[], out: Map<string, RepoData>): Promise<void> {
  const body = chunk.map((f, k) => { const [o, n] = f.split("/"); return `r${k}: repository(owner: "${o}", name: "${n}") { ...R }`; }).join("\n");
  try {
    const data = await gql<Record<string, Node | null>>(`query { ${body} }\n${REPO}`);
    chunk.forEach((f, k) => {
      const n = data[`r${k}`];
      if (!n) return;
      try {
        out.set(f.toLowerCase(), toRepo(n));
      } catch (e) {
        console.error("graphql sent incomplete data for", f, e instanceof Error ? e.message : e); // one repo, not the batch
      }
    });
  } catch (e) {
    if (e instanceof TooBig && chunk.length > 1) {
      const half = Math.ceil(chunk.length / 2);
      await fetchInto(chunk.slice(0, half), out);
      await fetchInto(chunk.slice(half), out);
    } else console.error("graphql batch failed", e instanceof Error ? e.message : e);
  }
}

/** Unknown/renamed repos are simply absent from the result. */
export async function reposBatch(fullNames: string[]): Promise<Map<string, RepoData>> {
  const out = new Map<string, RepoData>();
  const valid = fullNames.filter((f) => { const [o, n] = f.split("/"); return o && n && SAFE.test(o) && SAFE.test(n); });
  for (let i = 0; i < valid.length; i += BATCH) await fetchInto(valid.slice(i, i + BATCH), out);
  return out;
}
