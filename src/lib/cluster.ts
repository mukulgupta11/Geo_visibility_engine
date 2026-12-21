import type { DatabaseSync } from "node:sqlite";
import { cosineSimilarity, l2Normalize, type AiClient } from "./ai";

export interface ClusterSummary {
  processed: number;
  relevantQuestions: number;
  newClusters: number;
  mergedIntoExisting: number;
  totalClusters: number;
  retries: number;
}

const VALID_INTENTS = new Set(["question", "complaint", "discovery", "comparison", "routine", "purchase"]);

function slugifyKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .trim()
    .split(/\s+/)
    .slice(0, 8)
    .join("-");
}

function areIntentsCompatible(intentA: string, intentB: string): boolean {
  if (intentA === intentB) return true;
  // Never merge direct comparisons with general complaints or routines
  if (intentA === "comparison" || intentB === "comparison") return false;
  if (intentA === "complaint" || intentB === "complaint") return false;
  return true;
}

function updateCentroid(oldVec: number[], oldCount: number, newVec: number[]): number[] {
  if (oldVec.length === 0 || oldVec.length !== newVec.length) return newVec;
  const n = Math.max(1, oldCount);
  const combined = oldVec.map((v, idx) => (v * n + newVec[idx]) / (n + 1));
  return l2Normalize(combined);
}

export function recomputeClusterMetrics(db: DatabaseSync): void {
  const clusters = db.prepare("SELECT id FROM question_clusters").all() as Array<{ id: number }>;
  const nowMs = Date.now();
  const d7Ago = new Date(nowMs - 7 * 86400 * 1000).toISOString();
  const d14Ago = new Date(nowMs - 14 * 86400 * 1000).toISOString();

  const statsStmt = db.prepare(`
    SELECT
      COUNT(DISTINCT id) AS mentions,
      SUM(CASE WHEN published_at >= ? THEN 1 ELSE 0 END) AS recent_7d,
      SUM(CASE WHEN published_at >= ? AND published_at < ? THEN 1 ELSE 0 END) AS prev_7d,
      MAX(published_at) AS latest_date
    FROM discussions
    WHERE cluster_id = ? AND is_relevant = 1
  `);

  const urlsStmt = db.prepare(`
    SELECT url
    FROM discussions
    WHERE cluster_id = ? AND is_relevant = 1
    ORDER BY score DESC, published_at DESC
    LIMIT 3
  `);

  const updateStmt = db.prepare(`
    UPDATE question_clusters
    SET mentions_count = ?, recent_7d_count = ?, prev_7d_count = ?, latest_date = ?, example_urls_json = ?, updated_at = ?
    WHERE id = ?
  `);

  const nowIso = new Date().toISOString();
  for (const c of clusters) {
    const row = statsStmt.get(d7Ago, d14Ago, d7Ago, c.id) as {
      mentions: number;
      recent_7d: number | null;
      prev_7d: number | null;
      latest_date: string | null;
    };
    const urls = (urlsStmt.all(c.id) as Array<{ url: string }>).map((u) => u.url);
    updateStmt.run(
      row.mentions || 0,
      row.recent_7d || 0,
      row.prev_7d || 0,
      (row.latest_date || nowIso).slice(0, 10),
      JSON.stringify(urls),
      nowIso,
      c.id
    );
  }
}

