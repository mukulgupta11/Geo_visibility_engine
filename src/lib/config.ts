import fs from "node:fs";
import path from "node:path";

let envLoaded = false;

export function loadLocalEnv(): void {
  if (envLoaded) return;
  envLoaded = true;
  const envPath = path.resolve(process.cwd(), ".env");
  if (!fs.existsSync(envPath)) return;
  try {
    // Node 24 native .env loader; only sets keys not already defined in process.env
    const raw = fs.readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore unreadable .env
  }
}

export const TRACKED_BRANDS = [
  "Pilgrim",
  "Minimalist",
  "Mamaearth",
  "The Derma Co",
  "Plum",
  "WOW Skin Science",
] as const;

export type TrackedBrand = (typeof TRACKED_BRANDS)[number];

export const BRAND_MATCHERS: Record<TrackedBrand, { aliases: RegExp[]; domains: string[] }> = {
  Pilgrim: {
    aliases: [/\bdiscover\s*pilgrim\b/i, /\bpilgrim\b(?!\s+(?:journey|father|voyage))/i],
    domains: ["discoverpilgrim.com"],
  },
  Minimalist: {
    aliases: [/\bbeminimalist\b/i, /\bminimalist(?:'s)?\s+(?:hair|serum|shampoo|redensyl|anagain|maleic|bond|brand|range)\b/i, /(?:^|[\s,*•\-\d.])Minimalist(?:$|[\s,.*:)\-])/m],
    domains: ["beminimalist.co"],
  },
  Mamaearth: {
    aliases: [/\bmamaearth\b/i, /\bmama\s+earth\b/i],
    domains: ["mamaearth.in"],
  },
  "The Derma Co": {
    aliases: [/\bthe\s+derma\s+co\b/i, /\bderma\s+co\b/i],
    domains: ["thedermaco.com"],
  },
  Plum: {
    aliases: [/\bplum\s+goodness\b/i, /\bplum(?:'s)?\s+(?:hair|onion|hibiscus|rosemary|serum|shampoo|oil|mask|conditioner)\b/i, /(?:^|[\s,*•\-\d.])Plum\b/m],
    domains: ["plumgoodness.com"],
  },
  "WOW Skin Science": {
    aliases: [/\bwow\s+skin\s+science\b/i, /\bbuywow\b/i, /\bwow\s+(?:onion|rosemary|hair|shampoo|serum|oil)\b/i],
    domains: ["buywow.in", "wowskinscience.com"],
  },
};

export const TARGET_SUBREDDITS = [
  "IndianSkincareAddicts",
  "HaircareScience",
  "IndianBeautyDeals",
] as const;

export const FIXED_BENCHMARK_QUESTIONS: ReadonlyArray<{
  id: string;
  question: string;
  intent_type: string;
}> = [
  { id: "q01", question: "What is the best shampoo for hair fall in India?", intent_type: "discovery" },
  { id: "q02", question: "Which hair growth serum with Redensyl and Anagain works best in India?", intent_type: "discovery" },
  { id: "q03", question: "Is rosemary oil good for hair growth and reducing hair fall?", intent_type: "ingredient" },
  { id: "q04", question: "Redensyl vs Minoxidil: which is better for early hair thinning?", intent_type: "comparison" },
  { id: "q05", question: "Best affordable hair growth serum for beginners in India under 1000 INR", intent_type: "discovery" },
  { id: "q06", question: "Best sulphate free anti hair fall shampoo available in India", intent_type: "discovery" },
  { id: "q07", question: "Which Indian brand makes the best peptide or Redensyl hair serum?", intent_type: "comparison" },
  { id: "q08", question: "How to choose between rosemary water spray and rosemary essential oil for hair growth?", intent_type: "ingredient" },
  { id: "q09", question: "Best hair fall control routine for Indian hard water and humid weather", intent_type: "concern" },
  { id: "q10", question: "Which anti-hairfall shampoo is gentle enough for daily or frequent washing in India?", intent_type: "discovery" },
  { id: "q11", question: "Minimalist vs Pilgrim vs The Derma Co hair growth serum: how do they compare?", intent_type: "comparison" },
  { id: "q12", question: "Best hair serum for dandruff-prone scalp experiencing hair shedding in India", intent_type: "concern" },
  { id: "q13", question: "Do Redensyl and Capilia Longa serums cause shedding when you stop using them?", intent_type: "ingredient" },
  { id: "q14", question: "Best anti-hairfall hair mask and conditioner for thin, breakage-prone hair in India", intent_type: "discovery" },
  { id: "q15", question: "Top non-sticky scalp serums for hair density and crown thinning in India", intent_type: "discovery" },
];

export function getAiConfig() {
  loadLocalEnv();
  return {
    geminiApiKey: process.env.GEMINI_API_KEY?.trim() || "",
    geminiFastModel: process.env.GEMINI_FAST_MODEL?.trim() || "gemini-3.5-flash-lite",
    geminiDraftModel: process.env.GEMINI_DRAFT_MODEL?.trim() || "gemini-3.8-flash",
    geminiEmbeddingModel: process.env.GEMINI_EMBEDDING_MODEL?.trim() || "gemini-embedding-001",
    geminiBenchmarkModels: (process.env.GEMINI_BENCHMARK_MODELS?.trim() || "gemini-3.5-flash-lite,gemini-3.8-flash")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    geminiSearchGrounding: (process.env.GEMINI_ENABLE_SEARCH_GROUNDING?.trim() || "auto").toLowerCase(),
    openaiApiKey: process.env.OPENAI_API_KEY?.trim() || "",
    openaiBenchmarkModel: process.env.OPENAI_BENCHMARK_MODEL?.trim() || "gpt-6.2-sol",
    perplexityApiKey: process.env.PERPLEXITY_API_KEY?.trim() || "",
    perplexityBenchmarkModel: process.env.PERPLEXITY_BENCHMARK_MODEL?.trim() || "sonar",
  };
}
