import type { DatabaseSync } from "node:sqlite";
import { TARGET_SUBREDDITS } from "./config";
import { fetchWithRetry, sleep } from "./http";

export interface ArcticShiftPost {
  id: string;
  subreddit: string;
  title: string;
  selftext?: string;
  permalink?: string;
  url?: string;
  score?: number;
  num_comments?: number;
  created_utc: number;
}

export interface IngestSummary {
  fetched: number;
  relevant: number;
  inserted: number;
  updated: number;
  retries: number;
  errors: string[];
}

const HAIR_RELEVANCE_RE =
  /\b(hair\s*fall|hairfall|hair\s*loss|hair\s*growth|hair\s*thinning|thinning\s*hair|scalp|dandruff|rosemary|redensyl|anagain|capilia|minoxidil|finasteride|shampoo|hair\s*serum|hair\s*oil|conditioner|hair\s*mask|alopecia|shedding|telogen|follicle|biotin|keratin|ketoconazole|bhringraj|amla|rice\s*water|anti[\s-]*hairfall|receding|crown\s*thinning)\b/i;

const EXCLUDE_NON_HAIR_RE =
  /\b(facial\s*hair|body\s*hair|epilator|waxing|laser\s*hair\s*removal|pubic|beard\s*trimmer)\b/i;

