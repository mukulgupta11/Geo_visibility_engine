"use client";

import { useMemo, useState } from "react";
import type { DashboardData, DraftRow } from "@/lib/dashboard";

type TabId = "overview" | "intelligence" | "opportunities" | "visibility" | "history";

const TABS: Array<{ id: TabId; label: string }> = [
  { id: "overview", label: "Executive Overview" },
  { id: "intelligence", label: "Consumer Intelligence" },
  { id: "opportunities", label: "Content Opportunities" },
  { id: "visibility", label: "AI Visibility" },
  { id: "history", label: "Execution History" },
];

const STATUS_BADGE: Record<string, string> = {
  success: "bg-emerald-50 text-emerald-700 border-emerald-200",
  partial: "bg-amber-50 text-amber-700 border-amber-200",
  failed: "bg-rose-50 text-rose-700 border-rose-200",
  running: "bg-sky-50 text-sky-700 border-sky-200",
  approved: "bg-emerald-50 text-emerald-700 border-emerald-200",
  pending_review: "bg-amber-50 text-amber-700 border-amber-200",
  needs_revision: "bg-rose-50 text-rose-700 border-rose-200",
};

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  return iso.replace("T", " ").slice(0, 19) + " UTC";
}

export default function DashboardClient({ initialData }: { initialData: DashboardData }) {
  const [data, setData] = useState<DashboardData>(initialData);
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [runningStep, setRunningStep] = useState<string | null>(null);
  const [runMessage, setRunMessage] = useState<string | null>(null);

  // Consumer Intelligence filters
  const [searchTerm, setSearchTerm] = useState("");
  const [intentFilter, setIntentFilter] = useState("all");
  const [expandedClusterId, setExpandedClusterId] = useState<number | null>(null);

  // Content Opportunities preview
  const [selectedDraftId, setSelectedDraftId] = useState<number | null>(
    initialData.drafts[0]?.id ?? null
  );

  // AI Visibility filters
  const [modelFilter, setModelFilter] = useState("all");
  const [onlyAbsent, setOnlyAbsent] = useState(false);
  const [expandedResponseId, setExpandedResponseId] = useState<number | null>(null);

  async function refreshDashboard() {
    const res = await fetch("/api/dashboard", { cache: "no-store" });
    if (res.ok) {
      const next = (await res.json()) as DashboardData;
      setData(next);
      if (next.drafts.length > 0 && !next.drafts.some((d) => d.id === selectedDraftId)) {
        setSelectedDraftId(next.drafts[0].id);
      }
    }
  }

  async function triggerRun(step: "all" | "ingest" | "benchmark") {
    setRunningStep(step);
    setRunMessage(null);
    try {
      const stepsToRun: Array<"ingest" | "benchmark"> =
        step === "all" ? ["ingest", "benchmark"] : [step];
      const combinedNotes: string[] = [];

      for (const s of stepsToRun) {
        if (s === "benchmark" && data.isServerless) {
          const chunks = [
            ["q01", "q02", "q03"],
            ["q04", "q05", "q06"],
            ["q07", "q08", "q09"],
            ["q10", "q11", "q12"],
            ["q13", "q14", "q15"],
          ];
          let runId: number | undefined;
          let lastJson: { status?: string; notes?: string[]; error?: string } = {};

          for (let idx = 0; idx < chunks.length; idx++) {
            setRunMessage(`Running SOV Benchmark chunk ${idx + 1}/${chunks.length}...`);
            const res = await fetch("/api/runs", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                step: "benchmark",
                existingRunId: runId,
                questionIds: chunks[idx],
                finalizeRun: idx === chunks.length - 1,
              }),
            });
            const json = (await res.json()) as {
              runId?: number;
              status?: string;
              notes?: string[];
              error?: string;
            };
            if (!res.ok) {
              setRunMessage(json.error || `Benchmark chunk ${idx + 1} failed`);
              await refreshDashboard();
              return;
            }
            if (json.runId) runId = json.runId;
            lastJson = json;
          }
          if (lastJson.notes?.length) {
            combinedNotes.push(`benchmark: ${lastJson.notes.slice(0, 2).join(" · ")}`);
          }
        } else {
          const res = await fetch("/api/runs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ step: s }),
          });
          const json = (await res.json()) as {
            status?: string;
            notes?: string[];
            error?: string;
          };
          if (!res.ok) {
            setRunMessage(json.error || `Run (${s}) failed`);
            await refreshDashboard();
            return;
          }
          if (json.notes?.length) {
            combinedNotes.push(`${s}: ${json.notes.slice(0, 2).join(" · ")}`);
          }
        }
      }

      setRunMessage(`Completed: ${combinedNotes.join(" | ")}`);
      await refreshDashboard();
    } catch {
      setRunMessage("Pipeline request failed or exceeded host timeout; refreshed execution history.");
      await refreshDashboard().catch(() => undefined);
    } finally {
      setRunningStep(null);
    }
  }

  async function updateDraftStatus(draftId: number, reviewStatus: string) {
    const res = await fetch(`/api/content/${draftId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ review_status: reviewStatus }),
    });
    if (res.ok) {
      setData((prev) => ({
        ...prev,
        drafts: prev.drafts.map((d) =>
          d.id === draftId ? { ...d, review_status: reviewStatus } : d
        ),
      }));
    }
  }

  const filteredClusters = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return data.clusters.filter((c) => {
      if (intentFilter !== "all" && c.primary_intent !== intentFilter) return false;
      if (!q) return true;
      return (
        c.representative_question.toLowerCase().includes(q) ||
        c.main_topic.toLowerCase().includes(q) ||
        c.discussions.some((d) => d.title.toLowerCase().includes(q))
      );
    });
  }, [data.clusters, searchTerm, intentFilter]);

  const activeDraft: DraftRow | null =
    data.drafts.find((d) => d.id === selectedDraftId) || data.drafts[0] || null;

  const filteredResponses = useMemo(() => {
    return data.sovSummary.recentResponses.filter((r) => {
      if (modelFilter !== "all" && r.model !== modelFilter) return false;
      if (onlyAbsent && r.mentioned_brands.includes("Pilgrim")) return false;
      return true;
    });
  }, [data.sovSummary.recentResponses, modelFilter, onlyAbsent]);

  const availableModels = useMemo(
    () => Array.from(new Set(data.sovSummary.recentResponses.map((r) => r.model))),
    [data.sovSummary.recentResponses]
  );

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-6">
          <div>
            <div className="flex items-center gap-2">
              <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-600" />
              <h1 className="text-lg font-semibold tracking-tight text-slate-900">
                Pilgrim AI Search Intelligence
              </h1>
              <span className="rounded border border-slate-200 bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">
                Hair Fall &amp; Hair Growth
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              GEO/AEO Visibility Engine · Consumer Signal Discovery · Official API Benchmarking
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => triggerRun("ingest")}
              disabled={runningStep !== null}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {runningStep === "ingest" ? "Ingesting..." : "Run Ingest"}
            </button>
            <button
              onClick={() => triggerRun("benchmark")}
              disabled={runningStep !== null}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {runningStep === "benchmark" ? "Benchmarking..." : "Run SOV Benchmark"}
            </button>
            <button
              onClick={() => triggerRun("all")}
              disabled={runningStep !== null}
              className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {runningStep === "all" ? "Running Weekly..." : "Run Full Weekly Workflow"}
            </button>
          </div>
        </div>

        <nav className="mx-auto flex max-w-7xl gap-1 overflow-x-auto px-4 sm:px-6">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`border-b-2 px-3 py-2.5 text-xs font-medium whitespace-nowrap transition-colors ${
                activeTab === tab.id
                  ? "border-slate-900 text-slate-900"
                  : "border-transparent text-slate-500 hover:text-slate-800"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </nav>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
        {data.snapshotFallback && (
          <div className="rounded-lg border border-sky-200 bg-sky-50 px-4 py-3 text-xs text-sky-900">
            <strong>Showing committed repository outputs (`output/`).</strong> Ephemeral serverless
            storage started empty; use <strong>Run Ingest</strong> or <strong>Run SOV Benchmark</strong>{" "}
            above to run live quick passes in `/tmp`.
          </div>
        )}

        {!data.configStatus.geminiConfigured && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
            <strong>GEMINI_API_KEY is not set in `.env`.</strong> Public Reddit ingestion and Pilgrim
            catalog sync work without keys, while AI question clustering, draft generation, and
            Gemini SOV benchmarking require a Gemini API key.
          </div>
        )}

        {runMessage && (
          <div className="rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-700 shadow-xs">
            {runMessage}
          </div>
        )}

        {activeTab === "overview" && (
          <>
            <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium text-slate-500">Collected Discussions</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">{data.kpis.totalDiscussions}</p>
                <p className="mt-1 text-xs text-slate-500">
                  Across {data.kpis.totalClusters} question groups
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium text-slate-500">Rising Topics (7d)</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">{data.kpis.risingClusters}</p>
                <p className="mt-1 text-xs text-slate-500">Clusters outpacing prior 7 days</p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium text-slate-500">Pilgrim Mention SOV</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">
                  {data.kpis.latestPilgrimMentionSov !== null
                    ? `${data.kpis.latestPilgrimMentionSov}%`
                    : "—"}
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  {data.kpis.pilgrimSovDelta !== null
                    ? `${data.kpis.pilgrimSovDelta >= 0 ? "+" : ""}${data.kpis.pilgrimSovDelta}% vs prior run`
                    : "API benchmark share"}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium text-slate-500">Pilgrim Citation SOV</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">
                  {data.kpis.latestPilgrimCitationSov !== null
                    ? `${data.kpis.latestPilgrimCitationSov}%`
                    : "—"}
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  {data.kpis.pilgrimProductsCount} verified SKUs · {data.kpis.brandArticlesCount} articles
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <p className="text-xs font-medium text-slate-500">Latest Execution</p>
                <p className="mt-1 text-sm font-semibold">
                  {data.kpis.latestRun ? (
                    <span
                      className={`inline-block rounded border px-2 py-0.5 text-xs ${
                        STATUS_BADGE[data.kpis.latestRun.status] || "border-slate-200"
                      }`}
                    >
                      {data.kpis.latestRun.status} (#{data.kpis.latestRun.id})
                    </span>
                  ) : (
                    "No runs yet"
                  )}
                </p>
                <p className="mt-1.5 text-xs text-slate-500">
                  {data.kpis.latestRun ? fmtTime(data.kpis.latestRun.finished_at || data.kpis.latestRun.started_at) : "Run weekly pipeline"}
                </p>
              </div>
            </section>

            <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="text-sm font-semibold">Competitor AI Mention Share (Latest Run)</h2>
                  <span className="text-xs text-slate-500">Official API Benchmark</span>
                </div>
                {data.sovSummary.brandComparison.length === 0 ? (
                  <p className="py-6 text-xs text-slate-500">
                    No completed AI benchmark responses yet. Configure GEMINI_API_KEY and run SOV Benchmark.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {data.sovSummary.brandComparison
                      .slice()
                      .sort((a, b) => b.mentionSov - a.mentionSov)
                      .map((row) => (
                        <div key={row.brand} className="space-y-1">
                          <div className="flex justify-between text-xs">
                            <span className={row.brand === "Pilgrim" ? "font-semibold text-emerald-700" : "font-medium"}>
                              {row.brand}
                            </span>
                            <span className="tabular-nums text-slate-600">
                              {row.mentionSov}% ({row.mentions}/{row.totalQuestions}) · Cited {row.citationSov}%
                            </span>
                          </div>
                          <div className="h-2 w-full overflow-hidden rounded bg-slate-100">
                            <div
                              className={`h-full ${row.brand === "Pilgrim" ? "bg-emerald-600" : "bg-slate-600"}`}
                              style={{ width: `${Math.min(100, row.mentionSov)}%` }}
                            />
                          </div>
                        </div>
                      ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="text-sm font-semibold">Top Emerging &amp; High-Opportunity Questions</h2>
                  <button
                    onClick={() => setActiveTab("intelligence")}
                    className="text-xs font-medium text-slate-600 hover:text-slate-900"
                  >
                    View all →
                  </button>
                </div>
                {data.clusters.length === 0 ? (
                  <p className="py-6 text-xs text-slate-500">
                    No extracted question clusters yet. Run Ingest with GEMINI_API_KEY configured.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {data.clusters.slice(0, 6).map((c) => (
                      <div key={c.id} className="py-2.5">
                        <div className="flex items-start justify-between gap-2">
                          <p className="text-xs font-medium text-slate-900">{c.representative_question}</p>
                          <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-slate-700">
                            Score {c.opportunity_score}
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] text-slate-500">
                          {c.mentions_count} discussions · latest {c.latest_date} · intent: {c.primary_intent}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </>
        )}

        {activeTab === "intelligence" && (
          <section className="rounded-lg border border-slate-200 bg-white p-4">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold">Consumer Question Groups ({filteredClusters.length})</h2>
                <p className="text-xs text-slate-500">
                  Real consumer signals from r/IndianSkincareAddicts, r/HaircareScience &amp; r/IndianBeautyDeals
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <input
                  type="search"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Search questions or topics..."
                  className="rounded-md border border-slate-300 px-2.5 py-1.5 text-xs focus:border-slate-500 focus:outline-none"
                />
                <select
                  value={intentFilter}
                  onChange={(e) => setIntentFilter(e.target.value)}
                  className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                >
                  <option value="all">All intents</option>
                  <option value="question">question</option>
                  <option value="discovery">discovery</option>
                  <option value="comparison">comparison</option>
                  <option value="complaint">complaint</option>
                  <option value="routine">routine</option>
                  <option value="purchase">purchase</option>
                </select>
              </div>
            </div>

            {filteredClusters.length === 0 ? (
              <p className="py-8 text-center text-xs text-slate-500">No matching question groups found.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-2 pr-3 font-medium">ID</th>
                      <th className="py-2 pr-3 font-medium">Question Group</th>
                      <th className="py-2 pr-3 font-medium">Intent</th>
                      <th className="py-2 pr-3 font-medium">Mentions</th>
                      <th className="py-2 pr-3 font-medium">Latest</th>
                      <th className="py-2 font-medium">Sources</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredClusters.map((c) => {
                      const isExpanded = expandedClusterId === c.id;
                      return (
                        <tr key={c.id} className="align-top">
                          <td className="py-2.5 pr-3 tabular-nums text-slate-500">#{c.id}</td>
                          <td className="py-2.5 pr-3">
                            <p className="font-medium text-slate-900">{c.representative_question}</p>
                            <p className="mt-0.5 text-[11px] text-slate-500">Topic: {c.main_topic}</p>
                            {isExpanded && c.discussions.length > 0 && (
                              <ul className="mt-2 space-y-1 rounded border border-slate-200 bg-slate-50 p-2">
                                {c.discussions.map((d) => (
                                  <li key={d.id} className="text-[11px]">
                                    <a
                                      href={d.url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="font-medium text-sky-700 hover:underline"
                                    >
                                      r/{d.subreddit}: {d.title}
                                    </a>{" "}
                                    <span className="text-slate-500">
                                      ({d.published_at.slice(0, 10)} · {d.score} pts)
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </td>
                          <td className="py-2.5 pr-3">
                            <span className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px]">
                              {c.primary_intent}
                            </span>
                          </td>
                          <td className="py-2.5 pr-3 font-semibold tabular-nums">{c.mentions_count}</td>
                          <td className="py-2.5 pr-3 whitespace-nowrap text-slate-600">{c.latest_date}</td>
                          <td className="py-2.5">
                            <button
                              onClick={() => setExpandedClusterId(isExpanded ? null : c.id)}
                              className="text-sky-700 hover:underline"
                            >
                              {isExpanded ? "Hide threads" : `View ${c.discussions.length || c.example_urls.length} threads`}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {activeTab === "opportunities" && (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <section className="space-y-3 lg:col-span-6">
              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="text-sm font-semibold">Prioritized Content Opportunities</h2>
                  <span className="text-xs text-slate-500">Deterministic scoring</span>
                </div>
                {data.clusters.length === 0 ? (
                  <p className="py-6 text-xs text-slate-500">No scored opportunities available yet.</p>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {data.clusters.slice(0, 15).map((c) => (
                      <div key={c.id} className="py-3">
                        <div className="flex items-start justify-between gap-2">
                          <p className="text-xs font-semibold text-slate-900">
                            {c.representative_question}
                          </p>
                          <span className="shrink-0 rounded bg-emerald-50 px-2 py-0.5 text-xs font-semibold tabular-nums text-emerald-700">
                            {c.opportunity_score}
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] text-slate-600">{c.opportunity_reason}</p>
                        {c.matched_products.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {c.matched_products.map((p) => (
                              <a
                                key={p.url}
                                href={p.url}
                                target="_blank"
                                rel="noreferrer"
                                className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] text-sky-700 hover:underline"
                              >
                                {p.title}
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>

            <section className="space-y-3 lg:col-span-6">
              <div className="rounded-lg border border-slate-200 bg-white p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold">Generated Content Drafts ({data.drafts.length})</h2>
                  <button
                    onClick={() => triggerRun("ingest")}
                    disabled={runningStep !== null}
                    className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium hover:bg-slate-50 disabled:opacity-50"
                  >
                    Refresh Drafts
                  </button>
                </div>

                {data.drafts.length === 0 ? (
                  <p className="py-6 text-xs text-slate-500">
                    No content drafts generated yet. Run Ingest with GEMINI_API_KEY configured to create the top 3 Markdown drafts.
                  </p>
                ) : (
                  <>
                    <div className="mb-3 flex flex-wrap gap-1.5">
                      {data.drafts.map((d) => (
                        <button
                          key={d.id}
                          onClick={() => setSelectedDraftId(d.id)}
                          className={`rounded border px-2.5 py-1 text-xs ${
                            activeDraft?.id === d.id
                              ? "border-slate-900 bg-slate-900 text-white"
                              : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                          }`}
                        >
                          {d.content_type.toUpperCase()}: {d.title.slice(0, 32)}…
                        </button>
                      ))}
                    </div>

                    {activeDraft && (
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`rounded border px-2 py-0.5 font-medium ${
                                activeDraft.safety_passed
                                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                                  : "border-rose-200 bg-rose-50 text-rose-700"
                              }`}
                            >
                              {activeDraft.safety_passed ? "Safety Check Passed" : "Safety Flagged"}
                            </span>
                            <span
                              className={`rounded border px-2 py-0.5 font-medium ${
                                STATUS_BADGE[activeDraft.review_status] || "border-slate-200"
                              }`}
                            >
                              {activeDraft.review_status}
                            </span>
                            <span className="text-slate-500">{activeDraft.file_path}</span>
                          </div>
                          <select
                            aria-label="Human review status"
                            value={activeDraft.review_status}
                            onChange={(e) => updateDraftStatus(activeDraft.id, e.target.value)}
                            className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                          >
                            <option value="pending_review">pending_review</option>
                            <option value="approved">approved</option>
                            <option value="needs_revision">needs_revision</option>
                          </select>
                        </div>

                        <pre className="max-h-[540px] overflow-auto rounded border border-slate-200 bg-slate-950 p-4 text-xs leading-relaxed whitespace-pre-wrap text-slate-100">
                          {activeDraft.markdown}
                        </pre>
                      </div>
                    )}
                  </>
                )}
              </div>
            </section>
          </div>
        )}

        {activeTab === "visibility" && (
          <div className="space-y-6">
            <div className="rounded-lg border border-slate-200 bg-slate-100 px-4 py-2.5 text-xs text-slate-700">
              <strong>Methodology Note:</strong> Measurements reflect official developer API responses
              for fixed buyer-intent questions (not scraped consumer web UIs). Mention Share and Source
              Citation Share are tracked separately; failed API calls are excluded from denominators.
            </div>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <section className="rounded-lg border border-slate-200 bg-white p-4">
                <h2 className="mb-3 text-sm font-semibold">Brand Mention vs Citation Share (Latest Run)</h2>
                {data.sovSummary.brandComparison.length === 0 ? (
                  <p className="py-6 text-xs text-slate-500">No benchmark data recorded yet.</p>
                ) : (
                  <div className="space-y-3">
                    {data.sovSummary.brandComparison.map((row) => (
                      <div key={row.brand} className="space-y-1">
                        <div className="flex justify-between text-xs">
                          <span className={row.brand === "Pilgrim" ? "font-semibold text-emerald-700" : "font-medium"}>
                            {row.brand}
                          </span>
                          <span className="tabular-nums text-slate-600">
                            Mentions {row.mentionSov}% ({row.mentions}/{row.totalQuestions}) · Citations {row.citationSov}%
                          </span>
                        </div>
                        <div className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded bg-slate-100">
                          <div
                            className={row.brand === "Pilgrim" ? "bg-emerald-600" : "bg-slate-700"}
                            style={{ width: `${Math.min(100, row.mentionSov)}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="rounded-lg border border-slate-200 bg-white p-4">
                <h2 className="mb-3 text-sm font-semibold">Model-by-Model Comparison (Latest Run)</h2>
                {data.sovSummary.modelComparison.length === 0 ? (
                  <p className="py-6 text-xs text-slate-500">No model comparison data available.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 text-slate-500">
                          <th className="py-2 pr-2 font-medium">Model</th>
                          <th className="py-2 pr-2 font-medium">Valid Qs</th>
                          {data.sovSummary.modelComparison[0].brands.map((b) => (
                            <th key={b.brand} className="py-2 pr-2 font-medium">
                              {b.brand.replace(" Skin Science", "")}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {data.sovSummary.modelComparison.map((m) => (
                          <tr key={m.model}>
                            <td className="py-2 pr-2 font-medium">
                              {m.model}
                              <span className="block text-[10px] text-slate-500">
                                {m.groundingUsed ? "web-grounded" : "model knowledge"}
                              </span>
                            </td>
                            <td className="py-2 pr-2 tabular-nums">
                              {m.totalQuestions}
                              {m.failedQuestions > 0 ? ` (${m.failedQuestions} err)` : ""}
                            </td>
                            {m.brands.map((b) => (
                              <td
                                key={b.brand}
                                className={`py-2 pr-2 tabular-nums ${
                                  b.brand === "Pilgrim" ? "font-semibold text-emerald-700" : ""
                                }`}
                              >
                                {b.mentionSov}%
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <section className="rounded-lg border border-slate-200 bg-white p-4">
                <h2 className="mb-3 text-sm font-semibold">Historical Mention SOV Trend</h2>
                {data.sovSummary.historicalTrend.length === 0 ? (
                  <p className="py-4 text-xs text-slate-500">No historical trend runs yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 text-slate-500">
                          <th className="py-1.5 pr-2 font-medium">Run</th>
                          <th className="py-1.5 pr-2 font-medium">Date</th>
                          <th className="py-1.5 pr-2 font-medium">Pilgrim</th>
                          <th className="py-1.5 pr-2 font-medium">Minimalist</th>
                          <th className="py-1.5 pr-2 font-medium">Mamaearth</th>
                          <th className="py-1.5 font-medium">Derma Co</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {data.sovSummary.historicalTrend.map((t) => (
                          <tr key={t.runId}>
                            <td className="py-1.5 pr-2 tabular-nums">#{t.runId}</td>
                            <td className="py-1.5 pr-2">{t.runDate}</td>
                            <td className="py-1.5 pr-2 font-semibold tabular-nums text-emerald-700">
                              {t.brandSov["Pilgrim"] ?? 0}%
                            </td>
                            <td className="py-1.5 pr-2 tabular-nums">{t.brandSov["Minimalist"] ?? 0}%</td>
                            <td className="py-1.5 pr-2 tabular-nums">{t.brandSov["Mamaearth"] ?? 0}%</td>
                            <td className="py-1.5 tabular-nums">{t.brandSov["The Derma Co"] ?? 0}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <section className="rounded-lg border border-slate-200 bg-white p-4">
                <h2 className="mb-3 text-sm font-semibold">Top Domains Cited by AI Models</h2>
                {data.sovSummary.topCitedDomains.length === 0 ? (
                  <p className="py-4 text-xs text-slate-500">
                    No external citation URLs returned yet (free-tier ungrounded models do not emit Search Grounding chunks).
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {data.sovSummary.topCitedDomains.map((d) => (
                      <span
                        key={d.domain}
                        className="rounded border border-slate-200 bg-slate-50 px-2 py-1 text-xs"
                      >
                        {d.domain} <strong className="tabular-nums">({d.count})</strong>
                      </span>
                    ))}
                  </div>
                )}
              </section>
            </div>

            {data.sovSummary.absentQuestions.length > 0 && (
              <section className="rounded-lg border border-slate-200 bg-white p-4">
                <h2 className="mb-3 text-sm font-semibold">
                  Questions Where Pilgrim Is Absent ({data.sovSummary.absentQuestions.length})
                </h2>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-500">
                        <th className="py-1.5 pr-3 font-medium">Model</th>
                        <th className="py-1.5 pr-3 font-medium">Question</th>
                        <th className="py-1.5 font-medium">Competitors Mentioned Instead</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.sovSummary.absentQuestions.slice(0, 20).map((aq, i) => (
                        <tr key={`${aq.model}-${aq.questionId}-${i}`}>
                          <td className="py-1.5 pr-3 font-medium">{aq.model}</td>
                          <td className="py-1.5 pr-3">{aq.questionText}</td>
                          <td className="py-1.5 text-slate-600">
                            {aq.mentionedBrands.length > 0 ? aq.mentionedBrands.join(", ") : "None"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            <section className="rounded-lg border border-slate-200 bg-white p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">
                  Raw Benchmark Responses ({filteredResponses.length}) · Pilgrim Absent in{" "}
                  {data.sovSummary.absentQuestions.length} answers (latest run)
                </h2>
                <div className="flex items-center gap-3 text-xs">
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={onlyAbsent}
                      onChange={(e) => setOnlyAbsent(e.target.checked)}
                    />
                    Pilgrim absent only
                  </label>
                  <select
                    value={modelFilter}
                    onChange={(e) => setModelFilter(e.target.value)}
                    className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                  >
                    <option value="all">All models</option>
                    {availableModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="divide-y divide-slate-100 text-xs">
                {filteredResponses.map((r) => {
                  const open = expandedResponseId === r.id;
                  return (
                    <div key={r.id} className="py-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="mr-2 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium">
                            {r.model}
                          </span>
                          <span className="font-medium text-slate-900">{r.question_text}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] text-slate-500">
                            {r.status === "failed"
                              ? `FAILED: ${r.error_message || "error"}`
                              : r.mentioned_brands.length > 0
                                ? `Mentions: ${r.mentioned_brands.join(", ")}`
                                : "No tracked brands mentioned"}
                          </span>
                          {r.raw_response && (
                            <button
                              onClick={() => setExpandedResponseId(open ? null : r.id)}
                              className="text-sky-700 hover:underline"
                            >
                              {open ? "Hide" : "Inspect"}
                            </button>
                          )}
                        </div>
                      </div>
                      {open && r.raw_response && (
                        <div className="mt-2 space-y-2 rounded border border-slate-200 bg-slate-50 p-3">
                          <p className="whitespace-pre-wrap text-xs text-slate-800">{r.raw_response}</p>
                          {r.citations.length > 0 && (
                            <div className="border-t border-slate-200 pt-2">
                              <p className="text-[11px] font-semibold text-slate-600">Cited Sources:</p>
                              <ul className="mt-1 space-y-0.5">
                                {r.citations.map((c, idx) => (
                                  <li key={idx}>
                                    <a
                                      href={c.url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="text-[11px] text-sky-700 hover:underline"
                                    >
                                      {c.title || c.url}
                                    </a>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          </div>
        )}

        {activeTab === "history" && (
          <section className="rounded-lg border border-slate-200 bg-white p-4">
            <h2 className="mb-3 text-sm font-semibold">Pipeline Execution History ({data.runs.length})</h2>
            {data.runs.length === 0 ? (
              <p className="py-6 text-xs text-slate-500">No executions recorded yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-2 pr-3 font-medium">Run</th>
                      <th className="py-2 pr-3 font-medium">Type</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 font-medium">Ingested (New)</th>
                      <th className="py-2 pr-3 font-medium">Bench OK / Err</th>
                      <th className="py-2 pr-3 font-medium">Retries</th>
                      <th className="py-2 pr-3 font-medium">Started</th>
                      <th className="py-2 font-medium">Summary / Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.runs.map((r) => (
                      <tr key={r.id} className="align-top">
                        <td className="py-2 pr-3 tabular-nums">#{r.id}</td>
                        <td className="py-2 pr-3">{r.run_type}</td>
                        <td className="py-2 pr-3">
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${
                              STATUS_BADGE[r.status] || "border-slate-200"
                            }`}
                          >
                            {r.status}
                          </span>
                        </td>
                        <td className="py-2 pr-3 tabular-nums">
                          {r.ingested_count} ({r.new_discussions_count})
                        </td>
                        <td className="py-2 pr-3 tabular-nums">
                          {r.benchmark_success_count} / {r.benchmark_fail_count}
                        </td>
                        <td className="py-2 pr-3 tabular-nums">{r.retries_count}</td>
                        <td className="py-2 pr-3 whitespace-nowrap text-slate-500">
                          {fmtTime(r.started_at)}
                        </td>
                        <td className="py-2 text-slate-600">{r.error_summary || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
