import type { DatabaseSync } from "node:sqlite";

const INTENT_WEIGHTS: Record<string, number> = {
  purchase: 100,
  comparison: 95,
  discovery: 90,
  complaint: 80,
  routine: 75,
  question: 70,
};

const STOPWORDS = new Set([
  "the", "and", "for", "with", "does", "what", "which", "best", "good", "from",
  "this", "that", "have", "your", "into", "about", "hair", "pilgrim", "use", "using",
]);

function tokenize(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return new Set(words);
}

export function scoreOpportunities(db: DatabaseSync): number {
  const clusters = db
    .prepare(`
      SELECT id, representative_question, primary_intent, main_topic, mentions_count,
             recent_7d_count, prev_7d_count, latest_date
      FROM question_clusters
      WHERE mentions_count > 0
    `)
    .all() as Array<{
      id: number;
      representative_question: string;
      primary_intent: string;
      main_topic: string;
      mentions_count: number;
      recent_7d_count: number;
      prev_7d_count: number;
      latest_date: string;
    }>;

  if (clusters.length === 0) return 0;

  const products = db
    .prepare("SELECT id, title, url, product_type, description, ingredients_json FROM pilgrim_products")
    .all() as Array<{
      id: number;
      title: string;
      url: string;
      product_type: string;
      description: string;
      ingredients_json: string;
    }>;

  const articles = db
    .prepare("SELECT id, title, slug, url FROM brand_articles")
    .all() as Array<{ id: number; title: string; slug: string; url: string }>;

  const maxMentions = Math.max(1, ...clusters.map((c) => c.mentions_count));
  const nowMs = Date.now();

  const updateStmt = db.prepare(`
    UPDATE question_clusters
    SET pilgrim_relevance_score = ?, brand_coverage_gap = ?, matched_products_json = ?,
        matched_articles_json = ?, opportunity_score = ?, opportunity_reason = ?, updated_at = ?
    WHERE id = ?
  `);

  const nowIso = new Date().toISOString();

  for (const c of clusters) {
    const qTokens = tokenize(`${c.representative_question} ${c.main_topic}`);
    const qTextLower = `${c.representative_question} ${c.main_topic}`.toLowerCase();

    // Match verified Pilgrim products strictly by shared ingredients / product type / title terms
    const productMatches = products
      .map((p) => {
        const ingredients = JSON.parse(p.ingredients_json || "[]") as string[];
        const pTokens = tokenize(`${p.title} ${p.product_type} ${ingredients.join(" ")} ${p.description}`);
        let overlap = 0;
        for (const t of qTokens) {
          if (pTokens.has(t)) overlap++;
        }
        // Boost direct active ingredient or hairfall/growth line alignment
        for (const ing of ingredients) {
          if (qTextLower.includes(ing.toLowerCase())) overlap += 2;
        }
        if (qTextLower.includes("hair fall") || qTextLower.includes("hairfall") || qTextLower.includes("hair growth")) {
          if (/hairfall|hair growth|regrowth|redensyl|rosemary/i.test(p.title)) overlap += 1;
        }
        return { title: p.title, url: p.url, product_type: p.product_type, score: overlap };
      })
      .filter((m) => m.score >= 2)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    const pilgrimRelevance = Math.min(1, productMatches.length > 0 ? 0.5 + productMatches[0].score * 0.12 : 0.2);

    // Check whether existing Pilgrim blog articles already address this question
    const articleMatches = articles
      .map((a) => {
        const aTokens = tokenize(`${a.title} ${a.slug.replace(/-/g, " ")}`);
        let overlap = 0;
        for (const t of qTokens) {
          if (aTokens.has(t)) overlap++;
        }
        return { title: a.title, url: a.url, overlap };
      })
      .filter((a) => a.overlap >= 2)
      .sort((a, b) => b.overlap - a.overlap)
      .slice(0, 2);

    const brandGap = articleMatches.length === 0 ? 1.0 : articleMatches[0].overlap >= 3 ? 0.3 : 0.6;

    const frequencyScore = Math.min(100, (Math.log10(c.mentions_count + 1) / Math.log10(maxMentions + 1)) * 100);
    const daysOld = Math.max(0, (nowMs - new Date(c.latest_date).getTime()) / 86400000);
    const recencyScore = Math.exp(-daysOld / 30) * 100;
    const momentumRatio = c.prev_7d_count > 0
      ? (c.recent_7d_count - c.prev_7d_count) / c.prev_7d_count
      : c.recent_7d_count > 0
        ? 1
        : 0;
    const momentumScore = Math.max(0, Math.min(100, 50 + momentumRatio * 50));
    const intentScore = INTENT_WEIGHTS[c.primary_intent] ?? 70;

    const totalScore = Number(
      (
        0.28 * frequencyScore +
        0.20 * recencyScore +
        0.12 * momentumScore +
        0.15 * intentScore +
        0.15 * (pilgrimRelevance * 100) +
        0.10 * (brandGap * 100)
      ).toFixed(2)
    );

    const gapLabel =
      articleMatches.length === 0
        ? "No matching Pilgrim blog article found (clear content gap)"
        : `Partial/existing article overlap (${articleMatches[0].title})`;
    const productLabel =
      productMatches.length > 0
        ? `Matches ${productMatches.map((m) => m.title).join(", ")}`
        : "General category education opportunity";
    const momentumLabel =
      c.recent_7d_count > c.prev_7d_count
        ? `rising 7d activity (${c.recent_7d_count} vs ${c.prev_7d_count} prior 7d)`
        : `${c.mentions_count} unique discussions, latest ${c.latest_date}`;

    const reason = `${c.primary_intent} intent (${momentumLabel}). ${productLabel}. ${gapLabel}.`;

    updateStmt.run(
      Number(pilgrimRelevance.toFixed(2)),
      Number(brandGap.toFixed(2)),
      JSON.stringify(productMatches.map(({ title, url, product_type }) => ({ title, url, product_type }))),
      JSON.stringify(articleMatches.map(({ title, url }) => ({ title, url }))),
      totalScore,
      reason,
      nowIso,
      c.id
    );
  }

  return clusters.length;
}
