"use server";

import { revalidatePath } from "next/cache";

import { auditLog, notifyProfile } from "@/lib/notify";
import {
  RESOURCE_BUCKET,
  FILE_ROUTE_PREFIX,
  canManageCourse,
  getCourseManager,
} from "@/lib/resources/access";
import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  analyzeCoverage,
  extractSyllabus,
  isAiNotEnabled,
  type SyllabusExtraction,
} from "@/lib/curriculum/ai";

const AI_OFF_MESSAGE =
  "Automatic analysis isn't switched on for this portal yet (the AI service needs credits). " +
  "You can still write the class notes yourself below.";
import { parseTranscript, plannedItems } from "@/lib/curriculum/transcript";

/**
 * Server actions return errors as data: Next.js replaces the message of a
 * thrown error with a generic one in production, so teachers would never see
 * why something failed.
 */
export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string };
async function act<T>(fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    console.error("[curriculum action]", e);
    return { ok: false, error: e instanceof Error ? e.message : "Something went wrong" };
  }
}

// Transcripts beyond this are truncated (≈ 6+ hours of speech).
const MAX_TRANSCRIPT_CHARS = 600_000;

// ─────────────────────────────────────────────────────────────────────────────
// helpers
// ─────────────────────────────────────────────────────────────────────────────
async function requireCourseManager(courseId: string) {
  const mgr = await getCourseManager();
  if (!mgr) throw new Error("Not authorized");
  if (!(await canManageCourse(mgr, courseId))) {
    throw new Error("Course not assigned to you");
  }
  return mgr;
}

/** Load a session and check the caller may manage its course. */
async function requireSession(sessionId: string) {
  const svc = createServiceRoleClient();
  const { data: session } = await svc
    .from("course_sessions")
    .select("id, course_id, session_number, session_date, topic, planned_content")
    .eq("id", sessionId)
    .maybeSingle();
  if (!session) throw new Error("Session not found");
  const mgr = await requireCourseManager(session.course_id);
  return { svc, mgr, session };
}

function revalidateCourse(courseId: string, sessionId?: string) {
  revalidatePath(`/teacher/my-courses/${courseId}`);
  revalidatePath(`/student/my-courses/${courseId}`);
  if (sessionId) revalidatePath(`/teacher/my-courses/${courseId}/sessions/${sessionId}`);
}

function cleanSessionInput(formData: FormData) {
  const topic = String(formData.get("topic") ?? "").trim();
  if (!topic) throw new Error("Topic is required");
  if (topic.length > 300) throw new Error("Topic is too long");
  const num = String(formData.get("session_number") ?? "").trim();
  const date = String(formData.get("session_date") ?? "").trim();
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Date must be YYYY-MM-DD");
  const planned = String(formData.get("planned_content") ?? "").trim();
  if (planned.length > 10_000) throw new Error("Planned content is too long");
  return {
    topic,
    session_number: num ? Math.max(1, Math.min(999, Math.round(Number(num)) || 1)) : null,
    session_date: date || null,
    planned_content: planned || null,
  };
}

async function nextSessionNumber(svc: ReturnType<typeof createServiceRoleClient>, courseId: string) {
  const { data } = await svc
    .from("course_sessions")
    .select("session_number")
    .eq("course_id", courseId)
    .order("session_number", { ascending: false, nullsFirst: false })
    .limit(1);
  return ((data?.[0]?.session_number as number | null) ?? 0) + 1;
}

// ─────────────────────────────────────────────────────────────────────────────
// Sessions (the curriculum outline)
// ─────────────────────────────────────────────────────────────────────────────
async function _createSession(formData: FormData) {
  const courseId = String(formData.get("course_id") ?? "");
  const mgr = await requireCourseManager(courseId);
  const input = cleanSessionInput(formData);
  const svc = createServiceRoleClient();
  if (input.session_number === null) input.session_number = await nextSessionNumber(svc, courseId);

  const { data, error } = await svc
    .from("course_sessions")
    .insert({ ...input, course_id: courseId, created_by: mgr.userId })
    .select("id")
    .single();
  if (error) throw new Error(error.message);

  await auditLog(mgr.userId, "create_session", "course_session", data.id, { course_id: courseId });
  revalidateCourse(courseId);
  return { id: data.id as string };
}

