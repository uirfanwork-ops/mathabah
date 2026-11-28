import Link from "next/link";
import { ChevronRight, Paperclip } from "lucide-react";

import { SessionForm } from "@/components/curriculum/SessionForm";
import { SyllabusImport } from "@/components/curriculum/SyllabusImport";
import { ResourceUploadForm } from "@/components/shared/ResourceUploadForm";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  coverageStats,
  formatSessionDate,
  one,
  sessionState,
  todayLocal,
  type RecordingRow,
} from "@/lib/curriculum/coverage";
import { plannedItems } from "@/lib/curriculum/transcript";

export interface CurriculumSession {
  id: string;
  session_number: number | null;
  session_date: string | null;
  topic: string;
  planned_content: string | null;
  session_recordings: RecordingRow | RecordingRow[] | null;
}

/** Teacher course page → Curriculum tab. */
export function TeacherCurriculum({
  courseId,
  sessions,
  syllabi,
  transcriptIds,
  fileCounts,
}: {
  courseId: string;
  sessions: CurriculumSession[];
  syllabi: { id: string; name: string; file_url: string | null; link_url: string | null }[];
  transcriptIds: Set<string>;
  fileCounts: Map<string, number>;
}) {
  const today = todayLocal();
  const analysed = sessions.filter((s) => {
    const st = one(s.session_recordings)?.status;
    return st === "needs_review" || st === "published";
  });
  const published = analysed.filter((s) => one(s.session_recordings)?.status === "published").length;
  const pcts = analysed
    .map((s) => coverageStats(one(s.session_recordings)?.analysis).pct)
    .filter((p): p is number => p !== null);
  const avg = pcts.length ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : null;
  const pastDue = sessions.filter(
    (s) => s.session_date && s.session_date < today && !transcriptIds.has(s.id) && !one(s.session_recordings)?.recording_url,
  ).length;
  const nextUp = sessions.find((s) => s.session_date && s.session_date >= today);
  const nextNumber = Math.max(0, ...sessions.map((s) => s.session_number ?? 0)) + 1;

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Sessions planned" value={String(sessions.length)} />
        <Stat label="Classes analysed" value={`${analysed.length}`} hint={`${published} published to students`} />
        <Stat label="Average coverage" value={avg === null ? "—" : `${avg}%`} hint="of planned content" />
        <Stat
          label="Next class"
          value={nextUp ? formatSessionDate(nextUp.session_date) : "—"}
          hint={nextUp ? nextUp.topic : pastDue ? `${pastDue} past class${pastDue === 1 ? "" : "es"} need a recording` : undefined}
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Sessions ({sessions.length})</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {sessions.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No sessions yet. Upload your syllabus PDF below and let the portal build the outline, or add
              sessions one at a time.
            </p>
          ) : (
            <ol className="space-y-2">
              {sessions.map((s) => {
                const rec = one(s.session_recordings);
                const state = sessionState(rec, transcriptIds.has(s.id), s.session_date);
                const stats = coverageStats(rec?.analysis);
                const items = plannedItems(s.planned_content, s.topic);
                const files = fileCounts.get(s.id) ?? 0;
                return (
                  <li key={s.id}>
                    <Link
                      href={`/teacher/my-courses/${courseId}/sessions/${s.id}`}
                      className="group grid gap-2 rounded-lg border p-4 transition hover:border-brand-gold sm:grid-cols-[150px_1fr_auto] sm:items-center"
                    >
                      <div className="text-sm">
                        <div className="font-semibold">Session {s.session_number ?? "—"}</div>
                        <div className="text-muted-foreground">{formatSessionDate(s.session_date)}</div>
                      </div>
                      <div className="min-w-0">
                        <div className="truncate font-medium">{s.topic}</div>
                        <div className="text-xs text-muted-foreground">
                          {items.length} planned item{items.length === 1 ? "" : "s"}
                          {files > 0 && (
                            <span className="ml-3 inline-flex items-center gap-1">
                              <Paperclip className="h-3 w-3" />
                              {files} file{files === 1 ? "" : "s"}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        {stats.total > 0 && (rec?.status === "needs_review" || rec?.status === "published") && (
                          <span className="text-sm font-semibold">
                            {stats.covered}/{stats.total} covered
                          </span>
                        )}
                        <Badge variant={state.variant}>{state.label}</Badge>
                        <ChevronRight className="h-4 w-4 text-muted-foreground transition group-hover:translate-x-0.5" />
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ol>
          )}
          <details className="rounded-lg border p-4" open={sessions.length === 0}>
            <summary className="cursor-pointer font-semibold">Add a session</summary>
            <div className="mt-4">
              <SessionForm courseId={courseId} nextNumber={nextNumber} />
            </div>
          </details>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Course syllabus</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <SyllabusImport courseId={courseId} syllabi={syllabi} />
          <ResourceUploadForm
            courseId={courseId}
            mode="teacher"
            kind="syllabus"
            heading="Upload the syllabus (PDF)"
            accept=".pdf,application/pdf"
            defaultName="Course syllabus"
          />
        </CardContent>
      </Card>
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border p-4">
      <p className="text-xs uppercase tracking-wider text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold">{value}</p>
      {hint && <p className="mt-1 truncate text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}
