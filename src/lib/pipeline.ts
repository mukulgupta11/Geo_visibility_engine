import type { DatabaseSync } from "node:sqlite";
import { createGeminiClient, type AiClient } from "./ai";
import { buildConfiguredAdapters, runShareOfVoiceBenchmark, sanitizeErrorMessage, type ModelAdapter } from "./benchmark";
import { extractAndClusterDiscussions } from "./cluster";
import { getAiConfig } from "./config";
import { generateTopContentDrafts } from "./content";
import { exportQuestionsCsv, exportShareOfVoiceCsv } from "./export";
import type { fetchWithRetry } from "./http";
import { ingestRedditDiscussions } from "./ingest";
import { scoreOpportunities } from "./opportunities";
import { syncPilgrimKnowledgeBase } from "./products";

export type PipelineStep = "all" | "ingest" | "benchmark" | "export";

export interface PipelineRunResult {
  runId: number;
  status: "success" | "partial" | "failed";
  ingestedCount: number;
  newDiscussionsCount: number;
  extractedQuestionsCount: number;
  benchmarkSuccessCount: number;
  benchmarkFailCount: number;
  retriesCount: number;
  questionsCsvRows: number;
  sovCsvRows: number;
  draftsGenerated: number;
  notes: string[];
  errors: string[];
}

