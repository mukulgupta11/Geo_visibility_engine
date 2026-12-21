import DashboardClient from "@/components/DashboardClient";
import { getDashboardData } from "@/lib/dashboard";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const initialData = getDashboardData(getDb());
  return <DashboardClient initialData={initialData} />;
}
