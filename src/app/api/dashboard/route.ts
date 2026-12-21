import { NextResponse } from "next/server";
import { getDashboardData } from "@/lib/dashboard";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const data = getDashboardData(getDb());
  return NextResponse.json(data);
}
