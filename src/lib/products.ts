import type { DatabaseSync } from "node:sqlite";
import { fetchWithRetry, sleep } from "./http";

export interface PilgrimSyncSummary {
  productsDiscovered: number;
  productsEnriched: number;
  articlesDiscovered: number;
  retries: number;
  errors: string[];
}

const HAIR_PRODUCT_RE =
  /\b(hair|scalp|rosemary|redensyl|anagain|capilia|dandruff|follicle|patua|argan|rice[\s-]*water|keratin|biotin|anti[\s-]*hairfall|regrowth)\b/i;

const KNOWN_ACTIVES = [
  "Redensyl",
  "Anagain",
  "Capilia Longa",
  "Capilia Stem Cell Complex",
  "Spanish Rosemary",
  "Rosemary",
  "Biotin",
  "Korean Black Rice",
  "Korean Rice Water",
  "Argan Oil",
  "Patua",
  "Keratin",
  "Tea Tree",
  "Salicylic Acid",
  "Zinc PCA",
  "Niacinamide",
  "Caffeine",
  "Hyaluronic Acid",
  "Collagen",
  "Peptides",
  "Multi-Protein",
  "Camellia",
  "White Lotus",
];

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractVerifiedActives(text: string): string[] {
  const lower = text.toLowerCase();
  return KNOWN_ACTIVES.filter((active) => lower.includes(active.toLowerCase()));
}

export function inferProductType(title: string): string {
  const t = title.toLowerCase();
  if (t.includes("serum")) return "Hair Serum";
  if (t.includes("shampoo")) return "Shampoo";
  if (t.includes("conditioner")) return "Conditioner";
  if (t.includes("mask")) return "Hair Mask";
  if (t.includes("oil")) return "Hair Oil";
  if (t.includes("spray") || t.includes("water")) return "Hair Spray / Water";
  if (t.includes("kit") || t.includes("combo")) return "Hair Care Kit";
  return "Hair Care";
}

function stripHtml(html: string): string {
  return decodeXmlEntities(html.replace(/<[^>]+>/g, " "));
}

