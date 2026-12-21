import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FIXED_BENCHMARK_QUESTIONS, loadLocalEnv } from "./config";

let cachedDb: DatabaseSync | null = null;
let cachedPath: string | null = null;

export function ensureWritablePath(targetPath: string): string {
  if (targetPath === ":memory:") return targetPath;
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.accessSync(path.dirname(targetPath), fs.constants.W_OK);
    return targetPath;
  } catch {
    const rel = path.relative(process.cwd(), targetPath);
    const fallback = path.join(
      os.tmpdir(),
      "pilgrim-geo",
      rel.startsWith("..") ? path.basename(targetPath) : rel
    );
    fs.mkdirSync(path.dirname(fallback), { recursive: true });
    return fallback;
  }
}

export function getDbPath(): string {
  loadLocalEnv();
  const configured = process.env.DATABASE_PATH?.trim();
  if (configured) {
    return path.resolve(process.cwd(), configured);
  }
  return path.join(process.cwd(), "data", "pilgrim.db");
}

export function getDb(customPath?: string): DatabaseSync {
  const requestedPath =
    customPath === ":memory:" ? ":memory:" : customPath ? path.resolve(customPath) : getDbPath();
  const targetPath = ensureWritablePath(requestedPath);
  if (cachedDb && cachedPath === targetPath) {
    return cachedDb;
  }
  if (cachedDb) {
    cachedDb.close();
    cachedDb = null;
  }

  const db = new DatabaseSync(targetPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  initSchema(db);
  cachedDb = db;
  cachedPath = targetPath;
  return db;
}

export function closeDb(): void {
  if (cachedDb) {
    cachedDb.close();
    cachedDb = null;
    cachedPath = null;
  }
}

export function markStaleRunsFailed(db: DatabaseSync, maxAgeMs = 120_000): number {
  const cutoffIso = new Date(Date.now() - maxAgeMs).toISOString();
  const nowIso = new Date().toISOString();
  const res = db
    .prepare(`
      UPDATE runs
      SET status = 'failed',
          finished_at = COALESCE(finished_at, ?),
          error_summary = COALESCE(error_summary, 'Execution interrupted or exceeded serverless timeout')
      WHERE status = 'running' AND started_at < ?
    `)
    .run(nowIso, cutoffIso);
  return Number(res.changes || 0);
}

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_type TEXT NOT NULL,
      run_date TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,
      ingested_count INTEGER NOT NULL DEFAULT 0,
      new_discussions_count INTEGER NOT NULL DEFAULT 0,
      extracted_questions_count INTEGER NOT NULL DEFAULT 0,
      benchmark_success_count INTEGER NOT NULL DEFAULT 0,
      benchmark_fail_count INTEGER NOT NULL DEFAULT 0,
      retries_count INTEGER NOT NULL DEFAULT 0,
      error_summary TEXT
    );

    CREATE TABLE IF NOT EXISTS question_clusters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      representative_question TEXT NOT NULL,
      normalized_key TEXT NOT NULL UNIQUE,
      primary_intent TEXT NOT NULL,
      main_topic TEXT NOT NULL,
      centroid_json TEXT,
      mentions_count INTEGER NOT NULL DEFAULT 0,
      recent_7d_count INTEGER NOT NULL DEFAULT 0,
      prev_7d_count INTEGER NOT NULL DEFAULT 0,
      latest_date TEXT NOT NULL,
      example_urls_json TEXT NOT NULL DEFAULT '[]',
      pilgrim_relevance_score REAL NOT NULL DEFAULT 0,
      brand_coverage_gap REAL NOT NULL DEFAULT 1,
      matched_products_json TEXT NOT NULL DEFAULT '[]',
      matched_articles_json TEXT NOT NULL DEFAULT '[]',
      opportunity_score REAL NOT NULL DEFAULT 0,
      opportunity_reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS discussions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_id TEXT NOT NULL UNIQUE,
      platform TEXT NOT NULL,
      subreddit TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      published_at TEXT NOT NULL,
      collected_at TEXT NOT NULL,
      score INTEGER NOT NULL DEFAULT 0,
      num_comments INTEGER NOT NULL DEFAULT 0,
      extracted_question TEXT,
      consumer_intent TEXT,
      main_topic TEXT,
      is_relevant INTEGER NOT NULL DEFAULT 1,
      processed_at TEXT,
      cluster_id INTEGER REFERENCES question_clusters(id) ON DELETE SET NULL,
      first_run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS pilgrim_products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL DEFAULT 'hair_care',
      handle TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE,
      product_type TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      ingredients_json TEXT NOT NULL DEFAULT '[]',
      source_status TEXT NOT NULL,
      verified_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS brand_articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      verified_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS content_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cluster_id INTEGER NOT NULL UNIQUE REFERENCES question_clusters(id) ON DELETE CASCADE,
      content_type TEXT NOT NULL,
      title TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      markdown TEXT NOT NULL,
      file_path TEXT NOT NULL,
      safety_passed INTEGER NOT NULL DEFAULT 0,
      safety_issues_json TEXT NOT NULL DEFAULT '[]',
      review_status TEXT NOT NULL DEFAULT 'pending_review',
      generated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS benchmark_questions (
      id TEXT PRIMARY KEY,
      question TEXT NOT NULL,
      intent_type TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS benchmark_responses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      run_date TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      question_id TEXT NOT NULL REFERENCES benchmark_questions(id),
      question_text TEXT NOT NULL,
      status TEXT NOT NULL,
      raw_response TEXT,
      grounding_used INTEGER NOT NULL DEFAULT 0,
      mentioned_brands_json TEXT NOT NULL DEFAULT '[]',
      cited_brands_json TEXT NOT NULL DEFAULT '[]',
      citations_json TEXT NOT NULL DEFAULT '[]',
      error_message TEXT,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      retries INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(run_id, model, question_id)
    );

    CREATE INDEX IF NOT EXISTS idx_discussions_cluster ON discussions(cluster_id);
    CREATE INDEX IF NOT EXISTS idx_discussions_published ON discussions(published_at);
    CREATE INDEX IF NOT EXISTS idx_benchmark_run_model ON benchmark_responses(run_id, model);
  `);

  const insertQuestion = db.prepare(
    "INSERT OR IGNORE INTO benchmark_questions (id, question, intent_type, is_active) VALUES (?, ?, ?, 1)"
  );
  for (const q of FIXED_BENCHMARK_QUESTIONS) {
    insertQuestion.run(q.id, q.question, q.intent_type);
  }
}