export function normalizeText(input: string): string {
  return input
    .replace(/\[(.*?)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[*_`>#~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isHairRelevantPost(title: string, body: string): boolean {
  const combined = `${title} ${body}`.trim();
  if (!combined || combined === "[removed]" || combined === "[deleted]") return false;
  if (!HAIR_RELEVANCE_RE.test(combined)) return false;
  // Exclude posts solely about facial/body hair removal unless scalp/hair-fall terms appear
  if (EXCLUDE_NON_HAIR_RE.test(combined) && !/\b(scalp|hair\s*fall|hairfall|hair\s*growth|shampoo|rosemary|redensyl|minoxidil)\b/i.test(combined)) {
    return false;
  }
  return true;
}

export function buildCanonicalRedditUrl(post: ArcticShiftPost): string {
  if (post.permalink && post.permalink.startsWith("/")) {
    return `https://www.reddit.com${post.permalink}`;
  }
  if (post.url && post.url.includes("reddit.com")) {
    return post.url;
  }
  return `https://www.reddit.com/r/${post.subreddit}/comments/${post.id}/`;
}

export async function fetchArcticShiftSubreddit(
  subreddit: string,
  opts: { pages?: number; afterEpoch?: number; fetcher?: typeof fetchWithRetry; quickMode?: boolean } = {}
): Promise<{ posts: ArcticShiftPost[]; retries: number }> {
  const pages = opts.pages ?? 4;
  const fetcher = opts.fetcher ?? fetchWithRetry;
  const posts: ArcticShiftPost[] = [];
  let retries = 0;
  let beforeEpoch: number | undefined;

  for (let page = 0; page < pages; page++) {
    const params = new URLSearchParams({
      subreddit,
      limit: "100",
    });
    if (opts.afterEpoch && opts.afterEpoch > 0) {
      params.set("after", String(opts.afterEpoch));
    }
    if (beforeEpoch !== undefined) {
      params.set("before", String(beforeEpoch));
    }

    const url = `https://arctic-shift.photon-reddit.com/api/posts/search?${params.toString()}`;
    const { response, retries: reqRetries } = await fetcher(url, {
      headers: { "User-Agent": "PilgrimGeoEngine/1.0 (research)" },
      timeoutMs: opts.quickMode ? 4500 : 20000,
      maxRetries: opts.quickMode ? 0 : 2,
      baseDelayMs: 2000,
      retryStatuses: [422],
    });
    retries += reqRetries;

    if (!response.ok) {
      if (posts.length > 0) break; // Preserve earlier pages if pagination hits Arctic Shift timeout
      throw new Error(`Arctic Shift HTTP ${response.status} for r/${subreddit}`);
    }

    const json = (await response.json()) as { data?: ArcticShiftPost[]; error?: string };
    if (json.error) {
      if (posts.length > 0) break;
      throw new Error(`Arctic Shift error for r/${subreddit}: ${json.error}`);
    }
    const batch = Array.isArray(json.data) ? json.data : [];
    if (batch.length === 0) break;

    posts.push(...batch);
    const minUtc = Math.min(...batch.map((p) => Number(p.created_utc) || Infinity));
    if (!Number.isFinite(minUtc) || batch.length < 100 || (opts.afterEpoch && minUtc <= opts.afterEpoch)) break;
    beforeEpoch = minUtc;

    if (page + 1 < pages) await sleep(1100);
  }

  return { posts, retries };
}

export async function ingestRedditDiscussions(
  db: DatabaseSync,
  runId: number,
  opts: {
    subreddits?: readonly string[];
    pagesPerSubreddit?: number;
    fetcher?: typeof fetchWithRetry;
    quickMode?: boolean;
  } = {}
): Promise<IngestSummary> {
  const subreddits = opts.subreddits ?? TARGET_SUBREDDITS;
  const pages = opts.pagesPerSubreddit ?? 4;
  const nowIso = new Date().toISOString();

  // Incremental lookback: if we already have discussions for a subreddit, fetch from latest - 48h
  const latestRow = db
    .prepare("SELECT MAX(published_at) as latest FROM discussions WHERE platform = 'reddit'")
    .get() as { latest?: string | null };
  const afterEpoch = latestRow?.latest
    ? Math.max(0, Math.floor(new Date(latestRow.latest).getTime() / 1000) - 48 * 3600)
    : Math.floor(Date.now() / 1000) - 180 * 86400; // initial 180-day window

  const existsStmt = db.prepare("SELECT id FROM discussions WHERE external_id = ?");
  const upsertStmt = db.prepare(`
    INSERT INTO discussions (
      external_id, platform, subreddit, url, title, body, published_at, collected_at,
      score, num_comments, is_relevant, first_run_id
    ) VALUES (?, 'reddit', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(external_id) DO UPDATE SET
      score = excluded.score,
      num_comments = excluded.num_comments
  `);

  const summary: IngestSummary = {
    fetched: 0,
    relevant: 0,
    inserted: 0,
    updated: 0,
    retries: 0,
    errors: [],
  };

  const fetchedResults = await Promise.allSettled(
    subreddits.map((subreddit) =>
      fetchArcticShiftSubreddit(subreddit, {
        pages,
        afterEpoch,
        fetcher: opts.fetcher,
        quickMode: opts.quickMode,
      }).then((res) => ({ subreddit, ...res }))
    )
  );

  for (let i = 0; i < fetchedResults.length; i++) {
    const result = fetchedResults[i];
    const subreddit = subreddits[i];
    if (result.status === "rejected") {
      summary.errors.push(
        result.reason instanceof Error ? result.reason.message : `Failed ingest for r/${subreddit}`
      );
      continue;
    }

    const { posts, retries } = result.value;
    summary.retries += retries;
    summary.fetched += posts.length;

    const seenIds = new Set<string>();
    for (const post of posts) {
      if (!post?.id || seenIds.has(post.id)) continue;
      seenIds.add(post.id);

      const rawTitle = (post.title || "").trim();
      const rawBody = post.selftext === "[removed]" || post.selftext === "[deleted]" ? "" : (post.selftext || "").trim();
      if (!isHairRelevantPost(rawTitle, rawBody)) continue;

      const cleanTitle = normalizeText(rawTitle);
      const cleanBody = normalizeText(rawBody).slice(0, 2500);
      if (cleanTitle.length < 8) continue;

      summary.relevant++;
      const externalId = `reddit:${post.id}`;
      const existing = existsStmt.get(externalId) as { id?: number } | undefined;
      const url = buildCanonicalRedditUrl(post);
      const publishedAt = new Date((Number(post.created_utc) || Date.now() / 1000) * 1000).toISOString();

      upsertStmt.run(
        externalId,
        post.subreddit || subreddit,
        url,
        cleanTitle,
        cleanBody,
        publishedAt,
        nowIso,
        Math.max(0, Number(post.score) || 0),
        Math.max(0, Number(post.num_comments) || 0),
        runId
      );

      if (existing?.id) {
        summary.updated++;
      } else {
        summary.inserted++;
      }
    }
  }

  return summary;
}