async function _updateSession(formData: FormData) {
  const sessionId = String(formData.get("session_id") ?? "");
  const { svc, mgr, session } = await requireSession(sessionId);
  const input = cleanSessionInput(formData);
  const { error } = await svc
    .from("course_sessions")
    .update({ ...input, updated_at: new Date().toISOString() })
    .eq("id", sessionId);
  if (error) throw new Error(error.message);
  await auditLog(mgr.userId, "update_session", "course_session", sessionId);
  revalidateCourse(session.course_id, sessionId);
}

async function _deleteSession(formData: FormData) {
  const sessionId = String(formData.get("session_id") ?? "");
  const { svc, mgr, session } = await requireSession(sessionId);
  const { error } = await svc.from("course_sessions").delete().eq("id", sessionId);
  if (error) throw new Error(error.message);
  await auditLog(mgr.userId, "delete_session", "course_session", sessionId, {
    course_id: session.course_id,
    topic: session.topic,
  });
  revalidateCourse(session.course_id);
}

export interface SessionDraft {
  session_number: number | null;
  session_date: string | null;
  topic: string;
  planned_items: string[];
}

/** Add several sessions at once (from the syllabus import preview). */
async function _bulkCreateSessions(courseId: string, drafts: SessionDraft[]) {
  const mgr = await requireCourseManager(courseId);
  const svc = createServiceRoleClient();
  let next = await nextSessionNumber(svc, courseId);
  const rows = drafts
    .filter((d) => d.topic?.trim())
    .slice(0, 200)
    .map((d) => {
      const date = d.session_date && /^\d{4}-\d{2}-\d{2}$/.test(d.session_date) ? d.session_date : null;
      const items = (d.planned_items ?? []).map((i) => i.trim()).filter(Boolean);
      return {
        course_id: courseId,
        session_number: d.session_number ?? next++,
        session_date: date,
        topic: d.topic.trim().slice(0, 300),
        planned_content: items.length ? items.join("\n").slice(0, 10_000) : null,
        created_by: mgr.userId,
      };
    });
  if (rows.length === 0) throw new Error("Nothing to add");
  const { error } = await svc.from("course_sessions").insert(rows);
  if (error) throw new Error(error.message);
  await auditLog(mgr.userId, "import_sessions", "course", courseId, { count: rows.length });
  revalidateCourse(courseId);
  return { added: rows.length };
}

