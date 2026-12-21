# Pilgrim AI Search Intelligence — GEO/AEO Visibility Engine

Internal brand intelligence platform tracking consumer hair-fall and hair-growth questions on Reddit, matching opportunities against Pilgrim's verified catalog (`discoverpilgrim.com`), generating brand-safe content drafts, and measuring AI Share of Voice (SOV) across official LLM APIs.

## Architecture Overview

- **Stack:** Next.js 15 (App Router, TypeScript), Tailwind CSS, Node.js `v24` built-in SQLite (`node:sqlite`), Vitest.
- **Database (`data/pilgrim.db`):** SQLite in WAL mode with 7 tables (`runs`, `discussions`, `question_clusters`, `pilgrim_products`, `brand_articles`, `content_drafts`, `benchmark_questions`, `benchmark_responses`) and uniqueness constraints (`discussions.external_id`, `pilgrim_products.handle`, `benchmark_responses(run_id, model, question_id)`).
- **Consumer Signal Discovery (`src/lib/ingest.ts`):** Queries the public Arctic Shift Reddit archive (`arctic-shift.photon-reddit.com`) across `r/IndianSkincareAddicts`, `r/HaircareScience`, and `r/IndianBeautyDeals`, filtering strictly for hair-care discussions and upserting idempotently.
- **Product Knowledge Base (`src/lib/products.ts`):** Auto-ingests hair-care products and existing brand blog articles from `https://discoverpilgrim.com/sitemap.xml` (respecting storefront rate limits without inventing claims or ingredients).
- **Extraction, Semantic Clustering & Scoring (`src/lib/ai.ts`, `src/lib/cluster.ts`, `src/lib/opportunities.ts`):** Batches new discussions through Gemini (`gemini-3.5-flash-lite`), embeds extracted questions (`gemini-embedding-001`), assigns/creates intent-aware clusters via cosine similarity, and scores opportunities deterministically.
- **Content Studio (`src/lib/content.ts`):** Drafts top 3 Markdown opportunities under `output/content/` with `gemini-3.8-flash`, runs a deterministic prohibited-claim validator, and tracks human review status (`pending_review`, `approved`, `needs_revision`).
- **AI SOV Benchmarking (`src/lib/benchmark.ts`):** Evaluates 15 fixed India hair-fall/hair-growth buyer-intent questions across configured official APIs, separating text mentions from domain citations and excluding failed requests from denominators.

## Installation

Requires Node.js `>= 22.13` (tested on `v24.22.1`).

```bash
npm install
cp .env.example .env
```

## Environment Variables

Configure `.env` (keep all keys server-side):

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | Yes (for AI steps) | — | Gemini Developer API key (Free Tier supported) |
| `GEMINI_FAST_MODEL` | No | `gemini-3.5-flash-lite` | Question extraction & high-RPD benchmark model |
| `GEMINI_DRAFT_MODEL` | No | `gemini-3.8-flash` | Top-3 Markdown content drafting |
| `GEMINI_EMBEDDING_MODEL` | No | `gemini-embedding-001` | Semantic question clustering embeddings |
| `GEMINI_BENCHMARK_MODELS` | No | `gemini-3.5-flash-lite,gemini-3.8-flash` | Comma-separated Gemini models for SOV |
| `GEMINI_ENABLE_SEARCH_GROUNDING` | No | `auto` | `auto`, `true`, or `false` (Free Tier restricts `google_search` grounding; `auto` degrades cleanly) |
| `OPENAI_API_KEY` | Optional | — | Enables `gpt-6.2-sol` (`web_search` Responses API) |
| `PERPLEXITY_API_KEY` | Optional | — | Enables `sonar` (Perplexity Chat Completions API) |
| `DATABASE_PATH` | No | `data/pilgrim.db` (or `/tmp` fallback on read-only hosts) | SQLite database file path |

## Database Setup

SQLite schema and the 15 fixed benchmark questions initialize automatically on the first dashboard load or CLI pipeline run. No separate database server or migration command is required.

## Running the Application

```bash
npm run dev
```

Open `http://localhost:3000` for the 5-tab dashboard:
1. Executive Overview
2. Consumer Intelligence
3. Content Opportunities
4. AI Visibility
5. Execution History

For production build & start:

```bash
npm run build
npm run start
```

## Running Ingestion, Benchmarks, and CSV Exports

- **Full weekly workflow** (Pilgrim sync + Reddit ingest + AI clustering + opportunity scoring + 3 content drafts + SOV benchmark + CSV exports):
  ```bash
  npm run weekly
  ```
- **Ingestion & content opportunities only:**
  ```bash
  npm run ingest
  ```
- **AI Share-of-Voice benchmark only:**
  ```bash
  npm run benchmark
  ```
- **Regenerate CSVs from SQLite (`output/questions.csv` & `output/share_of_voice.csv`):**
  ```bash
  npm run export
  ```

## Scheduled Execution

Install a macOS `launchd` user agent (Mondays at 09:00 local time, runs independently of any browser tab):

```bash
chmod +x scripts/install-schedule.sh
./scripts/install-schedule.sh
```

Or on Linux/cron, schedule weekly execution with:

```cron
0 9 * * 1 cd /path/to/05-geo-visibility-engine && npm run weekly >> data/weekly-schedule.log 2>&1
```

## Testing

```bash
npm run typecheck
npm run lint
npm test
```

## External API Requirements & Known Limitations

- **Reddit (`arctic-shift.photon-reddit.com`):** Uses the unauthenticated public Arctic Shift archive because Reddit discontinued self-service OAuth credentials and closed public `.json`/`.rss` endpoints. Arctic Shift is community-maintained with no formal uptime SLA and occasional gateway timeouts under heavy full-text queries (mitigated by querying recent subreddit listings and filtering locally).
- **Pilgrim Catalog (`discoverpilgrim.com`):** Sitemaps (`sitemap_products_1.xml`, `sitemap_articles_1.xml`) reliably provide official hair-care product URLs, titles, and existing blog URLs. Individual `/products/*.json` routes can hit Shopify storefront edge rate limits (`local_rate_limited`), in which case the sync halts detail fetches cleanly and falls back to verified sitemap titles and actives without inventing descriptions or prices.
- **Gemini Free Tier Limits:** Free Tier limits (`gemini-3.5-flash-lite`: ~15 RPM / ~500 RPD; `gemini-3.8-flash`: ~5 RPM / ~20 RPD) do not include the `google_search` grounding tool via the API. When `GEMINI_ENABLE_SEARCH_GROUNDING=auto`, Gemini SOV benchmarking runs without live search citations unless billing is attached to your Google AI Studio project.
- **API vs Consumer UI:** SOV metrics reflect official developer API responses for the 15 fixed questions, not scraped consumer ChatGPT, Gemini, Perplexity, or Google AI Overview web interfaces.
