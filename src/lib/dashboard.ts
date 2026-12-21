import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { TRACKED_BRANDS, getAiConfig } from "./config";
import { validateContentSafety } from "./content";
import { markStaleRunsFailed } from "./db";

export interface DashboardData {
  snapshotFallback?: boolean;
  isServerless?: boolean;
  configStatus: {
    geminiConfigured: boolean;
    openaiConfigured: boolean;
    perplexityConfigured: boolean;
    benchmarkModels: string[];
  };
  kpis: {
    totalDiscussions: number;
    totalClusters: number;
    risingClusters: number;
    pilgrimProductsCount: number;
    brandArticlesCount: number;
    latestPilgrimMentionSov: number | null;
    latestPilgrimCitationSov: number | null;
    pilgrimSovDelta: number | null;
    latestRun: RunRow | null;
  };
  clusters: ClusterViewRow[];
  products: ProductRow[];
  drafts: DraftRow[];
  sovSummary: {
    brandComparison: BrandSovRow[];
    modelComparison: ModelBrandSovRow[];
    historicalTrend: HistoricalTrendRow[];
    absentQuestions: AbsentQuestionRow[];
    topCitedDomains: Array<{ domain: string; count: number }>;
    recentResponses: BenchmarkResponseRow[];
  };
  runs: RunRow[];
}

export interface RunRow {
  id: number;
  run_type: string;
  run_date: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  ingested_count: number;
  new_discussions_count: number;
  extracted_questions_count: number;
  benchmark_success_count: number;
  benchmark_fail_count: number;
  retries_count: number;
  error_summary: string | null;
}

export interface DiscussionPreview {
  id: number;
  subreddit: string;
  title: string;
  url: string;
  published_at: string;
  score: number;
  num_comments: number;
  consumer_intent: string | null;
}

export interface ClusterViewRow {
  id: number;
  representative_question: string;
  primary_intent: string;
  main_topic: string;
  mentions_count: number;
  recent_7d_count: number;
  prev_7d_count: number;
  latest_date: string;
  example_urls: string[];
  pilgrim_relevance_score: number;
  brand_coverage_gap: number;
  matched_products: Array<{ title: string; url: string; product_type: string }>;
  matched_articles: Array<{ title: string; url: string }>;
  opportunity_score: number;
  opportunity_reason: string;
  discussions: DiscussionPreview[];
}

export interface ProductRow {
  id: number;
  category: string;
  handle: string;
  title: string;
  url: string;
  product_type: string;
  ingredients: string[];
  source_status: string;
  verified_at: string;
}

export interface DraftRow {
  id: number;
  cluster_id: number;
  content_type: string;
  title: string;
  slug: string;
  markdown: string;
  file_path: string;
  safety_passed: boolean;
  safety_issues: string[];
  review_status: string;
  generated_at: string;
}

export interface BrandSovRow {
  brand: string;
  mentions: number;
  citations: number;
  totalQuestions: number;
  mentionSov: number;
  citationSov: number;
}

export interface ModelBrandSovRow {
  model: string;
  provider: string;
  totalQuestions: number;
  failedQuestions: number;
  groundingUsed: boolean;
  brands: Array<{ brand: string; mentions: number; citations: number; mentionSov: number; citationSov: number }>;
}

export interface HistoricalTrendRow {
  runId: number;
  runDate: string;
  totalQuestions: number;
  brandSov: Record<string, number>;
}

export interface AbsentQuestionRow {
  runId: number;
  runDate: string;
  model: string;
  questionId: string;
  questionText: string;
  mentionedBrands: string[];
}

export interface BenchmarkResponseRow {
  id: number;
  run_id: number;
  run_date: string;
  provider: string;
  model: string;
  question_id: string;
  question_text: string;
  status: string;
  raw_response: string | null;
  grounding_used: boolean;
  mentioned_brands: string[];
  cited_brands: string[];
  citations: Array<{ title: string; url: string }>;
  error_message: string | null;
}

