import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AiClient } from "@/lib/ai";
import { detectCitedBrands, detectMentionedBrands, runShareOfVoiceBenchmark } from "@/lib/benchmark";
import { validateContentSafety } from "@/lib/content";
import { getDashboardData } from "@/lib/dashboard";
import { closeDb, getDb, markStaleRunsFailed } from "@/lib/db";
import { escapeCsvCell, exportQuestionsCsv, exportShareOfVoiceCsv } from "@/lib/export";
import type { fetchWithRetry } from "@/lib/http";
import { isHairRelevantPost, normalizeText } from "@/lib/ingest";
import { runWeeklyPipeline } from "@/lib/pipeline";
import { extractVerifiedActives, parseSitemapArticles, parseSitemapProducts } from "@/lib/products";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilgrim-geo-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeDb();
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Module 1 & 4: Ingestion filters & Pilgrim sitemap parsing", () => {
  it("filters non-hair and removed posts accurately", () => {
    expect(isHairRelevantPost("Best rosemary oil for hair fall?", "Seeing shedding")).toBe(true);
    expect(isHairRelevantPost("Removed post", "[removed]")).toBe(false);
    expect(isHairRelevantPost("Best facial hair epilator?", "Need waxing tips")).toBe(false);
    expect(normalizeText("Check https://example.com [this link](https://a.com) **bold**")).toBe(
      "Check this link bold"
    );
  });

  it("parses Pilgrim sitemap products and articles without inventing claims", () => {
    const prodXml = `<?xml version="1.0"?><urlset>
      <url><loc>https://discoverpilgrim.com/products/3-redensyl-4-anagain-hair-growth-serum</loc>
      <image:title>3% Redensyl, 4% Anagain &amp; 5% Capilia Stem Cell Complex Advanced Hair Growth Serum</image:title></url>
      <url><loc>https://discoverpilgrim.com/products/vitamin-c-face-serum</loc>
      <image:title>Vitamin C Face Serum</image:title></url>
    </urlset>`;
    const prods = parseSitemapProducts(prodXml);
    expect(prods).toHaveLength(1);
    expect(prods[0].handle).toBe("3-redensyl-4-anagain-hair-growth-serum");
    expect(extractVerifiedActives(prods[0].title)).toEqual(
      expect.arrayContaining(["Redensyl", "Anagain", "Capilia Stem Cell Complex"])
    );

    const artXml = `<?xml version="1.0"?><urlset>
      <url><loc>https://discoverpilgrim.com/blogs/discover-beauty-secrets/redensyl-vs-minoxidil</loc></url>
    </urlset>`;
    const arts = parseSitemapArticles(artXml);
    expect(arts).toHaveLength(1);
    expect(arts[0].slug).toBe("redensyl-vs-minoxidil");
  });
});

describe("Module 5 & 6: Safety validator, brand matching, and CSV escaping", () => {
  it("flags prohibited medical claims and accepts educational phrasing", () => {
    expect(validateContentSafety("This serum cures hair loss and regrows hair fast.").passed).toBe(false);
    expect(validateContentSafety("It treats alopecia permanently.").passed).toBe(false);
    expect(
      validateContentSafety(
        "This lightweight serum nourishes the scalp and helps reduce hair fall due to breakage."
      ).passed
    ).toBe(true);
  });

  it("detects tracked brands accurately without ambiguous false positives", () => {
    expect(detectMentionedBrands("I prefer a minimalist aesthetic in my bathroom.")).toEqual([]);
    expect(detectMentionedBrands("Minimalist Hair Growth Serum and Pilgrim Redensyl serum work well.")).toEqual([
      "Pilgrim",
      "Minimalist",
    ]);
    expect(detectMentionedBrands("A pilgrim journey across India")).toEqual([]);
    expect(detectMentionedBrands("The Derma Co and WOW Skin Science make hair serums")).toEqual([
      "The Derma Co",
      "WOW Skin Science",
    ]);

    expect(
      detectCitedBrands(
        [{ title: "Pilgrim", url: "https://discoverpilgrim.com/products/hair-growth-serum" }],
        "Check https://beminimalist.co/products/hair-growth-actives"
      )
    ).toEqual(["Pilgrim", "Minimalist"]);
  });

  it("escapes CSV cells per RFC 4180", () => {
    expect(escapeCsvCell('Hello, "Pilgrim"')).toBe('"Hello, ""Pilgrim"""');
  });
});

