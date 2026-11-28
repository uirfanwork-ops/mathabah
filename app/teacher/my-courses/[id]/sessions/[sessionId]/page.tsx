import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { FileText, Link as LinkIcon } from "lucide-react";

import { CoverageReview } from "@/components/curriculum/CoverageReview";
import { DeleteSessionButton } from "@/components/curriculum/DeleteSessionButton";
import { RecordingPanel } from "@/components/curriculum/RecordingPanel";
import { SessionForm } from "@/components/curriculum/SessionForm";
import { ResourceUploadForm } from "@/components/shared/ResourceUploadForm";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  formatSessionDate,
  sessionState,
  type RecordingRow,
  type StoredAnalysis,
} from "@/lib/curriculum/coverage";
import { plannedItems } from "@/lib/curriculum/transcript";
import { createClient } from "@/lib/supabase/server";
import { getTeacherIdentity } from "@/lib/teacher/identity";

export const metadata = { title: "Session" };
// Transcript analysis runs a long AI call from this page.
export const maxDuration = 300;

export default async function TeacherSessionPage({
  params,
}: {
  params: { id: string; sessionId: string };
}) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/auth/login");

  const { teacher, isAdmin } = await getTeacherIdentity(user.id);
  if (!teacher) redirect("/teacher");

  const { data: course } = await supabase
    .from("courses")
    .select("id, name, code, teacher_id")
    .eq("id", params.id)
    .single();
  if (!course || (!isAdmin && course.teacher_id !== teacher.id)) notFound();

  const [{ data: session }, { data: recording }, { data: transcript }, { data: files }, { data: outline }] =
    await Promise.all([
      supabase
        .from("course_sessions")
        .select("id, course_id, session_number, session_date, topic, planned_content")
        .eq("id", params.sessionId)
        .eq("course_id", course.id)
        .maybeSingle(),
      supabase
        .from("session_recordings")
        .select("status, analysis, summary, recording_url, error, analyzed_at, published_at")
        .eq("session_id", params.sessionId)
        .maybeSingle(),
      supabase
        .from("session_transcripts")
        .select("filename, duration_seconds, transcript_text")
        .eq("session_id", params.sessionId)
        .maybeSingle(),
      supabase
        .from("course_resources")
        .select("id, name, description, file_url, link_url")
        .eq("session_id", params.sessionId)
        .order("created_at"),
      supabase.from("course_sessions").select("id, session_number").eq("course_id", course.id),
    ]);
  if (!session) notFound();

  const rec = recording as
    | (RecordingRow & { error: string | null; summary: string | null; analyzed_at: string | null })
    | null;
  const state = sessionState(rec, !!transcript, session.session_date);
  const analysis = rec?.analysis as StoredAnalysis | null;
  const other =
    analysis?.best_match_session_number != null
      ? (outline ?? []).find((s) => s.session_number === analysis.best_match_session_number)
      : null;

  return (
    <div className="space-y-6">
      <Link
        href={`/teacher/my-courses/${course.id}`}
        className="text-sm text-muted-foreground hover:text-brand-goldlight"
      >
        ← {course.code ? `${course.code} — ` : ""}
        {course.name}
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
            Session {session.session_number ?? "—"} · {formatSessionDate(session.session_date)}
          </p>
          <h1 className="text-3xl font-semibold">{session.topic}</h1>
        </div>
        <Badge variant={state.variant}>{state.label}</Badge>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>1. Class recording &amp; transcript</CardTitle>
        </CardHeader>
        <CardContent>
          {rec?.status === "failed" && rec.error && (
            <p className="mb-4 rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800">{rec.error}</p>
          )}
          <RecordingPanel
            sessionId={session.id}
            recordingUrl={rec?.recording_url ?? null}
            status={rec?.status ?? null}
            transcriptInfo={
              transcript
                ? {
                    filename: transcript.filename,
                    minutes: transcript.duration_seconds ? Math.round(transcript.duration_seconds / 60) : null,
                  }
                : null
            }
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>2. What was covered</CardTitle>
        </CardHeader>
        <CardContent>
          {analysis && (rec?.status === "needs_review" || rec?.status === "published") ? (
            <CoverageReview
              key={rec?.analyzed_at ?? "a"}
              sessionId={session.id}
              analysis={analysis}
              summary={rec?.summary ?? analysis.summary ?? ""}
              published={rec?.status === "published"}
              otherSessionHref={other ? `/teacher/my-courses/${course.id}/sessions/${other.id}` : null}
            />
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Upload the class transcript above and the portal drafts this for you by comparing it with the
                plan. Or fill it in yourself: mark what was covered and write a short summary for students.
              </p>
              <CoverageReview
                key="manual"
                sessionId={session.id}
                analysis={{
                  items: plannedItems(session.planned_content, session.topic).map((item) => ({
                    item,
                    status: "not_covered" as const,
                    timestamp: null,
                    evidence: "",
                  })),
                }}
                summary={rec?.summary ?? ""}
                published={rec?.status === "published"}
                otherSessionHref={null}
              />
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Session plan</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <SessionForm courseId={course.id} session={session} />
          <DeleteSessionButton sessionId={session.id} courseId={course.id} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Files for this session ({(files ?? []).length})</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {(files ?? []).length > 0 && (
            <ul className="space-y-2">
              {(files ?? []).map((f) => {
                const Icon = f.file_url ? FileText : LinkIcon;
                return (
                  <li key={f.id}>
                    <a
                      href={f.file_url || f.link_url || "#"}
                      target="_blank"
                      rel="noreferrer"
                      className="flex items-start gap-2 rounded-md border p-3 hover:border-brand-gold"
                    >
                      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-brand-gold" />
                      <span>
                        <span className="font-medium">{f.name}</span>
                        {f.description && <span className="block text-xs text-muted-foreground">{f.description}</span>}
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
          <ResourceUploadForm
            courseId={course.id}
            mode="teacher"
            sessionId={session.id}
            heading="Add a file or link for this session"
          />
        </CardContent>
      </Card>

      {transcript && (
        <details className="rounded-lg border p-4">
          <summary className="cursor-pointer font-semibold">
            Transcript (teachers only){transcript.filename ? ` — ${transcript.filename}` : ""}
          </summary>
          <pre className="mt-4 max-h-[480px] overflow-auto whitespace-pre-wrap text-xs leading-relaxed">
            {transcript.transcript_text}
          </pre>
        </details>
      )}
    </div>
  );
}