function parseCsvRecords(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"' && content[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && content[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return rows;
}

function loadCommittedOutputFallback(): {
  clusters: ClusterViewRow[];
  drafts: DraftRow[];
  brandComparison: BrandSovRow[];
  modelComparison: ModelBrandSovRow[];
  historicalTrend: HistoricalTrendRow[];
} {
  const clusters: ClusterViewRow[] = [];
  const drafts: DraftRow[] = [];
  const brandComparison: BrandSovRow[] = [];
  const modelComparison: ModelBrandSovRow[] = [];
  const historicalTrend: HistoricalTrendRow[] = [];

  try {
    const qPath = path.resolve(process.cwd(), "output/questions.csv");
    if (fs.existsSync(qPath)) {
      const records = parseCsvRecords(fs.readFileSync(qPath, "utf8")).slice(1);
      for (const rec of records) {
        const [idStr, question, mentionsStr, latestDate, urlsStr] = rec;
        const urls = (urlsStr || "").split("|").map((u) => u.trim()).filter(Boolean);
        const mentions = Number(mentionsStr) || 1;
        clusters.push({
          id: Number(idStr) || clusters.length + 1,
          representative_question: question || "",
          primary_intent: "question",
          main_topic: "hair care",
          mentions_count: mentions,
          recent_7d_count: 0,
          prev_7d_count: 0,
          latest_date: latestDate || "",
          example_urls: urls,
          pilgrim_relevance_score: 0.5,
          brand_coverage_gap: 1,
          matched_products: [],
          matched_articles: [],
          opportunity_score: Number((65 + Math.min(25, mentions * 3)).toFixed(2)),
          opportunity_reason: `${mentions} collected Reddit discussion(s), latest ${latestDate} (loaded from committed output/questions.csv).`,
          discussions: urls.map((u, idx) => ({
            id: idx + 1,
            subreddit: u.match(/reddit\.com\/r\/([^/]+)/)?.[1] || "reddit",
            title: question || u,
            url: u,
            published_at: latestDate || "",
            score: 0,
            num_comments: 0,
            consumer_intent: "question",
          })),
        });
      }
    }
  } catch {
    // Ignore missing/unreadable snapshot CSV
  }

  try {
    const cDir = path.resolve(process.cwd(), "output/content");
    if (fs.existsSync(cDir)) {
      const files = fs.readdirSync(cDir).filter((f) => f.endsWith(".md")).sort();
      files.forEach((file, idx) => {
        const md = fs.readFileSync(path.join(cDir, file), "utf8");
        const title = md.split("\n").find((l) => l.startsWith("# "))?.replace(/^#\s+/, "").trim() || file;
        const typeMatch = md.match(/\*\*Content Type:\*\*\s*(\w+)/i)?.[1]?.toLowerCase() || "blog";
        const safety = validateContentSafety(md);
        drafts.push({
          id: idx + 1,
          cluster_id: idx + 1,
          content_type: typeMatch,
          title,
          slug: file.replace(/\.md$/, ""),
          markdown: md,
          file_path: `output/content/${file}`,
          safety_passed: safety.passed,
          safety_issues: safety.issues,
          review_status: "pending_review",
          generated_at: "",
        });
      });
    }
  } catch {
    // Ignore missing/unreadable drafts dir
  }

  try {
    const sPath = path.resolve(process.cwd(), "output/share_of_voice.csv");
    if (fs.existsSync(sPath)) {
      const records = parseCsvRecords(fs.readFileSync(sPath, "utf8")).slice(1);
      const byDateModel = new Map<
        string,
        { runDate: string; model: string; total: number; counts: Map<string, number> }
      >();
      const byDate = new Map<string, { total: number; counts: Map<string, number> }>();

      for (const [runDate, model, brand, mentionsStr, totalStr] of records) {
        if (!runDate || !model || !brand) continue;
        const mentions = Number(mentionsStr) || 0;
        const total = Number(totalStr) || 0;

        const dmKey = `${runDate}::${model}`;
        let dm = byDateModel.get(dmKey);
        if (!dm) {
          dm = { runDate, model, total, counts: new Map() };
          byDateModel.set(dmKey, dm);
        }
        dm.counts.set(brand, mentions);

        let dEntry = byDate.get(runDate);
        if (!dEntry) {
          dEntry = { total: 0, counts: new Map() };
          byDate.set(runDate, dEntry);
        }
        dEntry.counts.set(brand, (dEntry.counts.get(brand) || 0) + mentions);
        if (brand === TRACKED_BRANDS[0]) {
          dEntry.total += total;
        }
      }

      const sortedDates = Array.from(byDate.keys()).sort();
      const latestDate = sortedDates[sortedDates.length - 1];
      if (latestDate) {
        const latestTotals = byDate.get(latestDate)!;
        for (const brand of TRACKED_BRANDS) {
          const mentions = latestTotals.counts.get(brand) || 0;
          const total = latestTotals.total || 0;
          brandComparison.push({
            brand,
            mentions,
            citations: 0,
            totalQuestions: total,
            mentionSov: total > 0 ? Number(((mentions / total) * 100).toFixed(1)) : 0,
            citationSov: 0,
          });
        }
        for (const dm of byDateModel.values()) {
          if (dm.runDate !== latestDate) continue;
          modelComparison.push({
            model: dm.model,
            provider: "google",
            totalQuestions: dm.total,
            failedQuestions: 0,
            groundingUsed: false,
            brands: TRACKED_BRANDS.map((brand) => {
              const m = dm.counts.get(brand) || 0;
              return {
                brand,
                mentions: m,
                citations: 0,
                mentionSov: dm.total > 0 ? Number(((m / dm.total) * 100).toFixed(1)) : 0,
                citationSov: 0,
              };
            }),
          });
        }
      }

      sortedDates.forEach((date, idx) => {
        const dEntry = byDate.get(date)!;
        const brandSov: Record<string, number> = {};
        for (const brand of TRACKED_BRANDS) {
          const m = dEntry.counts.get(brand) || 0;
          brandSov[brand] = dEntry.total > 0 ? Number(((m / dEntry.total) * 100).toFixed(1)) : 0;
        }
        historicalTrend.push({
          runId: idx + 1,
          runDate: date,
          totalQuestions: dEntry.total,
          brandSov,
        });
      });
    }
  } catch {
    // Ignore missing/unreadable SOV CSV
  }

  return { clusters, drafts, brandComparison, modelComparison, historicalTrend };
}

export function getDashboardData(db: DatabaseSync): DashboardData {
  const isServerless = Boolean(
    process.env.NETLIFY || process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
  );
  markStaleRunsFailed(db, isServerless ? 35_000 : 120_000);
  const cfg = getAiConfig();
  const configuredModels = [
    ...(cfg.geminiApiKey ? cfg.geminiBenchmarkModels : []),
    ...(cfg.openaiApiKey ? [cfg.openaiBenchmarkModel] : []),
    ...(cfg.perplexityApiKey ? [cfg.perplexityBenchmarkModel] : []),
  ];

  const runs = (
    db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT 30").all() as Array<Record<string, unknown>>
  ).map((r) => ({ ...r })) as unknown as RunRow[];

  const latestSuccessfulRun =
    runs.find((r) => r.status === "success" || r.status === "partial") || runs[0] || null;

  const totalDiscussions = (
    db.prepare("SELECT COUNT(*) as c FROM discussions WHERE is_relevant = 1").get() as { c: number }
  ).c;

  const rawClusters = db
    .prepare(`
      SELECT id, representative_question, primary_intent, main_topic, mentions_count,
             recent_7d_count, prev_7d_count, latest_date, example_urls_json,
             pilgrim_relevance_score, brand_coverage_gap, matched_products_json,
             matched_articles_json, opportunity_score, opportunity_reason
      FROM question_clusters
      WHERE mentions_count > 0
      ORDER BY opportunity_score DESC, mentions_count DESC, latest_date DESC
      LIMIT 60
    `)
    .all() as Array<Record<string, unknown>>;

  const discStmt = db.prepare(`
    SELECT id, subreddit, title, url, published_at, score, num_comments, consumer_intent
    FROM discussions
    WHERE cluster_id = ? AND is_relevant = 1
    ORDER BY score DESC, published_at DESC
    LIMIT 6
  `);

  const clusters: ClusterViewRow[] = rawClusters.map((c) => ({
    id: Number(c.id),
    representative_question: String(c.representative_question),
    primary_intent: String(c.primary_intent),
    main_topic: String(c.main_topic),
    mentions_count: Number(c.mentions_count),
    recent_7d_count: Number(c.recent_7d_count),
    prev_7d_count: Number(c.prev_7d_count),
    latest_date: String(c.latest_date),
    example_urls: JSON.parse(String(c.example_urls_json || "[]")) as string[],
    pilgrim_relevance_score: Number(c.pilgrim_relevance_score),
    brand_coverage_gap: Number(c.brand_coverage_gap),
    matched_products: JSON.parse(String(c.matched_products_json || "[]")) as Array<{
      title: string;
      url: string;
      product_type: string;
    }>,
    matched_articles: JSON.parse(String(c.matched_articles_json || "[]")) as Array<{
      title: string;
      url: string;
    }>,
    opportunity_score: Number(c.opportunity_score),
    opportunity_reason: String(c.opportunity_reason || ""),
    discussions: (discStmt.all(Number(c.id)) as Array<Record<string, unknown>>).map((d) => ({
      ...d,
    })) as unknown as DiscussionPreview[],
  }));

  const rawProducts = db
    .prepare(
      "SELECT id, category, handle, title, url, product_type, ingredients_json, source_status, verified_at FROM pilgrim_products ORDER BY id ASC"
    )
    .all() as Array<Record<string, unknown>>;

  const products: ProductRow[] = rawProducts.map((p) => ({
    id: Number(p.id),
    category: String(p.category),
    handle: String(p.handle),
    title: String(p.title),
    url: String(p.url),
    product_type: String(p.product_type),
    ingredients: JSON.parse(String(p.ingredients_json || "[]")) as string[],
    source_status: String(p.source_status),
    verified_at: String(p.verified_at),
  }));

  const brandArticlesCount = (
    db.prepare("SELECT COUNT(*) as c FROM brand_articles").get() as { c: number }
  ).c;

  const rawDrafts = db
    .prepare("SELECT * FROM content_drafts ORDER BY id DESC LIMIT 10")
    .all() as Array<Record<string, unknown>>;

  const drafts: DraftRow[] = rawDrafts.map((d) => ({
    id: Number(d.id),
    cluster_id: Number(d.cluster_id),
    content_type: String(d.content_type),
    title: String(d.title),
    slug: String(d.slug),
    markdown: String(d.markdown),
    file_path: String(d.file_path),
    safety_passed: Number(d.safety_passed) === 1,
    safety_issues: JSON.parse(String(d.safety_issues_json || "[]")) as string[],
    review_status: String(d.review_status),
    generated_at: String(d.generated_at),
  }));

  // Benchmark & SOV analytics (exclude raw_response from full-history scan to bound memory)
  const allResponses = db
    .prepare(`
      SELECT id, run_id, run_date, provider, model, question_id, question_text, status,
             grounding_used, mentioned_brands_json, cited_brands_json, citations_json, error_message
      FROM benchmark_responses
      ORDER BY run_id DESC, model ASC, question_id ASC
    `)
    .all() as Array<Record<string, unknown>>;

  const recentRawById = new Map(
    (
      db
        .prepare("SELECT id, raw_response FROM benchmark_responses ORDER BY run_id DESC, model ASC, question_id ASC LIMIT 60")
        .all() as Array<{ id: number; raw_response: string | null }>
    ).map((r) => [r.id, r.raw_response])
  );

  const parsedResponses: BenchmarkResponseRow[] = allResponses.map((r) => ({
    id: Number(r.id),
    run_id: Number(r.run_id),
    run_date: String(r.run_date),
    provider: String(r.provider),
    model: String(r.model),
    question_id: String(r.question_id),
    question_text: String(r.question_text),
    status: String(r.status),
    raw_response: recentRawById.get(Number(r.id)) ?? null,
    grounding_used: Number(r.grounding_used) === 1,
    mentioned_brands: JSON.parse(String(r.mentioned_brands_json || "[]")) as string[],
    cited_brands: JSON.parse(String(r.cited_brands_json || "[]")) as string[],
    citations: JSON.parse(String(r.citations_json || "[]")) as Array<{ title: string; url: string }>,
    error_message: r.error_message ? String(r.error_message) : null,
  }));

  const completedRunIds = new Set(
    runs.filter((r) => r.status === "success" || r.status === "partial").map((r) => r.id)
  );
  const validParsedResponses = parsedResponses.filter((r) => completedRunIds.has(r.run_id));

  const successRunIds = Array.from(
    new Set(validParsedResponses.filter((r) => r.status === "success").map((r) => r.run_id))
  ).sort((a, b) => b - a);

  const latestBenchRunId = successRunIds[0] ?? null;
  const prevBenchRunId = successRunIds[1] ?? null;

  const computeBrandSovForRun = (runId: number | null): BrandSovRow[] => {
    if (!runId) return [];
    const rows = parsedResponses.filter((r) => r.run_id === runId && r.status === "success");
    const total = rows.length;
    if (total === 0) return [];
    return TRACKED_BRANDS.map((brand) => {
      const mentions = rows.filter((r) => r.mentioned_brands.includes(brand)).length;
      const citations = rows.filter((r) => r.cited_brands.includes(brand)).length;
      return {
        brand,
        mentions,
        citations,
        totalQuestions: total,
        mentionSov: Number(((mentions / total) * 100).toFixed(1)),
        citationSov: Number(((citations / total) * 100).toFixed(1)),
      };
    });
  };

  const brandComparison = computeBrandSovForRun(latestBenchRunId);
  const prevBrandComparison = computeBrandSovForRun(prevBenchRunId);
  const latestPilgrim = brandComparison.find((b) => b.brand === "Pilgrim") || null;
  const prevPilgrim = prevBrandComparison.find((b) => b.brand === "Pilgrim") || null;

  // Model-by-model breakdown on latest benchmark run
  const modelComparison: ModelBrandSovRow[] = [];
  if (latestBenchRunId !== null) {
    const runRows = parsedResponses.filter((r) => r.run_id === latestBenchRunId);
    const models = Array.from(new Set(runRows.map((r) => r.model)));
    for (const model of models) {
      const mRows = runRows.filter((r) => r.model === model);
      const okRows = mRows.filter((r) => r.status === "success");
      const totalQ = okRows.length;
      modelComparison.push({
        model,
        provider: mRows[0]?.provider || "unknown",
        totalQuestions: totalQ,
        failedQuestions: mRows.length - totalQ,
        groundingUsed: okRows.some((r) => r.grounding_used),
        brands: TRACKED_BRANDS.map((brand) => {
          const mentions = okRows.filter((r) => r.mentioned_brands.includes(brand)).length;
          const citations = okRows.filter((r) => r.cited_brands.includes(brand)).length;
          return {
            brand,
            mentions,
            citations,
            mentionSov: totalQ > 0 ? Number(((mentions / totalQ) * 100).toFixed(1)) : 0,
            citationSov: totalQ > 0 ? Number(((citations / totalQ) * 100).toFixed(1)) : 0,
          };
        }),
      });
    }
  }

  // Historical trend across all runs (chronological)
  const historicalTrend: HistoricalTrendRow[] = [...successRunIds]
    .sort((a, b) => a - b)
    .map((runId) => {
      const okRows = parsedResponses.filter((r) => r.run_id === runId && r.status === "success");
      const total = okRows.length;
      const brandSov: Record<string, number> = {};
      for (const brand of TRACKED_BRANDS) {
        const m = okRows.filter((r) => r.mentioned_brands.includes(brand)).length;
        brandSov[brand] = total > 0 ? Number(((m / total) * 100).toFixed(1)) : 0;
      }
      return {
        runId,
        runDate: okRows[0]?.run_date || "",
        totalQuestions: total,
        brandSov,
      };
    });

  // Questions where Pilgrim is absent on latest benchmark run
  const absentQuestions: AbsentQuestionRow[] =
    latestBenchRunId === null
      ? []
      : parsedResponses
          .filter(
            (r) =>
              r.run_id === latestBenchRunId &&
              r.status === "success" &&
              !r.mentioned_brands.includes("Pilgrim")
          )
          .map((r) => ({
            runId: r.run_id,
            runDate: r.run_date,
            model: r.model,
            questionId: r.question_id,
            questionText: r.question_text,
            mentionedBrands: r.mentioned_brands,
          }));

  // Citation domain aggregation across latest run (or all successful runs)
  const domainCounts = new Map<string, number>();
  for (const r of parsedResponses.filter((x) => x.status === "success")) {
    for (const c of r.citations) {
      try {
        const host = new URL(c.url).hostname.replace(/^www\./, "");
        domainCounts.set(host, (domainCounts.get(host) || 0) + 1);
      } catch {
        // Skip invalid URLs
      }
    }
  }
  const topCitedDomains = Array.from(domainCounts.entries())
    .map(([domain, count]) => ({ domain, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);

  const needClusters = clusters.length === 0;
  const needDrafts = drafts.length === 0;
  const needSov = successRunIds.length === 0;
  const fallback = needClusters || needDrafts || needSov ? loadCommittedOutputFallback() : null;

  const finalClusters = needClusters && fallback ? fallback.clusters : clusters;
  const finalDrafts = needDrafts && fallback ? fallback.drafts : drafts;
  const finalBrandComparison = needSov && fallback ? fallback.brandComparison : brandComparison;
  const finalModelComparison = needSov && fallback ? fallback.modelComparison : modelComparison;
  const finalHistoricalTrend = needSov && fallback ? fallback.historicalTrend : historicalTrend;
  const finalLatestPilgrim = finalBrandComparison.find((b) => b.brand === "Pilgrim") || null;

  return {
    isServerless,
    snapshotFallback: Boolean(
      fallback &&
        ((needClusters && fallback.clusters.length > 0) ||
          (needSov && fallback.brandComparison.length > 0) ||
          (needDrafts && fallback.drafts.length > 0))
    ),
    configStatus: {
      geminiConfigured: Boolean(cfg.geminiApiKey),
      openaiConfigured: Boolean(cfg.openaiApiKey),
      perplexityConfigured: Boolean(cfg.perplexityApiKey),
      benchmarkModels: configuredModels,
    },
    kpis: {
      totalDiscussions,
      totalClusters: finalClusters.length,
      risingClusters: finalClusters.filter((c) => c.recent_7d_count > c.prev_7d_count).length,
      pilgrimProductsCount: products.length,
      brandArticlesCount,
      latestPilgrimMentionSov: finalLatestPilgrim ? finalLatestPilgrim.mentionSov : null,
      latestPilgrimCitationSov: finalLatestPilgrim ? finalLatestPilgrim.citationSov : null,
      pilgrimSovDelta:
        latestPilgrim && prevPilgrim
          ? Number((latestPilgrim.mentionSov - prevPilgrim.mentionSov).toFixed(1))
          : null,
      latestRun: latestSuccessfulRun,
    },
    clusters: finalClusters,
    products,
    drafts: finalDrafts,
    sovSummary: {
      brandComparison: finalBrandComparison,
      modelComparison: finalModelComparison,
      historicalTrend: finalHistoricalTrend,
      absentQuestions,
      topCitedDomains,
      recentResponses: parsedResponses.slice(0, 60),
    },
    runs,
  };
}