describe("End-to-end weekly pipeline, idempotency, and SOV failure handling", () => {
  it("is idempotent across two runs, preserves historical SOV runs, and excludes failed calls from SOV", async () => {
    const tmp = makeTempDir();
    const origCwd = process.cwd();
    process.chdir(tmp);

    try {
      const db = getDb(path.join(tmp, "test.db"));
      const nowSec = Math.floor(Date.now() / 1000) - 3600;

      const mockFetcher: typeof fetchWithRetry = async (url) => {
        if (url.includes("sitemap.xml")) {
          return {
            retries: 0,
            response: new Response(
              `<sitemapindex><sitemap><loc>https://discoverpilgrim.com/sitemap_products_1.xml</loc></sitemap><sitemap><loc>https://discoverpilgrim.com/sitemap_articles_1.xml</loc></sitemap></sitemapindex>`,
              { status: 200 }
            ),
          };
        }
        if (url.includes("sitemap_products")) {
          return {
            retries: 0,
            response: new Response(
              `<urlset><url><loc>https://discoverpilgrim.com/products/3-redensyl-4-anagain-hair-growth-serum</loc><image:title>3% Redensyl, 4% Anagain Hair Growth Serum</image:title></url></urlset>`,
              { status: 200 }
            ),
          };
        }
        if (url.includes("sitemap_articles")) {
          return {
            retries: 0,
            response: new Response(
              `<urlset><url><loc>https://discoverpilgrim.com/blogs/discover-beauty-secrets/redensyl-vs-minoxidil</loc></url></urlset>`,
              { status: 200 }
            ),
          };
        }
        if (url.includes("products/3-redensyl")) {
          return { retries: 0, response: new Response("local_rate_limited", { status: 200 }) };
        }
        if (url.includes("arctic-shift") && url.includes("IndianSkincareAddicts")) {
          return {
            retries: 0,
            response: new Response(
              JSON.stringify({
                data: [
                  {
                    id: "p1",
                    subreddit: "IndianSkincareAddicts",
                    title: "Does rosemary oil help with hair fall?",
                    selftext: "Looking for advice on rosemary oil and Redensyl serum.",
                    permalink: "/r/IndianSkincareAddicts/comments/p1/rosemary/",
                    score: 25,
                    num_comments: 10,
                    created_utc: nowSec,
                  },
                  {
                    id: "p2",
                    subreddit: "IndianSkincareAddicts",
                    title: "Is rosemary effective for hair growth?",
                    selftext: "Anyone used rosemary oil for hair thinning?",
                    permalink: "/r/IndianSkincareAddicts/comments/p2/rosemary_growth/",
                    score: 18,
                    num_comments: 6,
                    created_utc: nowSec - 1200,
                  },
                  {
                    id: "p3",
                    subreddit: "IndianSkincareAddicts",
                    title: "Minimalist vs Pilgrim Redensyl serum comparison",
                    selftext: "Comparing Minimalist and Pilgrim hair growth serums.",
                    permalink: "/r/IndianSkincareAddicts/comments/p3/comparison/",
                    score: 30,
                    num_comments: 12,
                    created_utc: nowSec - 2400,
                  },
                ],
              }),
              { status: 200 }
            ),
          };
        }
        return { retries: 0, response: new Response(JSON.stringify({ data: [] }), { status: 200 }) };
      };

      const mockAi: AiClient = {
        async extractQuestionsBatch(items) {
          return {
            retries: 0,
            results: items.map((it) => {
              if (it.external_id === "reddit:p3") {
                return {
                  external_id: it.external_id,
                  is_relevant_question: true,
                  extracted_question: "How does Pilgrim Redensyl serum compare to Minimalist?",
                  consumer_intent: "comparison",
                  main_topic: "redensyl serum comparison",
                };
              }
              return {
                external_id: it.external_id,
                is_relevant_question: true,
                extracted_question:
                  it.external_id === "reddit:p1"
                    ? "Does rosemary oil help with hair fall?"
                    : "Is rosemary effective for hair growth?",
                consumer_intent: "question",
                main_topic: "rosemary oil",
              };
            }),
          };
        },
        async embedTexts(texts) {
          return {
            retries: 0,
            vectors: texts.map((t) =>
              t.toLowerCase().includes("rosemary")
                ? [0.9, 0.43589, 0]
                : [0.1, 0.1, 0.98995]
            ),
          };
        },
        async generateText({ prompt }) {
          return {
            retries: 0,
            groundingUsed: false,
            citations: [],
            text: `# Guide: ${prompt.slice(0, 40)}\n\n## Direct Answer\nSupports healthier-looking scalp routines without medical claims.\n\n## Sources\n- https://discoverpilgrim.com/products/3-redensyl-4-anagain-hair-growth-serum`,
          };
        },
      };

      let callNum = 0;
      const mockAdapter = {
        provider: "google" as const,
        model: "gemini-3.5-flash-lite",
        paceMs: 0,
        async ask(q: string) {
          callNum++;
          if (q.includes("hard water")) {
            throw new Error("Simulated transient failure");
          }
          return {
            rawResponse:
              callNum % 2 === 0
                ? "Consider Pilgrim Hair Growth Serum and Minimalist serum."
                : "Minimalist and Mamaearth are widely discussed.",
            groundingUsed: false,
            citations: [{ title: "Pilgrim", url: "https://discoverpilgrim.com/products/3-redensyl-4-anagain-hair-growth-serum" }],
            retries: 0,
          };
        },
      };

      // First run
      const r1 = await runWeeklyPipeline(db, {
        aiClient: mockAi,
        adapters: [mockAdapter],
        fetcher: mockFetcher,
        pagesPerSubreddit: 1,
        skipPace: true,
      });
      expect(r1.newDiscussionsCount).toBe(3);
      expect(r1.benchmarkSuccessCount).toBe(14); // 15 questions - 1 simulated failure
      expect(r1.benchmarkFailCount).toBe(1);

      const clustersAfterRun1 = db
        .prepare("SELECT id, representative_question, mentions_count FROM question_clusters ORDER BY id")
        .all() as Array<{ id: number; representative_question: string; mentions_count: number }>;
      // p1 and p2 merge into 1 rosemary cluster (mentions=2), p3 stays separate comparison cluster (mentions=1)
      expect(clustersAfterRun1).toHaveLength(2);
      expect(clustersAfterRun1[0].mentions_count).toBe(2);
      expect(clustersAfterRun1[1].mentions_count).toBe(1);

      // Second run (idempotency check)
      const r2 = await runWeeklyPipeline(db, {
        aiClient: mockAi,
        adapters: [mockAdapter],
        fetcher: mockFetcher,
        pagesPerSubreddit: 1,
        skipPace: true,
      });
      expect(r2.newDiscussionsCount).toBe(0);

      const totalDiscussions = (
        db.prepare("SELECT COUNT(*) as c FROM discussions").get() as { c: number }
      ).c;
      expect(totalDiscussions).toBe(3); // Zero duplicates!

      const clustersAfterRun2 = db
        .prepare("SELECT id, representative_question, mentions_count FROM question_clusters ORDER BY id")
        .all() as Array<{ id: number; representative_question: string; mentions_count: number }>;
      expect(clustersAfterRun2).toEqual(clustersAfterRun1); // Zero mention inflation!

      // Verify CSV outputs
      const qCsv = exportQuestionsCsv(db, "output/questions.csv");
      const qLines = fs.readFileSync(qCsv.filePath, "utf8").trim().split("\n");
      expect(qLines[0]).toBe("group_id,question,mentions,latest_date,example_urls");
      expect(qLines).toHaveLength(3); // header + 2 real groups (never padded to 30)

      const sCsv = exportShareOfVoiceCsv(db, "output/share_of_voice.csv");
      const sLines = fs.readFileSync(sCsv.filePath, "utf8").trim().split("\n");
      expect(sLines[0]).toBe("run_date,model,brand,answers_mentioning,total_questions");
      // 2 historical runs * 1 model * 6 brands = 12 data rows (+1 header)
      expect(sLines).toHaveLength(13);
      // Verify denominator excludes the 1 failed question (14, not 15)
      expect(sLines[1]).toContain(",14");

      // Check drafts exist
      expect(fs.readdirSync(path.join(tmp, "output/content")).filter((f) => f.endsWith(".md")).length).toBe(2);

      // Verify benchmark helper also returns failures properly
      const benchOnly = await runShareOfVoiceBenchmark(db, r2.runId, "2026-12-20", {
        adapters: [mockAdapter],
        skipPace: true,
      });
      expect(benchOnly.failCount).toBe(1);

      // Ensure every object returned by getDashboardData has standard Object.prototype (no node:sqlite null prototypes)
      const dash = getDashboardData(db);
      const assertPlainPrototypes = (val: unknown, pathLabel = "root") => {
        if (val === null || typeof val !== "object") return;
        if (Array.isArray(val)) {
          val.forEach((item, idx) => assertPlainPrototypes(item, `${pathLabel}[${idx}]`));
          return;
        }
        expect(Object.getPrototypeOf(val), `${pathLabel} must be a plain object`).toBe(Object.prototype);
        for (const [k, v] of Object.entries(val)) {
          assertPlainPrototypes(v, `${pathLabel}.${k}`);
        }
      };
      assertPlainPrototypes(dash);

      // Verify stale running rows are recovered cleanly
      const staleTime = new Date(Date.now() - 300_000).toISOString();
      db.prepare("INSERT INTO runs (run_type, run_date, started_at, status) VALUES ('ingest', '2026-12-21', ?, 'running')").run(
        staleTime
      );
      expect(markStaleRunsFailed(db, 120_000)).toBe(1);
      const staleRow = db.prepare("SELECT status, error_summary FROM runs ORDER BY id DESC LIMIT 1").get() as {
        status: string;
        error_summary: string;
      };
      expect(staleRow.status).toBe("failed");
      expect(staleRow.error_summary).toContain("timeout");
    } finally {
      process.chdir(origCwd);
    }
  });
});
