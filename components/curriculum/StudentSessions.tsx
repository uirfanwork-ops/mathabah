import { CheckCircle2, Circle, CircleDashed, FileText, Link as LinkIcon, PlayCircle } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import {
  coverageStats,
  formatSessionDate,
  one,
  todayLocal,
  type RecordingRow,
} from "@/lib/curriculum/coverage";
import { plannedItems } from "@/lib/curriculum/transcript";

interface Session {
  id: string;
  session_number: number | null;
  session_date: string | null;
  topic: string;
  planned_content: string | null;
  // Only published recordings are readable by students (RLS).
  session_recordings: (RecordingRow & { summary: string | null }) | (RecordingRow & { summary: string | null })[] | null;
}
interface Resource {
  id: string;
  name: string;
  description: string | null;
  file_url: string | null;
  link_url: string | null;
  kind?: string | null;
  session_id?: string | null;
}

const STATUS_ICON = {
  covered: <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700" aria-label="Covered" />,
  partial: <CircleDashed className="h-4 w-4 shrink-0 text-amber-700" aria-label="Partly covered" />,
  not_covered: <Circle className="h-4 w-4 shrink-0 text-gray-400" aria-label="Not covered yet" />,
} as const;

/** Student course page → Sessions tab: the semester outline + class notes. */
export function StudentSessions({ sessions, resources }: { sessions: Session[]; resources: Resource[] }) {
  const today = todayLocal();
  const syllabi = resources.filter((r) => r.kind === "syllabus");
  const filesBySession = new Map<string, Resource[]>();
  for (const r of resources) {
    if (!r.session_id) continue;
    filesBySession.set(r.session_id, [...(filesBySession.get(r.session_id) ?? []), r]);
  }
  const nextId = sessions.find((s) => s.session_date && s.session_date >= today)?.id;
  const lastPublishedId = [...sessions].reverse().find((s) => one(s.session_recordings)?.status === "published")?.id;

  if (sessions.length === 0 && syllabi.length === 0) {
    return <p className="text-sm text-muted-foreground">Your teacher hasn&apos;t posted the course outline yet.</p>;
  }

  return (
    <div className="space-y-4">
      {syllabi.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {syllabi.map((s) => (
            <a
              key={s.id}
              href={s.file_url || s.link_url || "#"}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:border-brand-gold"
            >
              <FileText className="h-4 w-4 text-brand-gold" />
              {s.name}
            </a>
          ))}
        </div>
      )}

      <ol className="space-y-3">
        {sessions.map((s) => {
          const rec = one(s.session_recordings);
          const published = rec?.status === "published";
          const items = plannedItems(s.planned_content, s.topic);
          const covered = published ? rec?.analysis?.items ?? [] : [];
          const stats = coverageStats(rec?.analysis);
          const files = filesBySession.get(s.id) ?? [];
          const isNext = s.id === nextId;
          return (
            <li key={s.id}>
              <details
                className={`group rounded-lg border p-4 ${isNext ? "border-brand-gold" : ""}`}
                open={s.id === lastPublishedId || isNext}
              >
                <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2">
                  <span>
                    <span className="block text-sm text-muted-foreground">
                      Session {s.session_number ?? "—"} · {formatSessionDate(s.session_date)}
                    </span>
                    <span className="block font-semibold">{s.topic}</span>
                  </span>
                  <span className="flex items-center gap-2">
                    {isNext && <Badge variant="outline">Next class</Badge>}
                    {published && stats.total > 0 && (
                      <Badge variant="success">
                        {stats.covered}/{stats.total} covered
                      </Badge>
                    )}
                    {published && <Badge variant="success">Notes posted</Badge>}
                  </span>
                </summary>

                <div className="mt-4 space-y-4 text-sm">
                  {published && rec?.recording_url && (
                    <a
                      href={rec.recording_url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-2 rounded-md bg-brand-crimson px-4 py-2 font-semibold text-brand-parchment"
                    >
                      <PlayCircle className="h-4 w-4" />
                      Watch the recording
                    </a>
                  )}
                  {published && rec?.summary && (
                    <div>
                      <p className="mb-1 font-semibold">Class summary</p>
                      <p className="whitespace-pre-wrap leading-relaxed">{rec.summary}</p>
                    </div>
                  )}

                  <div>
                    <p className="mb-1 font-semibold">{published ? "Planned content" : "What will be covered"}</p>
                    <ul className="space-y-1.5">
                      {(published && covered.length ? covered : items.map((item) => ({ item, status: null, timestamp: null }))).map(
                        (it, i) => (
                          <li key={i} className="flex items-start gap-2">
                            {it.status ? STATUS_ICON[it.status as keyof typeof STATUS_ICON] : <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-gray-500" />}
                            <span>
                              {it.item}
                              {it.timestamp && (
                                <span className="ml-2 font-mono text-xs text-muted-foreground">at {it.timestamp}</span>
                              )}
                            </span>
                          </li>
                        ),
                      )}
                    </ul>
                  </div>

                  {published && (rec?.analysis?.unplanned ?? []).length > 0 && (
                    <div>
                      <p className="mb-1 font-semibold">Also discussed</p>
                      <ul className="list-disc space-y-1 pl-5">
                        {(rec?.analysis?.unplanned ?? []).map((u, i) => (
                          <li key={i}>
                            {u.topic}
                            {u.timestamp && <span className="ml-2 font-mono text-xs text-muted-foreground">at {u.timestamp}</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {files.length > 0 && (
                    <div>
                      <p className="mb-1 font-semibold">Files</p>
                      <ul className="space-y-1.5">
                        {files.map((f) => {
                          const Icon = f.file_url ? FileText : LinkIcon;
                          return (
                            <li key={f.id}>
                              <a
                                href={f.file_url || f.link_url || "#"}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-2 hover:underline"
                              >
                                <Icon className="h-4 w-4 text-brand-gold" />
                                {f.name}
                              </a>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                </div>
              </details>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