export async function runWeeklyPipeline(
  db: DatabaseSync,
  opts: {
    step?: PipelineStep;
    runType?: "weekly" | "ingest" | "benchmark" | "manual";
    aiClient?: AiClient;
    adapters?: ModelAdapter[];
    fetcher?: typeof fetchWithRetry;
    pagesPerSubreddit?: number;
    enrichLimit?: number;
    maxUnprocessed?: number;
    skipDrafts?: boolean;
    quickMode?: boolean;
    skipPace?: boolean;
    forceDrafts?: boolean;
    existingRunId?: number;
    questionIds?: string[];
    finalizeRun?: boolean;
  } = {}
): Promise<PipelineRunResult> {
  const step = opts.step ?? "all";
  const runType = opts.runType ?? (step === "all" ? "weekly" : step === "export" ? "manual" : step);
  const startedAt = new Date().toISOString();
  const runDate = startedAt.slice(0, 10);
  const finalizeRun = opts.finalizeRun ?? true;

  let runId: number;
  if (opts.existingRunId && opts.existingRunId > 0) {
    runId = opts.existingRunId;
  } else {
    const insertRun = db.prepare(`
      INSERT INTO runs (run_type, run_date, started_at, status)
      VALUES (?, ?, ?, 'running')
    `);
    runId = Number(insertRun.run(runType, runDate, startedAt).lastInsertRowid);
  }

  const notes: string[] = [];
  const errors: string[] = [];
  let ingestedCount = 0;
  let newDiscussionsCount = 0;
  let extractedQuestionsCount = 0;
  let benchmarkSuccessCount = 0;
  let benchmarkFailCount = 0;
  let retriesCount = 0;
  let draftsGenerated = 0;

  let aiClient = opts.aiClient;
  if (!aiClient) {
    const cfg = getAiConfig();
    if (cfg.geminiApiKey) {
      aiClient = createGeminiClient(cfg.geminiApiKey, { quickMode: opts.quickMode });
    } else {
      notes.push("GEMINI_API_KEY is not set; skipping AI question extraction, drafting, and Gemini benchmarking.");
    }
  }

  try {
    if (step === "all" || step === "ingest") {
      const existingProductCount = (
        db.prepare("SELECT COUNT(*) as c FROM pilgrim_products").get() as { c: number }
      ).c;

      const shouldSyncPilgrim = !opts.quickMode || existingProductCount === 0;
      const [pilgrimRes, ingestRes] = await Promise.all([
        shouldSyncPilgrim
          ? syncPilgrimKnowledgeBase(db, {
              enrichLimit: opts.enrichLimit ?? (opts.quickMode ? 0 : 12),
              fetcher: opts.fetcher,
              quickMode: opts.quickMode,
            })
          : Promise.resolve(null),
        ingestRedditDiscussions(db, runId, {
          fetcher: opts.fetcher,
          pagesPerSubreddit: opts.pagesPerSubreddit ?? (opts.quickMode ? 1 : 4),
          quickMode: opts.quickMode,
        }),
      ]);

      if (pilgrimRes) {
        retriesCount += pilgrimRes.retries;
        errors.push(...pilgrimRes.errors);
        notes.push(
          `Pilgrim catalog synced: ${pilgrimRes.productsDiscovered} hair-care products (${pilgrimRes.productsEnriched} newly enriched), ${pilgrimRes.articlesDiscovered} brand articles.`
        );
      } else {
        notes.push(`Pilgrim catalog ready (${existingProductCount} cached SKUs).`);
      }

      ingestedCount = ingestRes.relevant;
      newDiscussionsCount = ingestRes.inserted;
      retriesCount += ingestRes.retries;
      errors.push(...ingestRes.errors);
      notes.push(
        `Reddit ingestion: scanned ${ingestRes.fetched} posts, ${ingestRes.relevant} hair-relevant (${ingestRes.inserted} new, ${ingestRes.updated} existing updated).`
      );

      if (aiClient) {
        try {
          const clusterRes = await extractAndClusterDiscussions(db, aiClient, {
            maxUnprocessed: opts.maxUnprocessed ?? (opts.quickMode ? 8 : 180),
          });
          extractedQuestionsCount = clusterRes.relevantQuestions;
          retriesCount += clusterRes.retries;
          notes.push(
            `Clustering: ${clusterRes.processed} processed, ${clusterRes.newClusters} new clusters, ${clusterRes.mergedIntoExisting} merged (${clusterRes.totalClusters} total clusters).`
          );
        } catch (err) {
          errors.push(`AI clustering skipped: ${sanitizeErrorMessage(err)}`);
        }
      }

      const scoredCount = scoreOpportunities(db);
      if (scoredCount > 0) {
        notes.push(`Opportunity scoring updated for ${scoredCount} clusters.`);
      }

      if (aiClient && !opts.skipDrafts && !opts.quickMode) {
        try {
          const draftRes = await generateTopContentDrafts(db, aiClient, { force: opts.forceDrafts });
          draftsGenerated = draftRes.generated;
          retriesCount += draftRes.retries;
          notes.push(`Content drafts: ${draftRes.generated} newly generated (${draftRes.files.length} active drafts in output/content).`);
        } catch (err) {
          errors.push(`Draft generation skipped: ${sanitizeErrorMessage(err)}`);
        }
      }
    }

    if (step === "all" || step === "benchmark") {
      const adapters = opts.adapters ?? buildConfiguredAdapters(aiClient, { quickMode: opts.quickMode });
      const benchRes = await runShareOfVoiceBenchmark(db, runId, runDate, {
        adapters,
        skipPace: opts.skipPace ?? opts.quickMode,
        concurrency: opts.quickMode ? 3 : 1,
        questionIds: opts.questionIds,
      });
      retriesCount += benchRes.retries;
      notes.push(...benchRes.notes);
    }

    const agg = db
      .prepare(`
        SELECT
          SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS ok,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS fail
        FROM benchmark_responses
        WHERE run_id = ?
      `)
      .get(runId) as { ok: number | null; fail: number | null };
    benchmarkSuccessCount = agg.ok || 0;
    benchmarkFailCount = agg.fail || 0;

    if (!finalizeRun) {
      db.prepare(`
        UPDATE runs
        SET benchmark_success_count = ?, benchmark_fail_count = ?, retries_count = retries_count + ?
        WHERE id = ?
      `).run(benchmarkSuccessCount, benchmarkFailCount, retriesCount, runId);

      return {
        runId,
        status: "partial",
        ingestedCount,
        newDiscussionsCount,
        extractedQuestionsCount,
        benchmarkSuccessCount,
        benchmarkFailCount,
        retriesCount,
        questionsCsvRows: 0,
        sovCsvRows: 0,
        draftsGenerated,
        notes,
        errors,
      };
    }

    const qCsv = exportQuestionsCsv(db);
    const sCsv = exportShareOfVoiceCsv(db);

    const status: "success" | "partial" | "failed" =
      errors.length === 0 && benchmarkFailCount === 0
        ? "success"
        : ingestedCount > 0 || benchmarkSuccessCount > 0 || qCsv.rowCount > 0 || sCsv.rowCount > 0
          ? "partial"
          : "failed";

    db.prepare(`
      UPDATE runs
      SET finished_at = ?, status = ?, ingested_count = CASE WHEN ingested_count > 0 THEN ingested_count ELSE ? END,
          new_discussions_count = CASE WHEN new_discussions_count > 0 THEN new_discussions_count ELSE ? END,
          extracted_questions_count = CASE WHEN extracted_questions_count > 0 THEN extracted_questions_count ELSE ? END,
          benchmark_success_count = ?, benchmark_fail_count = ?,
          retries_count = retries_count + ?, error_summary = ?
      WHERE id = ?
    `).run(
      new Date().toISOString(),
      status,
      ingestedCount,
      newDiscussionsCount,
      extractedQuestionsCount,
      benchmarkSuccessCount,
      benchmarkFailCount,
      retriesCount,
      errors.length > 0 ? errors.join(" | ").slice(0, 1000) : notes.join(" | ").slice(0, 1000),
      runId
    );

    return {
      runId,
      status,
      ingestedCount,
      newDiscussionsCount,
      extractedQuestionsCount,
      benchmarkSuccessCount,
      benchmarkFailCount,
      retriesCount,
      questionsCsvRows: qCsv.rowCount,
      sovCsvRows: sCsv.rowCount,
      draftsGenerated,
      notes,
      errors,
    };
  } catch (err) {
    const cleanErr = sanitizeErrorMessage(err);
    errors.push(cleanErr);
    db.prepare(`
      UPDATE runs
      SET finished_at = ?, status = 'failed', ingested_count = ?, new_discussions_count = ?,
          extracted_questions_count = ?, benchmark_success_count = ?, benchmark_fail_count = ?,
          retries_count = ?, error_summary = ?
      WHERE id = ?
    `).run(
      new Date().toISOString(),
      ingestedCount,
      newDiscussionsCount,
      extractedQuestionsCount,
      benchmarkSuccessCount,
      benchmarkFailCount,
      retriesCount,
      errors.join(" | ").slice(0, 1000),
      runId
    );
    throw err;
  }
}
