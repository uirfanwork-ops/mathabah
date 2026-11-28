/** Pure helpers shared by teacher and student curriculum views. */

export type ItemStatus = "covered" | "partial" | "not_covered";

export interface CoverageItem {
  item: string;
  status: ItemStatus;
  timestamp: string | null;
  evidence: string;
}

export interface StoredAnalysis {
  summary?: string;
  items?: CoverageItem[];
  unplanned?: { topic: string; timestamp: string | null }[];
  best_match_session_number?: number | null;
  match_confidence?: "high" | "medium" | "low";
  note?: string | null;
  model?: string;
}

export type RecordingStatus = "pending" | "processing" | "needs_review" | "published" | "failed";

export interface RecordingRow {
  status: RecordingStatus;
  analysis: StoredAnalysis | null;
  recording_url: string | null;
  summary?: string | null;
}

/** PostgREST returns a 1:1 embed as an object or a one-element array. */
export function one<T>(v: T | T[] | null | undefined): T | null {
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

export function coverageStats(analysis: StoredAnalysis | null | undefined) {
  const items = analysis?.items ?? [];
  const covered = items.filter((i) => i.status === "covered").length;
  const partial = items.filter((i) => i.status === "partial").length;
  const total = items.length;
  const pct = total ? Math.round(((covered + partial * 0.5) / total) * 100) : null;
  return { covered, partial, total, pct };
}

export const ITEM_LABEL: Record<ItemStatus, string> = {
  covered: "Covered",
  partial: "Partly covered",
  not_covered: "Not covered",
};

export const ITEM_VARIANT: Record<ItemStatus, "success" | "warning" | "secondary"> = {
  covered: "success",
  partial: "warning",
  not_covered: "secondary",
};

/** Today's date in the academy's timezone, as YYYY-MM-DD. */
export function todayLocal() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date());
}

/** "Tue, Jan 13, 2026" — date-only values are pinned to midday to avoid TZ drift. */
export function formatSessionDate(d: string | null | undefined) {
  if (!d) return "Date TBC";
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${d}T12:00:00Z`));
}

/** Teacher-facing state of a session's recording workflow. */
export function sessionState(
  rec: RecordingRow | null,
  hasTranscript: boolean,
  sessionDate: string | null,
): { label: string; variant: "success" | "warning" | "destructive" | "secondary" | "outline" | "default" } {
  if (rec?.status === "published") return { label: "Published", variant: "success" };
  if (rec?.status === "needs_review") return { label: "Needs review", variant: "warning" };
  if (rec?.status === "processing") return { label: "Analysing…", variant: "default" };
  if (rec?.status === "failed") return { label: "Analysis failed", variant: "destructive" };
  if (hasTranscript) return { label: "Ready to analyse", variant: "default" };
  if (sessionDate && sessionDate > todayLocal()) return { label: "Upcoming", variant: "outline" };
  return { label: "Add recording", variant: "secondary" };
}
