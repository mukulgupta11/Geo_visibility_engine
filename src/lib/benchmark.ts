import type { DatabaseSync } from "node:sqlite";
import { isGroundingUnsupportedError, type AiClient } from "./ai";
import { BRAND_MATCHERS, TRACKED_BRANDS, getAiConfig, type TrackedBrand } from "./config";
import { fetchWithRetry, sleep } from "./http";

export interface BenchmarkCitation {
  title: string;
  url: string;
}

export interface ModelAdapter {
  provider: "google" | "openai" | "perplexity";
  model: string;
  paceMs: number;
  ask(question: string): Promise<{
    rawResponse: string;
    groundingUsed: boolean;
    citations: BenchmarkCitation[];
    retries: number;
  }>;
}

export interface BenchmarkSummary {
  modelsAttempted: string[];
  successCount: number;
  failCount: number;
  retries: number;
  notes: string[];
}

export function detectMentionedBrands(text: string): TrackedBrand[] {
  if (!text) return [];
  return TRACKED_BRANDS.filter((brand) =>
    BRAND_MATCHERS[brand].aliases.some((re) => re.test(text))
  );
}

export function extractInlineUrls(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s)\]>,"']+/g) || [];
  return Array.from(new Set(matches.map((u) => u.replace(/[.,;:]+$/, ""))));
}

export function detectCitedBrands(citations: BenchmarkCitation[], rawResponse = ""): TrackedBrand[] {
  const urls = [
    ...citations.map((c) => c.url),
    ...extractInlineUrls(rawResponse),
  ].map((u) => u.toLowerCase());

  if (urls.length === 0) return [];
  return TRACKED_BRANDS.filter((brand) =>
    BRAND_MATCHERS[brand].domains.some((domain) => urls.some((u) => u.includes(domain)))
  );
}

export function sanitizeErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  // Strip any accidental bearer tokens or API keys in URLs/headers
  return msg
    .replace(/key=[A-Za-z0-9_\-]+/gi, "key=[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [REDACTED]")
    .slice(0, 300);
}

export function buildConfiguredAdapters(
  aiClient?: AiClient,
  opts: { quickMode?: boolean } = {}
): ModelAdapter[] {
  const cfg = getAiConfig();
  const adapters: ModelAdapter[] = [];

  if (aiClient) {
    const models = opts.quickMode ? [cfg.geminiFastModel] : cfg.geminiBenchmarkModels;
    for (const model of models) {
      let useGrounding = opts.quickMode
        ? cfg.geminiSearchGrounding === "true"
        : cfg.geminiSearchGrounding !== "false";
      let testedGrounding = false;
      const isFlashLite = model.includes("flash-lite");

      adapters.push({
        provider: "google",
        model,
        paceMs: opts.quickMode ? 0 : isFlashLite ? 4200 : 12500,
        async ask(question: string) {
          const prompt = `Answer this consumer hair-care question concisely and helpfully for a shopper in India, recommending relevant products or brands where appropriate and citing reliable sources when available:\n\n${question}`;
          if (useGrounding) {
            try {
              const res = await aiClient.generateText({
                model,
                prompt,
                enableSearchGrounding: true,
                noRetryOnGroundingError: cfg.geminiSearchGrounding === "auto",
              });
              testedGrounding = true;
              return {
                rawResponse: res.text,
                groundingUsed: res.groundingUsed,
                citations: res.citations,
                retries: res.retries,
              };
            } catch (err) {
              if (cfg.geminiSearchGrounding === "auto" && !testedGrounding && isGroundingUnsupportedError(err)) {
                useGrounding = false;
                testedGrounding = true;
              } else {
                throw err;
              }
            }
          }

          const fallback = await aiClient.generateText({
            model,
            prompt,
            enableSearchGrounding: false,
          });
          return {
            rawResponse: fallback.text,
            groundingUsed: false,
            citations: fallback.citations,
            retries: fallback.retries,
          };
        },
      });
    }
  }

  if (cfg.openaiApiKey) {
    const openaiModel = cfg.openaiBenchmarkModel;
    adapters.push({
      provider: "openai",
      model: openaiModel,
      paceMs: 1200,
      async ask(question: string) {
        const { response, retries } = await fetchWithRetry("https://api.openai.com/v1/responses", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${cfg.openaiApiKey}`,
          },
          body: JSON.stringify({
            model: openaiModel,
            input: `Answer this hair-care shopper question for India concisely, naming relevant brands and citing sources:\n\n${question}`,
            tools: [{ type: "web_search" }],
          }),
        });
        if (!response.ok) {
          throw new Error(`OpenAI API HTTP ${response.status}`);
        }
        const data = (await response.json()) as {
          output_text?: string;
          output?: Array<{
            content?: Array<{
              text?: string;
              annotations?: Array<{ type?: string; url?: string; title?: string }>;
            }>;
          }>;
        };
        const textParts: string[] = [];
        const citations: BenchmarkCitation[] = [];
        for (const item of data.output || []) {
          for (const part of item.content || []) {
            if (part.text) textParts.push(part.text);
            for (const ann of part.annotations || []) {
              if (ann.url) {
                citations.push({ title: ann.title || ann.url, url: ann.url });
              }
            }
          }
        }
        return {
          rawResponse: (data.output_text || textParts.join("\n")).trim(),
          groundingUsed: citations.length > 0,
          citations,
          retries,
        };
      },
    });
  }

  if (cfg.perplexityApiKey) {
    const pplxModel = cfg.perplexityBenchmarkModel;
    adapters.push({
      provider: "perplexity",
      model: pplxModel,
      paceMs: 1200,
      async ask(question: string) {
        const { response, retries } = await fetchWithRetry("https://api.perplexity.ai/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${cfg.perplexityApiKey}`,
          },
          body: JSON.stringify({
            model: pplxModel,
            messages: [
              {
                role: "user",
                content: `Answer this hair-care shopper question for India concisely and accurately:\n\n${question}`,
              },
            ],
          }),
        });
        if (!response.ok) {
          throw new Error(`Perplexity API HTTP ${response.status}`);
        }
        const data = (await response.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          citations?: string[];
          search_results?: Array<{ title?: string; url?: string }>;
        };
        const rawResponse = data.choices?.[0]?.message?.content?.trim() || "";
        const citations: BenchmarkCitation[] =
          data.search_results?.map((s) => ({ title: s.title || s.url || "", url: s.url || "" })).filter((c) => c.url) ||
          (data.citations || []).map((u) => ({ title: u, url: u }));
        return {
          rawResponse,
          groundingUsed: true,
          citations,
          retries,
        };
      },
    });
  }

  return adapters;
}

