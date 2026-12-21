import { closeDb, getDb } from "../lib/db";
import { runWeeklyPipeline, type PipelineStep } from "../lib/pipeline";

async function main() {
  const stepArg = process.argv.find((a) => a.startsWith("--step="))?.split("=")[1] as PipelineStep | undefined;
  const step: PipelineStep = stepArg && ["all", "ingest", "benchmark", "export"].includes(stepArg) ? stepArg : "all";
  const forceDrafts = process.argv.includes("--force-drafts");

  const db = getDb();
  try {
    console.log(`[Pilgrim GEO] Starting weekly pipeline (step=${step})...`);
    const result = await runWeeklyPipeline(db, { step, forceDrafts });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "failed") {
      process.exitCode = 1;
    }
  } finally {
    closeDb();
  }
}

main().catch((err) => {
  console.error("[Pilgrim GEO] Fatal pipeline error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
