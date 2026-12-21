import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";

const VALID_STATUSES = new Set(["pending_review", "approved", "needs_revision"]);

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const draftId = Number(id);
  if (!Number.isInteger(draftId) || draftId <= 0) {
    return NextResponse.json({ error: "Invalid draft ID" }, { status: 400 });
  }

  const body = (await req.json().catch(() => ({}))) as { review_status?: string };
  if (!body.review_status || !VALID_STATUSES.has(body.review_status)) {
    return NextResponse.json({ error: "Invalid review_status" }, { status: 400 });
  }

  const db = getDb();
  const res = db
    .prepare("UPDATE content_drafts SET review_status = ? WHERE id = ?")
    .run(body.review_status, draftId);

  if (res.changes === 0) {
    return NextResponse.json({ error: "Draft not found" }, { status: 404 });
  }

  return NextResponse.json({ id: draftId, review_status: body.review_status });
}
