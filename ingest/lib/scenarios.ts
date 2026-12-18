import { PLATFORMS, type PlatformId } from "./platforms";

export type SortMode = "stars" | "updated" | "forks";

export interface Scenario {
  id: string;
  label: string;
  platforms: PlatformId[];
  sort: SortMode;
  pages: number;
  /** Overrides the platform's default minimum stars. */
  minStars?: number;
  maxStars?: number;
  /** Only repos pushed to within this many days. */
  pushedDays?: number;
  /** Replaces the platform's default topics for this run. */
  topics?: Partial<Record<PlatformId, string[]>>;
  /** Caps GraphQL/icon work after discovery, which is what actually spends the hourly budget. */
  maxRepos: number;
  minApps: number;
}

/**
 * One scenario per 2-hour slot. Keep every list below the API budget; niche runs add repos to the
 * catalog (webhook upserts), they never delete the ones collected by earlier runs.
 */
export const SCENARIOS: Scenario[] = [
  {
    id: "stars-core",
    label: "Top starred apps on every platform",
    platforms: ["android", "ios", "windows", "macos", "linux", "web"],
    sort: "stars", pages: 2, maxRepos: 600, minApps: 50,
  },
  {
    id: "updated-mobile",
    label: "Recently updated Android and iOS apps",
    platforms: ["android", "ios"],
    sort: "updated", pages: 2, minStars: 150, pushedDays: 120, maxRepos: 400, minApps: 25,
  },
  {
    id: "forks-desktop",
    label: "Most forked desktop projects",
    platforms: ["windows", "macos", "linux"],
    sort: "forks", pages: 2, minStars: 300, maxRepos: 450, minApps: 25,
  },
  {
    id: "updated-web",
    label: "Recently updated self-hosted web apps",
    platforms: ["web"],
    sort: "updated", pages: 3, minStars: 500, pushedDays: 180, maxRepos: 300, minApps: 20,
  },
  {
    id: "mobile-gems",
    label: "Mid-star mobile apps not in the top list",
    platforms: ["android", "ios"],
    sort: "stars", pages: 2, minStars: 100, maxStars: 1500, maxRepos: 400, minApps: 25,
  },
  {
    id: "privacy-linux",
    label: "Privacy-focused Linux and web tools",
    platforms: ["linux", "web"],
    sort: "stars", pages: 2, minStars: 200,
    topics: { linux: ["privacy", "linux-app"], web: ["privacy", "self-hosted"] },
    maxRepos: 350, minApps: 20,
  },
  {
    id: "updated-desktop",
    label: "Recently updated desktop apps",
    platforms: ["windows", "macos", "linux"],
    sort: "updated", pages: 2, minStars: 250, pushedDays: 120, maxRepos: 450, minApps: 25,
  },
  {
    id: "forks-mobile",
    label: "Most forked mobile projects",
    platforms: ["android", "ios"],
    sort: "forks", pages: 2, minStars: 100, maxRepos: 400, minApps: 25,
  },
];

/** A fixed shuffled cycle: every run picks a different scenario and all eight appear before a repeat. */
const CYCLE = [2, 5, 0, 7, 3, 1, 6, 4];

export const scenarioIds = () => SCENARIOS.map((s) => s.id);

/** `override` comes from workflow_dispatch; INGEST_SCENARIO is the job-level default. */
export function resolveScenario(override?: string, now = new Date()): Scenario {
  const id = (override ?? process.env.INGEST_SCENARIO ?? "").trim();
  if (id) {
    const found = SCENARIOS.find((s) => s.id === id || s.label === id);
    if (!found) throw new Error(`Unknown scenario "${id}". Choose from: ${scenarioIds().join(", ")}`);
    return found;
  }
  const slot = Math.floor(now.getTime() / (2 * 60 * 60 * 1000));
  return SCENARIOS[CYCLE[slot % CYCLE.length]];
}

/** GitHub search query for one topic in a scenario. */
type QueryShape = Pick<Scenario, "minStars" | "maxStars" | "pushedDays">;

export function scenarioQuery(scenario: QueryShape, platform: PlatformId, topic: string, now = new Date()): string {
  const min = scenario.minStars ?? PLATFORMS[platform].minStars;
  const stars = scenario.maxStars ? `stars:${min}..${scenario.maxStars}` : `stars:>${min}`;
  const parts = [`topic:${topic}`, stars, "archived:false", "fork:false"];
  if (scenario.pushedDays) parts.push(`pushed:>=${new Date(now.getTime() - scenario.pushedDays * 86_400_000).toISOString().slice(0, 10)}`);
  return parts.join(" ");
}
