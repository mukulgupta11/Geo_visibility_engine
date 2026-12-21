import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AiClient } from "./ai";
import { getAiConfig } from "./config";
import { ensureWritablePath } from "./db";

const PROHIBITED_CLAIM_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "Claims to cure hair loss/fall", regex: /\bcur(?:e|es|ing|ed)\s+(?:hair\s*(?:loss|fall)|baldness|alopecia)\b/i },
  { label: "Claims to regrow hair", regex: /\bregrow(?:s|ing|n)?\s+(?:new\s+)?hair\b/i },
  { label: "Claims to treat alopecia/medical condition", regex: /\b(?:treat|treats|treating|reverses?)\s+(?:alopecia|androgenetic|baldness|medical\s+hair\s+loss)\b/i },
  { label: "Guarantees hair growth/results", regex: /\bguarantee[sd]?\s+(?:hair\s+(?:growth|regrowth)|results|to\s+stop\s+hair\s*fall)\b/i },
  { label: "Unverified clinical cure/efficacy claim", regex: /\bclinically\s+(?:proven|cures|regrows|stops\s+hair\s*loss)\b/i },
];

export function validateContentSafety(markdown: string): { passed: boolean; issues: string[] } {
  const issues: string[] = [];
  for (const rule of PROHIBITED_CLAIM_PATTERNS) {
    if (rule.regex.test(markdown)) {
      issues.push(rule.label);
    }
  }
  return { passed: issues.length === 0, issues };
}

function chooseContentType(intent: string, index: number): "faq" | "blog" | "comparison" {
  if (intent === "comparison") return "comparison";
  if (intent === "question" || intent === "purchase") return index === 0 ? "faq" : "blog";
  if (index === 2) return "comparison";
  return index === 0 ? "faq" : "blog";
}

function toSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .trim()
    .split(/\s+/)
    .slice(0, 8)
    .join("-");
}

