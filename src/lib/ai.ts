import { GoogleGenAI } from "@google/genai";
import { getAiConfig } from "./config";
import { sleep } from "./http";

export interface ExtractedDiscussionSignal {
  external_id: string;
  is_relevant_question: boolean;
  extracted_question: string;
  consumer_intent: "question" | "complaint" | "discovery" | "comparison" | "routine" | "purchase";
  main_topic: string;
}

export interface AiClient {
  extractQuestionsBatch(
    items: Array<{ external_id: string; subreddit: string; title: string; body: string }>
  ): Promise<{ results: ExtractedDiscussionSignal[]; retries: number }>;
  embedTexts(texts: string[]): Promise<{ vectors: number[][]; retries: number }>;
  generateText(opts: {
    model: string;
    prompt: string;
    systemInstruction?: string;
    enableSearchGrounding?: boolean;
    noRetryOnGroundingError?: boolean;
  }): Promise<{
    text: string;
    groundingUsed: boolean;
    citations: Array<{ title: string; url: string }>;
    retries: number;
  }>;
}

function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|500|502|503|504|RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|timeout|TimeoutError|AbortError|aborted|fetch failed)\b/i.test(msg);
}

export function isGroundingUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(google_search|search grounding|billing|403|400|429|quota|RESOURCE_EXHAUSTED|PERMISSION_DENIED)\b/i.test(
    msg
  );
}

async function callWithBackoff<T>(
  fn: () => Promise<T>,
  maxRetries = 3,
  baseDelayMs = 2000,
  shouldStopEarly?: (err: unknown) => boolean
): Promise<{ value: T; retries: number }> {
  let retries = 0;
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const value = await fn();
      return { value, retries };
    } catch (err) {
      lastError = err;
      if (shouldStopEarly?.(err)) throw err;
      if (attempt < maxRetries && isTransientError(err)) {
        retries++;
        await sleep(Math.min(baseDelayMs * Math.pow(2, attempt), 30000));
        continue;
      }
      throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("AI call failed");
}

