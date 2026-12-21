import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { TRACKED_BRANDS } from "./config";

export function escapeCsvCell(value: string | number | null | undefined): string {
  const str = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsv(headers: string[], rows: Array<Array<string | number>>): string {
  const lines = [headers.map(escapeCsvCell).join(",")];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(","));
  }
  return lines.join("\n") + "\n";
}

export function exportQuestionsCsv(db: DatabaseSync, outPath = "output/questions.csv"): {
  filePath: string;
  rowCount: number;
} {
  const resolved = path.resolve(process.cwd(), outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  const clusters = db
    .prepare(`
      SELECT id, representative_question, mentions_count, latest_date, example_urls_json
      FROM question_clusters
      WHERE mentions_count > 0
      ORDER BY opportunity_score DESC, mentions_count DESC, latest_date DESC
      LIMIT 30
    `)
    .all() as Array<{
      id: number;
      representative_question: string;
      mentions_count: number;
      latest_date: string;
      example_urls_json: string;
    }>;

  const rows = clusters.map((c) => {
    const urls = JSON.parse(c.example_urls_json || "[]") as string[];
    return [
      c.id,
      c.representative_question,
      c.mentions_count,
      c.latest_date.slice(0, 10),
      urls.join(" | "),
    ];
  });

  const csv = toCsv(["group_id", "question", "mentions", "latest_date", "example_urls"], rows);
  fs.writeFileSync(resolved, csv, "utf8");
  return { filePath: resolved, rowCount: rows.length };
}

export function exportShareOfVoiceCsv(db: DatabaseSync, outPath = "output/share_of_voice.csv"): {
  filePath: string;
  rowCount: number;
} {
  const resolved = path.resolve(process.cwd(), outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  const responses = db
    .prepare(`
      SELECT run_id, run_date, model, mentioned_brands_json
      FROM benchmark_responses
      WHERE status = 'success'
      ORDER BY run_id ASC, model ASC, question_id ASC
    `)
    .all() as Array<{
      run_id: number;
      run_date: string;
      model: string;
      mentioned_brands_json: string;
    }>;

  // Group strictly by (run_id, model) to preserve every historical run without overwriting
  const groups = new Map<
    string,
    { runDate: string; model: string; total: number; counts: Map<string, number> }
  >();

  for (const r of responses) {
    const key = `${r.run_id}::${r.model}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        runDate: r.run_date.slice(0, 10),
        model: r.model,
        total: 0,
        counts: new Map(TRACKED_BRANDS.map((b) => [b, 0])),
      };
      groups.set(key, group);
    }
    group.total++;
    const mentioned = JSON.parse(r.mentioned_brands_json || "[]") as string[];
    for (const brand of mentioned) {
      if (group.counts.has(brand)) {
        group.counts.set(brand, (group.counts.get(brand) || 0) + 1);
      }
    }
  }

  const rows: Array<Array<string | number>> = [];
  for (const group of groups.values()) {
    for (const brand of TRACKED_BRANDS) {
      rows.push([
        group.runDate,
        group.model,
        brand,
        group.counts.get(brand) || 0,
        group.total,
      ]);
    }
  }

  const csv = toCsv(
    ["run_date", "model", "brand", "answers_mentioning", "total_questions"],
    rows
  );
  fs.writeFileSync(resolved, csv, "utf8");
  return { filePath: resolved, rowCount: rows.length };
}