export async function generateTopContentDrafts(
  db: DatabaseSync,
  aiClient: AiClient,
  opts: { outputDir?: string; limit?: number; force?: boolean } = {}
): Promise<{ generated: number; retries: number; files: string[] }> {
  const cfg = getAiConfig();
  const outputDir = path.dirname(
    ensureWritablePath(path.resolve(process.cwd(), opts.outputDir || "output/content", ".keep"))
  );
  const limit = opts.limit ?? 3;

  const topClusters = db
    .prepare(`
      SELECT id, representative_question, primary_intent, main_topic, mentions_count,
             latest_date, example_urls_json, matched_products_json, opportunity_score, opportunity_reason
      FROM question_clusters
      WHERE mentions_count > 0
      ORDER BY opportunity_score DESC, mentions_count DESC
      LIMIT ?
    `)
    .all(limit) as Array<{
      id: number;
      representative_question: string;
      primary_intent: string;
      main_topic: string;
      mentions_count: number;
      latest_date: string;
      example_urls_json: string;
      matched_products_json: string;
      opportunity_score: number;
      opportunity_reason: string;
    }>;

  const existingByCluster = new Set(
    (db.prepare("SELECT cluster_id FROM content_drafts").all() as Array<{ cluster_id: number }>).map(
      (r) => r.cluster_id
    )
  );

  const upsertDraft = db.prepare(`
    INSERT INTO content_drafts (
      cluster_id, content_type, title, slug, markdown, file_path,
      safety_passed, safety_issues_json, review_status, generated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', ?)
    ON CONFLICT(cluster_id) DO UPDATE SET
      content_type = excluded.content_type,
      title = excluded.title,
      markdown = excluded.markdown,
      file_path = excluded.file_path,
      safety_passed = excluded.safety_passed,
      safety_issues_json = excluded.safety_issues_json,
      generated_at = excluded.generated_at
  `);

  let generated = 0;
  let totalRetries = 0;
  const files: string[] = [];

  // Clean old files in output/content only when regenerating the full top-3 set
  for (let idx = 0; idx < topClusters.length; idx++) {
    const cluster = topClusters[idx];
    const sourceUrls = JSON.parse(cluster.example_urls_json || "[]") as string[];
    const products = JSON.parse(cluster.matched_products_json || "[]") as Array<{
      title: string;
      url: string;
      product_type: string;
    }>;
    const contentType = chooseContentType(cluster.primary_intent, idx);
    const slug = `${String(idx + 1).padStart(2, "0")}-${toSlug(cluster.representative_question) || `draft-${cluster.id}`}`;
    const filePath = path.join(outputDir, `${slug}.md`);

    if (!opts.force && existingByCluster.has(cluster.id) && fs.existsSync(filePath)) {
      files.push(filePath);
      continue;
    }

    const discussions = db
      .prepare("SELECT title, url, published_at FROM discussions WHERE cluster_id = ? ORDER BY score DESC LIMIT 5")
      .all(cluster.id) as Array<{ title: string; url: string; published_at: string }>;

    const systemInstruction = `You are a brand content strategist for Pilgrim (discoverpilgrim.com) writing GEO/AEO-ready educational content.
CRITICAL SAFETY AND HONESTY RULES:
1. NEVER make medical or curative claims. NEVER write phrases like "cures hair loss", "regrows hair", "treats alopecia", "guarantees hair growth", or "clinically proven to cure/regrow".
2. Treat Reddit consumer threads ONLY as consumer questions/experience signals, never as scientific proof.
3. NEVER invent product ingredients, concentrations, prices, or clinical trials not provided in the verified product records below.
4. Keep the tone helpful, balanced, answer-first for AI engines, and clearly grounded.`;

    const prompt = `Write a clean Markdown ${contentType.toUpperCase()} draft answering this real consumer question cluster.

Required Markdown structure (include every section clearly):
# <Proposed Title>
- **Content Type:** ${contentType}
- **Review Status:** pending_review (Requires human brand & compliance review before publishing)
- **Target Consumer Question:** ${cluster.representative_question}
- **Why This Topic Matters:** (Explain using the real stats: ${cluster.mentions_count} consumer discussions, latest ${cluster.latest_date}, opportunity score ${cluster.opportunity_score}, rationale: ${cluster.opportunity_reason})

## Direct Answer
(Clear, concise, answer-first explanation directly addressing the consumer's question without medical claims)

## Practical Guidance & Routine Considerations
(Evidence-grounded educational breakdown; note when consulting a dermatologist is appropriate for persistent shedding)

## Relevant Pilgrim Products
${products.length > 0 ? products.map((p) => `- [${p.title}](${p.url}) (${p.product_type})`).join("\n") : "- Cite only if directly relevant; otherwise focus on category education"}

## Consumer Discussion Signals (Research References)
${(discussions.length > 0 ? discussions.map((d) => `- [${d.title}](${d.url}) (${d.published_at.slice(0, 10)})`) : sourceUrls.map((u) => `- ${u}`)).join("\n")}

## Sources & References
List every verified Pilgrim URL and Reddit discussion URL cited above.`;

    let gen = await aiClient.generateText({
      model: cfg.geminiDraftModel,
      prompt,
      systemInstruction,
    });
    totalRetries += gen.retries;

    let safety = validateContentSafety(gen.text);
    if (!safety.passed) {
      // One strict corrective pass removing flagged phrases
      gen = await aiClient.generateText({
        model: cfg.geminiDraftModel,
        prompt: `Rewrite the Markdown draft below so it strictly removes all prohibited medical claims (${safety.issues.join(
          ", "
        )}). Do not claim hair regrowth, curing hair loss, or treating alopecia. Preserve all verified source URLs and structure.\n\n${gen.text}`,
        systemInstruction,
      });
      totalRetries += gen.retries;
      safety = validateContentSafety(gen.text);
    }

    const titleLine = gen.text.split("\n").find((l) => l.startsWith("# "));
    const title = titleLine ? titleLine.replace(/^#\s+/, "").trim() : cluster.representative_question;

    fs.writeFileSync(filePath, gen.text + "\n", "utf8");
    upsertDraft.run(
      cluster.id,
      contentType,
      title,
      slug,
      gen.text,
      path.relative(process.cwd(), filePath),
      safety.passed ? 1 : 0,
      JSON.stringify(safety.issues),
      new Date().toISOString()
    );

    generated++;
    files.push(filePath);
  }

  // Keep output/content aligned with the current top drafts
  if (files.length > 0) {
    const keepSet = new Set(files.map((f) => path.basename(f)));
    for (const existing of fs.readdirSync(outputDir)) {
      if (existing.endsWith(".md") && !keepSet.has(existing)) {
        fs.unlinkSync(path.join(outputDir, existing));
      }
    }
  }

  return { generated, retries: totalRetries, files };
}