export function parseSitemapProducts(xml: string): Array<{ url: string; handle: string; title: string }> {
  const blocks = xml.match(/<url>[\s\S]*?<\/url>/g) || [];
  const results: Array<{ url: string; handle: string; title: string }> = [];

  for (const block of blocks) {
    const locMatch = block.match(/<loc>(.*?)<\/loc>/);
    if (!locMatch) continue;
    const url = decodeXmlEntities(locMatch[1]);
    if (!url.includes("/products/")) continue;

    const handle = url.split("/products/")[1]?.split(/[?#]/)[0] || "";
    if (!handle) continue;

    const titleMatch = block.match(/<image:title>([\s\S]*?)<\/image:title>/);
    const title = titleMatch
      ? decodeXmlEntities(titleMatch[1])
      : handle
          .split("-")
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");

    if (HAIR_PRODUCT_RE.test(`${handle} ${title}`)) {
      results.push({ url, handle, title });
    }
  }

  return results;
}

export function parseSitemapArticles(xml: string): Array<{ url: string; slug: string; title: string }> {
  const blocks = xml.match(/<url>[\s\S]*?<\/url>/g) || [];
  const results: Array<{ url: string; slug: string; title: string }> = [];

  for (const block of blocks) {
    const locMatch = block.match(/<loc>(.*?)<\/loc>/);
    if (!locMatch) continue;
    const url = decodeXmlEntities(locMatch[1]);
    if (!url.includes("/blogs/")) continue;
    const slug = url.split("/").filter(Boolean).pop() || "";
    if (!slug || !HAIR_PRODUCT_RE.test(url)) continue;

    const titleMatch = block.match(/<image:title>([\s\S]*?)<\/image:title>/);
    const title = titleMatch
      ? decodeXmlEntities(titleMatch[1])
      : slug
          .split("-")
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");

    results.push({ url, slug, title });
  }

  return results;
}

export async function syncPilgrimKnowledgeBase(
  db: DatabaseSync,
  opts: { enrichLimit?: number; fetcher?: typeof fetchWithRetry; quickMode?: boolean } = {}
): Promise<PilgrimSyncSummary> {
  const fetcher = opts.fetcher ?? fetchWithRetry;
  const enrichLimit = opts.enrichLimit ?? 12;
  const fetchOpts = {
    headers: { "User-Agent": "PilgrimGeoEngine/1.0" },
    timeoutMs: opts.quickMode ? 4500 : 20000,
    maxRetries: opts.quickMode ? 0 : 3,
  };
  const nowIso = new Date().toISOString();
  const summary: PilgrimSyncSummary = {
    productsDiscovered: 0,
    productsEnriched: 0,
    articlesDiscovered: 0,
    retries: 0,
    errors: [],
  };

  try {
    const { response: indexRes, retries: r0 } = await fetcher(
      "https://discoverpilgrim.com/sitemap.xml",
      fetchOpts
    );
    summary.retries += r0;
    if (!indexRes.ok) {
      throw new Error(`Pilgrim sitemap.xml returned HTTP ${indexRes.status}`);
    }
    const indexXml = await indexRes.text();
    const locs = [...indexXml.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => decodeXmlEntities(m[1]));

    const productSitemaps = locs.filter((u) => u.includes("sitemap_products"));
    const articleSitemaps = locs.filter((u) => u.includes("sitemap_articles"));

    const upsertProduct = db.prepare(`
      INSERT INTO pilgrim_products (
        category, handle, title, url, product_type, description, ingredients_json, source_status, verified_at
      ) VALUES ('hair_care', ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(handle) DO UPDATE SET
        title = excluded.title,
        url = excluded.url,
        product_type = CASE WHEN excluded.product_type != '' THEN excluded.product_type ELSE pilgrim_products.product_type END,
        description = CASE WHEN excluded.description != '' THEN excluded.description ELSE pilgrim_products.description END,
        ingredients_json = CASE WHEN excluded.ingredients_json != '[]' THEN excluded.ingredients_json ELSE pilgrim_products.ingredients_json END,
        source_status = CASE WHEN excluded.source_status = 'enriched' THEN 'enriched' ELSE pilgrim_products.source_status END,
        verified_at = excluded.verified_at
    `);

    const discoveredProducts: Array<{ url: string; handle: string; title: string }> = [];
    for (const smUrl of productSitemaps) {
      const { response, retries } = await fetcher(smUrl, fetchOpts);
      summary.retries += retries;
      if (!response.ok) continue;
      const xml = await response.text();
      discoveredProducts.push(...parseSitemapProducts(xml));
    }

    // Dedupe by handle
    const uniqueProducts = Array.from(new Map(discoveredProducts.map((p) => [p.handle, p])).values());
    summary.productsDiscovered = uniqueProducts.length;

    const existingEnriched = new Set(
      (
        db
          .prepare("SELECT handle FROM pilgrim_products WHERE source_status = 'enriched'")
          .all() as Array<{ handle: string }>
      ).map((r) => r.handle)
    );

    let enrichedAttempts = 0;
    let rateLimitedBySite = false;

    for (const prod of uniqueProducts) {
      let description = "";
      let productType = inferProductType(prod.title);
      let ingredients = extractVerifiedActives(prod.title);
      let sourceStatus: "enriched" | "sitemap_title_only" = "sitemap_title_only";

      // Politely attempt .json enrichment only for non-enriched items up to enrichLimit
      if (!existingEnriched.has(prod.handle) && !rateLimitedBySite && enrichedAttempts < enrichLimit) {
        enrichedAttempts++;
        try {
          const { response: detailRes, retries } = await fetcher(`${prod.url}.json`, {
            headers: {
              "User-Agent": "PilgrimGeoEngine/1.0",
              Accept: "application/json",
            },
            maxRetries: 0,
            timeoutMs: 10000,
          });
          summary.retries += retries;
          if (detailRes.ok) {
            const text = await detailRes.text();
            if (text.includes("local_rate_limited") || text.includes("TOO_MANY_REQUESTS")) {
              rateLimitedBySite = true;
            } else {
              const parsed = JSON.parse(text) as {
                product?: { title?: string; body_html?: string; product_type?: string; tags?: string };
              };
              if (parsed.product) {
                description = stripHtml(parsed.product.body_html || "").slice(0, 1000);
                if (parsed.product.product_type) {
                  productType = parsed.product.product_type;
                }
                const combinedActives = extractVerifiedActives(
                  `${prod.title} ${description} ${parsed.product.tags || ""}`
                );
                if (combinedActives.length > 0) ingredients = combinedActives;
                sourceStatus = "enriched";
                summary.productsEnriched++;
              }
            }
          } else if (detailRes.status === 429) {
            rateLimitedBySite = true;
          }
          if (!rateLimitedBySite) await sleep(1000);
        } catch {
          // Non-fatal: keep verified sitemap title + official URL
        }
      }

      upsertProduct.run(
        prod.handle,
        prod.title,
        prod.url,
        productType,
        description,
        JSON.stringify(ingredients),
        sourceStatus,
        nowIso
      );
    }

    const upsertArticle = db.prepare(`
      INSERT INTO brand_articles (url, slug, title, verified_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(url) DO UPDATE SET
        title = excluded.title,
        verified_at = excluded.verified_at
    `);

    for (const smUrl of articleSitemaps) {
      const { response, retries } = await fetcher(smUrl, fetchOpts);
      summary.retries += retries;
      if (!response.ok) continue;
      const xml = await response.text();
      const articles = parseSitemapArticles(xml);
      for (const art of articles) {
        upsertArticle.run(art.url, art.slug, art.title, nowIso);
        summary.articlesDiscovered++;
      }
    }
  } catch (err) {
    summary.errors.push(err instanceof Error ? err.message : "Failed Pilgrim sitemap sync");
  }

  return summary;
}
