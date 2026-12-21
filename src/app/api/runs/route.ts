import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { runWeeklyPipeline, type PipelineStep } from "@/lib/pipeline";
import { sanitizeErrorMessage } from "@/lib/benchmark";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => ({}))) as { step?: string; forceDrafts?: boolean };
    const step: PipelineStep =
      body.step && ["all", "ingest", "benchmark", "export"].includes(body.step)
        ? (body.step as PipelineStep)
        : "all";

    const isServerless = Boolean(
      process.env.NETLIFY || process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
    );

    const result = await runWeeklyPipeline(getDb(), {
      step,
      runType: step === "all" || step === "export" ? "manual" : step,
      forceDrafts: Boolean(body.forceDrafts),
      quickMode: isServerless,
    });

    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: sanitizeErrorMessage(err) },
      { status: 500 }
    );
  }
}