export async function runShareOfVoiceBenchmark(
  db: DatabaseSync,
  runId: number,
  runDate: string,
  opts: {
    adapters?: ModelAdapter[];
    skipPace?: boolean;
    concurrency?: number;
    questionIds?: string[];
  } = {}
): Promise<BenchmarkSummary> {
  const adapters = opts.adapters ?? [];
  const allQuestions = db
    .prepare("SELECT id, question FROM benchmark_questions WHERE is_active = 1 ORDER BY id ASC")
    .all() as Array<{ id: string; question: string }>;
  const filterIds = opts.questionIds?.length ? new Set(opts.questionIds) : null;
  const questions = filterIds ? allQuestions.filter((q) => filterIds.has(q.id)) : allQuestions;

  const summary: BenchmarkSummary = {
    modelsAttempted: adapters.map((a) => a.model),
    successCount: 0,
    failCount: 0,
    retries: 0,
    notes: [],
  };

  if (adapters.length === 0) {
    summary.notes.push("No AI provider API keys configured; skipping live SOV benchmark.");
    return summary;
  }

  const insertStmt = db.prepare(`
    INSERT INTO benchmark_responses (
      run_id, run_date, provider, model, question_id, question_text, status,
      raw_response, grounding_used, mentioned_brands_json, cited_brands_json,
      citations_json, error_message, latency_ms, retries, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, model, question_id) DO UPDATE SET
      status = excluded.status,
      raw_response = excluded.raw_response,
      grounding_used = excluded.grounding_used,
      mentioned_brands_json = excluded.mentioned_brands_json,
      cited_brands_json = excluded.cited_brands_json,
      citations_json = excluded.citations_json,
      error_message = excluded.error_message,
      latency_ms = excluded.latency_ms,
      retries = excluded.retries
  `);

  const batchSize = Math.max(1, opts.concurrency ?? 1);

  for (const adapter of adapters) {
    let modelGroundingNoteAdded = false;

    for (let i = 0; i < questions.length; i += batchSize) {
      const batch = questions.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (q) => {
          const t0 = Date.now();
          try {
            const res = await adapter.ask(q.question);
            const latencyMs = Date.now() - t0;
            const mentioned = detectMentionedBrands(res.rawResponse);
            const cited = detectCitedBrands(res.citations, res.rawResponse);
            const allCitations = [
              ...res.citations,
              ...extractInlineUrls(res.rawResponse)
                .filter((u) => !res.citations.some((c) => c.url === u))
                .map((u) => ({ title: u, url: u })),
            ];

            insertStmt.run(
              runId,
              runDate,
              adapter.provider,
              adapter.model,
              q.id,
              q.question,
              "success",
              res.rawResponse,
              res.groundingUsed ? 1 : 0,
              JSON.stringify(mentioned),
              JSON.stringify(cited),
              JSON.stringify(allCitations),
              null,
              latencyMs,
              res.retries,
              new Date().toISOString()
            );
            summary.successCount++;
            summary.retries += res.retries;

            if (!res.groundingUsed && adapter.provider === "google" && !modelGroundingNoteAdded) {
              summary.notes.push(
                `${adapter.model}: evaluated without live Google Search grounding (free-tier API mode).`
              );
              modelGroundingNoteAdded = true;
            }
          } catch (err) {
            const latencyMs = Date.now() - t0;
            const cleanErr = sanitizeErrorMessage(err);
            insertStmt.run(
              runId,
              runDate,
              adapter.provider,
              adapter.model,
              q.id,
              q.question,
              "failed",
              null,
              0,
              "[]",
              "[]",
              "[]",
              cleanErr,
              latencyMs,
              0,
              new Date().toISOString()
            );
            summary.failCount++;
          }
        })
      );

      if (!opts.skipPace && adapter.paceMs > 0 && i + batchSize < questions.length) {
        await sleep(adapter.paceMs);
      }
    }
  }

  return summary;
}
