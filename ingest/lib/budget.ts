const parsed = Number(process.env.INGEST_API_BUDGET ?? 800);
const LIMIT = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 800;

let used = 0;

/** Hard stop well below GitHub's 1000 requests/hour so repeated runs can never blow the quota. */
export class ApiBudgetExceeded extends Error {
  constructor() {
    super(`GitHub API budget of ${LIMIT} requests reached`);
    this.name = "ApiBudgetExceeded";
  }
}

export function spendApi(n = 1): void {
  if (used + n > LIMIT) throw new ApiBudgetExceeded();
  used += n;
}

export const apiBudgetUsed = () => used;
export const apiBudgetLimit = () => LIMIT;
export const apiBudgetLeft = () => Math.max(0, LIMIT - used);