export function l2Normalize(vec: number[]): number[] {
  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0));
  if (!norm || !Number.isFinite(norm)) return vec;
  return vec.map((v) => v / norm);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export function createGeminiClient(
  apiKeyOverride?: string,
  clientOpts: { quickMode?: boolean } = {}
): AiClient {
  const cfg = getAiConfig();
  const apiKey = apiKeyOverride || cfg.geminiApiKey;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured. Add it to .env to run AI extraction, clustering, and Gemini benchmarking.");
  }
  const ai = new GoogleGenAI({ apiKey });
  const maxRetries = clientOpts.quickMode ? 0 : 3;
  const baseDelayMs = clientOpts.quickMode ? 0 : 2000;
  const reqSignal = () => (clientOpts.quickMode ? AbortSignal.timeout(3500) : undefined);

  return {
    async extractQuestionsBatch(items) {
      if (items.length === 0) return { results: [], retries: 0 };
      const allResults: ExtractedDiscussionSignal[] = [];
      let totalRetries = 0;

      // Batch 15 posts per request to conserve Free Tier RPD
      for (let i = 0; i < items.length; i += 15) {
        const batch = items.slice(i, i + 15);
        const prompt = `You are a consumer research analyst for a hair-care brand in India.
Analyze each Reddit post below and return a JSON array with one object per input item:
{
  "external_id": string (must match input exactly),
  "is_relevant_question": boolean (true ONLY if it reflects a real hair fall, hair growth, scalp, hair routine, hair product, or ingredient question/complaint/experience; false for memes, spam, unrelated skincare, or purely facial/body hair),
  "extracted_question": string (clear standalone consumer question in plain English, max 140 chars),
  "consumer_intent": one of ["question", "complaint", "discovery", "comparison", "routine", "purchase"],
  "main_topic": string (short 2-4 word topic like "rosemary oil", "hair fall shampoo", "redensyl serum", "hard water shedding", "dandruff and hairfall")
}

Return ONLY valid JSON array. No markdown.

Posts:
${JSON.stringify(
  batch.map((b) => ({
    external_id: b.external_id,
    subreddit: b.subreddit,
    title: b.title.slice(0, 220),
    body: b.body.slice(0, 500),
  }))
)}`;

        const runBatchWithModel = (modelName: string) =>
          callWithBackoff(
            () =>
              ai.models.generateContent({
                model: modelName,
                contents: prompt,
                config: {
                  temperature: 0.1,
                  responseMimeType: "application/json",
                  abortSignal: reqSignal(),
                },
              }),
            maxRetries,
            baseDelayMs
          );

        let batchRes;
        try {
          batchRes = await runBatchWithModel(cfg.geminiFastModel);
        } catch (err) {
          if (isTransientError(err) && cfg.geminiFastModel !== "gemini-3.1-flash-lite") {
            batchRes = await runBatchWithModel("gemini-3.1-flash-lite");
          } else {
            throw err;
          }
        }
        const { value: response, retries } = batchRes;
        totalRetries += retries;

        const text = (response.text || "[]").trim();
        const cleaned = text.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
        const parsed = JSON.parse(cleaned) as ExtractedDiscussionSignal[];
        if (Array.isArray(parsed)) {
          allResults.push(...parsed);
        }

        if (i + 15 < items.length) {
          await sleep(4200); // Stay safely under 15 RPM on free tier
        }
      }

      return { results: allResults, retries: totalRetries };
    },

    async embedTexts(texts) {
      if (texts.length === 0) return { vectors: [], retries: 0 };
      const vectors: number[][] = [];
      let totalRetries = 0;

      for (let i = 0; i < texts.length; i += 20) {
        const chunk = texts.slice(i, i + 20);
        const { value: response, retries } = await callWithBackoff(
          () =>
            ai.models.embedContent({
              model: cfg.geminiEmbeddingModel,
              contents: chunk,
              config: {
                outputDimensionality: 768,
                abortSignal: reqSignal(),
              },
            }),
          maxRetries,
          baseDelayMs
        );
        totalRetries += retries;

        const embeddings = response.embeddings || [];
        for (const emb of embeddings) {
          vectors.push(l2Normalize(emb.values || []));
        }

        if (i + 20 < texts.length) {
          await sleep(1000);
        }
      }

      return { vectors, retries: totalRetries };
    },

    async generateText(opts) {
      const config: Record<string, unknown> = {
        temperature: 0.3,
      };
      if (opts.systemInstruction) {
        config.systemInstruction = opts.systemInstruction;
      }
      if (opts.enableSearchGrounding) {
        config.tools = [{ googleSearch: {} }];
      }

      const runGen = (modelName: string) =>
        callWithBackoff(
          () =>
            ai.models.generateContent({
              model: modelName,
              contents: opts.prompt,
              config: {
                ...config,
                abortSignal: reqSignal(),
              },
            }),
          maxRetries,
          baseDelayMs,
          opts.noRetryOnGroundingError && opts.enableSearchGrounding
            ? isGroundingUnsupportedError
            : undefined
        );

      let genRes;
      try {
        genRes = await runGen(opts.model);
      } catch (err) {
        if (
          isTransientError(err) &&
          clientOpts.quickMode &&
          !opts.enableSearchGrounding &&
          opts.model !== "gemini-3.1-flash-lite"
        ) {
          genRes = await runGen("gemini-3.1-flash-lite");
        } else {
          throw err;
        }
      }
      const { value: response, retries } = genRes;

      const candidate = response.candidates?.[0];
      const gm = candidate?.groundingMetadata;
      const citations: Array<{ title: string; url: string }> = [];
      if (gm?.groundingChunks) {
        for (const chunk of gm.groundingChunks) {
          if (chunk.web?.uri) {
            citations.push({
              title: chunk.web.title || chunk.web.uri,
              url: chunk.web.uri,
            });
          }
        }
      }

      return {
        text: (response.text || "").trim(),
        groundingUsed: Boolean(opts.enableSearchGrounding && (gm?.webSearchQueries?.length || citations.length)),
        citations,
        retries,
      };
    },
  };
}