export async function extractAndClusterDiscussions(
  db: DatabaseSync,
  aiClient: AiClient,
  opts: { maxUnprocessed?: number } = {}
): Promise<ClusterSummary> {
  const limit = opts.maxUnprocessed ?? 180;
  const unprocessed = db
    .prepare(`
      SELECT id, external_id, subreddit, title, body, published_at
      FROM discussions
      WHERE processed_at IS NULL AND is_relevant = 1
      ORDER BY published_at DESC
      LIMIT ?
    `)
    .all(limit) as Array<{
      id: number;
      external_id: string;
      subreddit: string;
      title: string;
      body: string;
      published_at: string;
    }>;

  const summary: ClusterSummary = {
    processed: 0,
    relevantQuestions: 0,
    newClusters: 0,
    mergedIntoExisting: 0,
    totalClusters: 0,
    retries: 0,
  };

  if (unprocessed.length === 0) {
    recomputeClusterMetrics(db);
    summary.totalClusters = (
      db.prepare("SELECT COUNT(*) as c FROM question_clusters WHERE mentions_count > 0").get() as { c: number }
    ).c;
    return summary;
  }

  const { results, retries: extractRetries } = await aiClient.extractQuestionsBatch(unprocessed);
  summary.retries += extractRetries;

  const byExtId = new Map(results.map((r) => [r.external_id, r]));
  const nowIso = new Date().toISOString();

  const relevantItems: Array<{
    id: number;
    external_id: string;
    extracted_question: string;
    consumer_intent: string;
    main_topic: string;
    published_at: string;
  }> = [];

  const markIrrelevant = db.prepare(
    "UPDATE discussions SET is_relevant = 0, processed_at = ? WHERE id = ?"
  );

  for (const row of unprocessed) {
    const ext = byExtId.get(row.external_id);
    if (!ext || !ext.is_relevant_question || !ext.extracted_question?.trim()) {
      markIrrelevant.run(nowIso, row.id);
      summary.processed++;
      continue;
    }
    const intent = VALID_INTENTS.has(ext.consumer_intent) ? ext.consumer_intent : "question";
    const question = ext.extracted_question.trim().replace(/\s+/g, " ");
    const topic = (ext.main_topic || "hair fall").trim().toLowerCase();
    relevantItems.push({
      id: row.id,
      external_id: row.external_id,
      extracted_question: question,
      consumer_intent: intent,
      main_topic: topic,
      published_at: row.published_at,
    });
    summary.processed++;
    summary.relevantQuestions++;
  }

  if (relevantItems.length > 0) {
    const { vectors, retries: embRetries } = await aiClient.embedTexts(
      relevantItems.map((item) => `${item.extracted_question} [${item.main_topic}]`)
    );
    summary.retries += embRetries;

    const existingClusters = (
      db
        .prepare(
          "SELECT id, representative_question, normalized_key, primary_intent, main_topic, centroid_json, mentions_count, latest_date FROM question_clusters"
        )
        .all() as Array<{
        id: number;
        representative_question: string;
        normalized_key: string;
        primary_intent: string;
        main_topic: string;
        centroid_json: string | null;
        mentions_count: number;
        latest_date: string;
      }>
    ).map((c) => ({
      ...c,
      centroid: c.centroid_json ? (JSON.parse(c.centroid_json) as number[]) : [],
    }));

    const insertCluster = db.prepare(`
      INSERT INTO question_clusters (
        representative_question, normalized_key, primary_intent, main_topic, centroid_json,
        mentions_count, latest_date, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
    `);

    const updateClusterCentroid = db.prepare(
      "UPDATE question_clusters SET centroid_json = ?, updated_at = ? WHERE id = ?"
    );

    const assignDiscussion = db.prepare(`
      UPDATE discussions
      SET extracted_question = ?, consumer_intent = ?, main_topic = ?, cluster_id = ?, processed_at = ?
      WHERE id = ?
    `);

    for (let idx = 0; idx < relevantItems.length; idx++) {
      const item = relevantItems[idx];
      const vec = vectors[idx] || [];
      let bestCluster: (typeof existingClusters)[number] | null = null;
      let bestSim = 0;

      for (const c of existingClusters) {
        if (!areIntentsCompatible(item.consumer_intent, c.primary_intent)) continue;
        const sim = vec.length > 0 && c.centroid.length > 0 ? cosineSimilarity(vec, c.centroid) : 0;
        const threshold = item.consumer_intent === c.primary_intent ? 0.80 : 0.86;
        if (sim >= threshold && sim > bestSim) {
          bestSim = sim;
          bestCluster = c;
        }
      }

      if (bestCluster) {
        const updatedCentroid = updateCentroid(bestCluster.centroid, bestCluster.mentions_count, vec);
        bestCluster.centroid = updatedCentroid;
        bestCluster.mentions_count += 1;
        updateClusterCentroid.run(JSON.stringify(updatedCentroid), nowIso, bestCluster.id);
        assignDiscussion.run(
          item.extracted_question,
          item.consumer_intent,
          item.main_topic,
          bestCluster.id,
          nowIso,
          item.id
        );
        summary.mergedIntoExisting++;
      } else {
        const baseKey = slugifyKey(`${item.consumer_intent}-${item.extracted_question}`) || `cluster-${Date.now()}`;
        let uniqueKey = baseKey;
        let suffix = 1;
        while (existingClusters.some((c) => c.normalized_key === uniqueKey)) {
          uniqueKey = `${baseKey}-${++suffix}`;
        }

        const inserted = insertCluster.run(
          item.extracted_question,
          uniqueKey,
          item.consumer_intent,
          item.main_topic,
          JSON.stringify(vec),
          item.published_at.slice(0, 10),
          nowIso,
          nowIso
        );
        const newId = Number(inserted.lastInsertRowid);
        existingClusters.push({
          id: newId,
          representative_question: item.extracted_question,
          normalized_key: uniqueKey,
          primary_intent: item.consumer_intent,
          main_topic: item.main_topic,
          centroid_json: JSON.stringify(vec),
          centroid: vec,
          mentions_count: 1,
          latest_date: item.published_at.slice(0, 10),
        });
        assignDiscussion.run(
          item.extracted_question,
          item.consumer_intent,
          item.main_topic,
          newId,
          nowIso,
          item.id
        );
        summary.newClusters++;
      }
    }
  }

  recomputeClusterMetrics(db);
  summary.totalClusters = (
    db.prepare("SELECT COUNT(*) as c FROM question_clusters WHERE mentions_count > 0").get() as { c: number }
  ).c;

  return summary;
}