/** Read a syllabus PDF and propose sessions (nothing is saved yet). */
async function _extractSessionsFromSyllabus(
  resourceId: string,
): Promise<SyllabusExtraction> {
  const svc = createServiceRoleClient();
  const { data: resource } = await svc
    .from("course_resources")
    .select("id, course_id, file_url, name")
    .eq("id", resourceId)
    .maybeSingle();
  if (!resource?.file_url?.startsWith(FILE_ROUTE_PREFIX)) {
    throw new Error("That syllabus is not an uploaded PDF");
  }
  await requireCourseManager(resource.course_id);

  const path = resource.file_url.slice(FILE_ROUTE_PREFIX.length);
  if (!/\.pdf$/i.test(path)) throw new Error("Syllabus import works with PDF files");
  const { data: blob, error } = await svc.storage.from(RESOURCE_BUCKET).download(path);
  if (error || !blob) throw new Error("Could not read the syllabus file");
  if (blob.size > 25 * 1024 * 1024) throw new Error("Syllabus PDF is too large to read (max 25 MB)");

  const { data: course } = await svc
    .from("courses")
    .select("name, start_date, schedule")
    .eq("id", resource.course_id)
    .single();

  const pdf = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  try {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const doc = await getDocumentProxy(new Uint8Array(pdf));
    text = (await extractText(doc, { mergePages: true })).text as string;
  } catch (e) {
    console.warn("[extractSessionsFromSyllabus] text extraction failed; sending the file", e);
  }

  try {
    return await extractSyllabus({
      courseName: course?.name ?? "Course",
      startDate: course?.start_date ?? null,
      schedule: course?.schedule ?? null,
      text,
      pdf,
    });
  } catch (e) {
    console.error("[extractSessionsFromSyllabus] AI call failed", e);
    throw new Error(
      isAiNotEnabled(e)
        ? "Reading syllabi automatically isn't switched on for this portal yet (the AI service needs credits). Add the sessions by hand below."
        : "Couldn't read the syllabus automatically. You can still add sessions by hand.",
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Recording + transcript + coverage analysis
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Save the recording link and (optionally) a transcript. The browser already
 * converted the transcript file to compact text; we re-normalise it here so a
 * raw upload is also accepted.
 */
async function _saveRecording(input: {
  sessionId: string;
  recordingUrl: string | null;
  transcript?: { filename: string; text: string; durationSeconds?: number | null } | null;
}) {
  const { svc, mgr, session } = await requireSession(input.sessionId);

  const url = (input.recordingUrl ?? "").trim() || null;
  if (url && !/^https:\/\//i.test(url)) throw new Error("Recording link must start with https://");

  const { data: existing } = await svc
    .from("session_recordings")
    .select("id, status")
    .eq("session_id", session.id)
    .maybeSingle();

  let transcriptSaved = false;
  if (input.transcript?.text?.trim()) {
    const parsed = parseTranscript(input.transcript.text);
    if (parsed.text.length < 200) throw new Error("That transcript is too short to analyse");
    const text = parsed.text.slice(0, MAX_TRANSCRIPT_CHARS);
    const { error } = await svc.from("session_transcripts").upsert(
      {
        session_id: session.id,
        filename: input.transcript.filename?.slice(0, 200) ?? null,
        transcript_text: text,
        duration_seconds:
          typeof input.transcript.durationSeconds === "number" &&
          input.transcript.durationSeconds > 0 &&
          input.transcript.durationSeconds < 86_400
            ? Math.round(input.transcript.durationSeconds)
            : parsed.durationSeconds,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "session_id" },
    );
    if (error) throw new Error(error.message);
    transcriptSaved = true;
  }

  const row: Record<string, unknown> = {
    session_id: session.id,
    recording_url: url,
    updated_at: new Date().toISOString(),
  };
  // A new transcript invalidates any earlier analysis.
  if (transcriptSaved) Object.assign(row, { status: "pending", analysis: null, error: null });
  else if (!existing) row.status = "pending";

  const { error } = await svc.from("session_recordings").upsert(row, { onConflict: "session_id" });
  if (error) throw new Error(error.message);

  await auditLog(mgr.userId, transcriptSaved ? "upload_transcript" : "save_recording_link", "course_session", session.id);
  revalidateCourse(session.course_id, session.id);
  return { transcriptSaved };
}

/** Compare the transcript with the session plan (and the whole outline). */
async function _analyzeSession(sessionId: string) {
  const { svc, mgr, session } = await requireSession(sessionId);

  const [{ data: transcript }, { data: course }, { data: outlineRows }] = await Promise.all([
    svc.from("session_transcripts").select("transcript_text").eq("session_id", sessionId).maybeSingle(),
    svc.from("courses").select("name").eq("id", session.course_id).single(),
    svc
      .from("course_sessions")
      .select("id, session_number, session_date, topic, planned_content")
      .eq("course_id", session.course_id)
      .order("session_date", { ascending: true, nullsFirst: false })
      .order("session_number", { ascending: true }),
  ]);
  if (!transcript?.transcript_text) throw new Error("Upload a transcript first");

  await svc
    .from("session_recordings")
    .upsert({ session_id: sessionId, status: "processing", error: null, updated_at: new Date().toISOString() }, { onConflict: "session_id" });

  const toOutline = (s: {
    session_number: number | null;
    session_date: string | null;
    topic: string;
    planned_content: string | null;
  }) => ({
    session_number: s.session_number,
    session_date: s.session_date,
    topic: s.topic,
    items: plannedItems(s.planned_content, s.topic),
  });
  const target = toOutline(session);

  try {
    const analysis = await analyzeCoverage({
      courseName: course?.name ?? "Course",
      outline: (outlineRows ?? []).map(toOutline),
      target,
      transcript: transcript.transcript_text,
    });

    // Keep the planned item text authoritative (the model echoes it back).
    analysis.items = analysis.items.map((it, i) => ({ ...it, item: target.items[i] ?? it.item }));
    if (analysis.best_match_session_number === session.session_number) {
      analysis.best_match_session_number = null;
    }

    const { error } = await svc
      .from("session_recordings")
      .update({
        status: "needs_review",
        analysis,
        summary: analysis.summary,
        analyzed_at: new Date().toISOString(),
        published_at: null,
        published_by: null,
        updated_at: new Date().toISOString(),
      })
      .eq("session_id", sessionId);
    if (error) throw new Error(error.message);
    await auditLog(mgr.userId, "analyze_session", "course_session", sessionId);
    revalidateCourse(session.course_id, sessionId);
    return null;
  } catch (e) {
    console.error("[analyzeSession] failed", e);
    const message = isAiNotEnabled(e)
      ? AI_OFF_MESSAGE
      : "The automatic analysis didn't finish. Try again in a minute, or write the notes yourself below.";
    await svc
      .from("session_recordings")
      .update({ status: "failed", error: message, updated_at: new Date().toISOString() })
      .eq("session_id", sessionId);
    revalidateCourse(session.course_id, sessionId);
    throw new Error(message);
  }
}

/** Teacher edits: the student-facing summary and per-item coverage. */
async function _saveReview(input: {
  sessionId: string;
  summary: string;
  items: { item: string; status: "covered" | "partial" | "not_covered"; timestamp: string | null; evidence: string }[];
}) {
  const { svc, mgr, session } = await requireSession(input.sessionId);
  const summary = input.summary.trim().slice(0, 8000);
  if (!summary) throw new Error("Summary can't be empty");

  const { data: rec } = await svc
    .from("session_recordings")
    .select("analysis, status")
    .eq("session_id", session.id)
    .maybeSingle();
  const analysis = { ...((rec?.analysis as object) ?? {}), items: input.items.slice(0, 100) };
  const status = rec?.status === "published" ? "published" : "needs_review";

  // Upsert so a teacher can write notes by hand without any transcript/AI.
  const { error } = await svc
    .from("session_recordings")
    .upsert(
      { session_id: session.id, summary, analysis, status, error: null, updated_at: new Date().toISOString() },
      { onConflict: "session_id" },
    );
  if (error) throw new Error(error.message);
  await auditLog(mgr.userId, "review_session", "course_session", session.id);
  revalidateCourse(session.course_id, session.id);
}

/** Make the reviewed notes visible to students (and notify them). */
async function _setPublished(sessionId: string, publish: boolean) {
  const { svc, mgr, session } = await requireSession(sessionId);
  const { data: rec } = await svc
    .from("session_recordings")
    .select("status, summary, recording_url")
    .eq("session_id", sessionId)
    .maybeSingle();
  if (!rec) throw new Error("Nothing to publish yet");
  if (publish && !rec.summary && !rec.recording_url) throw new Error("Add a recording link or class notes first");

  const { error } = await svc
    .from("session_recordings")
    .update(
      publish
        ? { status: "published", published_at: new Date().toISOString(), published_by: mgr.userId }
        : { status: rec.summary ? "needs_review" : "pending", published_at: null, published_by: null },
    )
    .eq("session_id", sessionId);
  if (error) throw new Error(error.message);

  await auditLog(mgr.userId, publish ? "publish_session" : "unpublish_session", "course_session", sessionId);

  if (publish && rec.status !== "published") {
    const { data: enrollments } = await svc
      .from("enrollments")
      .select("students(profile_id)")
      .eq("course_id", session.course_id)
      .eq("status", "active");
    const { data: course } = await svc.from("courses").select("name").eq("id", session.course_id).single();
    const ids: string[] = [];
    for (const e of (enrollments ?? []) as any[]) {
      const s = Array.isArray(e.students) ? e.students[0] : e.students;
      if (s?.profile_id) ids.push(s.profile_id);
    }
    await Promise.all(
      ids.map((pid) =>
        notifyProfile(pid, {
          type: "class_notes",
          title: `Class notes posted: ${session.topic}`,
          message: `The recording and summary for ${course?.name ?? "your course"} — Session ${session.session_number ?? ""} (${session.topic}) are now available.`,
          link: `/student/my-courses/${session.course_id}`,
        }),
      ),
    );
  }
  revalidateCourse(session.course_id, sessionId);
}

// ── Public actions (errors returned, not thrown) ──────────────────────────────
export async function createSession(formData: FormData) {
  return act(() => _createSession(formData));
}
export async function updateSession(formData: FormData) {
  return act(() => _updateSession(formData));
}
export async function deleteSession(formData: FormData) {
  return act(() => _deleteSession(formData));
}
export async function bulkCreateSessions(courseId: string, drafts: SessionDraft[]) {
  return act(() => _bulkCreateSessions(courseId, drafts));
}
export async function extractSessionsFromSyllabus(resourceId: string) {
  return act(() => _extractSessionsFromSyllabus(resourceId));
}
export async function saveRecording(input: Parameters<typeof _saveRecording>[0]) {
  return act(() => _saveRecording(input));
}
export async function analyzeSession(sessionId: string) {
  return act(() => _analyzeSession(sessionId));
}
export async function saveReview(input: Parameters<typeof _saveReview>[0]) {
  return act(() => _saveReview(input));
}
export async function setPublished(sessionId: string, publish: boolean) {
  return act(() => _setPublished(sessionId, publish));
}
