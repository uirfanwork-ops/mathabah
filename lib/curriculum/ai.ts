import { generateObject } from "ai";
import { z } from "zod";

/**
 * AI helpers for the curriculum. Calls go through the Vercel AI Gateway
 * (`provider/model` strings). On Vercel the gateway authenticates with the
 * deployment's OIDC token automatically; locally set AI_GATEWAY_API_KEY.
 */
/**
 * Models tried in order. The first is the best quality; if the team's AI
 * Gateway plan doesn't allow it (e.g. free tier) we fall back to the next,
 * and remember the one that worked for the life of the server instance.
 * Override the whole list with CURRICULUM_AI_MODELS="a/b,c/d".
 */
const MODELS = (
  process.env.CURRICULUM_AI_MODELS ??
  process.env.CURRICULUM_AI_MODEL ??
  "anthropic/claude-sonnet-5.5,anthropic/claude-haiku-5.5,nvidia/nemotron-3.5-lightning-free"
)
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);
let preferred = 0;

/** Run `fn(model)` against each model until one succeeds. */
async function withModelFallback<T>(fn: (model: string) => Promise<T>): Promise<{ result: T; model: string }> {
  let lastError: unknown;
  for (let i = preferred; i < MODELS.length; i++) {
    try {
      const result = await fn(MODELS[i]);
      preferred = i;
      return { result, model: MODELS[i] };
    } catch (e) {
      lastError = e;
      console.warn(`[curriculum-ai] ${MODELS[i]} failed:`, e instanceof Error ? e.message.slice(0, 300) : e);
    }
  }
  throw lastError ?? new Error("No AI model available");
}

/** True when the failure is the Gateway plan/billing, not a transient error. */
export function isAiNotEnabled(e: unknown) {
  const msg = e instanceof Error ? `${e.name} ${e.message}` : String(e);
  return /free tier|RestrictedModels|credits|no_providers_available|AI_GATEWAY|OIDC|unauthori[sz]ed|401|403/i.test(msg);
}

// ── Coverage analysis ────────────────────────────────────────────────────────

export const coverageSchema = z.object({
  summary: z
    .string()
    .describe("3–6 sentence summary of what was taught, written for students who missed the class."),
  items: z
    .array(
      z.object({
        item: z.string().describe("The planned item, copied exactly as given."),
        status: z.enum(["covered", "partial", "not_covered"]),
        timestamp: z
          .string()
          .nullable()
          .describe("HH:MM:SS where it was discussed, taken from the transcript line markers; null if not covered."),
        evidence: z.string().describe("One short sentence on what was said about it (or why it is judged not covered)."),
      }),
    )
    .describe("One entry per planned item, in the same order."),
  unplanned: z
    .array(z.object({ topic: z.string(), timestamp: z.string().nullable() }))
    .describe("Substantial topics taught that are not in this session's plan (skip small talk, admin and Q&A logistics)."),
  best_match_session_number: z
    .number()
    .int()
    .nullable()
    .describe("If the class clearly matches a DIFFERENT session in the outline better than the target one, its session number; otherwise null."),
  match_confidence: z.enum(["high", "medium", "low"]),
  note: z
    .string()
    .nullable()
    .describe("Anything the teacher should know (e.g. transcript too short, behind schedule, carried over from last week). Null if nothing."),
});
export type CoverageAnalysis = z.infer<typeof coverageSchema>;

export interface OutlineSession {
  session_number: number | null;
  session_date: string | null;
  topic: string;
  items: string[];
}

export async function analyzeCoverage(input: {
  courseName: string;
  outline: OutlineSession[];
  target: OutlineSession;
  transcript: string;
}): Promise<CoverageAnalysis & { model: string }> {
  const outline = input.outline
    .map(
      (s) =>
        `Session ${s.session_number ?? "?"}${s.session_date ? ` (${s.session_date})` : ""}: ${s.topic}` +
        (s.items.length ? `\n${s.items.map((i) => `  - ${i}`).join("\n")}` : ""),
    )
    .join("\n");

  const { result: object, model } = await withModelFallback(async (m) => (await generateObject({
    model: m,
    schema: coverageSchema,
    maxOutputTokens: 8000,
    system:
      "You review class recordings for Mathabah Learning Centre, an Islamic studies academy. " +
      "Given the semester outline, the planned content for one session and the class transcript, " +
      "judge which planned items were actually taught. Be faithful to the transcript: mark an item " +
      "'covered' only if it was substantively taught, 'partial' if only touched on or started, and " +
      "'not_covered' otherwise. Quote timestamps only from the [HH:MM:SS] markers in the transcript. " +
      "Use respectful, accurate terminology for Islamic subjects and do not add religious rulings " +
      "or opinions that the teacher did not state. Transcripts are auto-generated and may mis-spell " +
      "Arabic terms; infer the intended term from context.",
    prompt:
      `Course: ${input.courseName}\n\n` +
      `SEMESTER OUTLINE\n${outline}\n\n` +
      `TARGET SESSION: Session ${input.target.session_number ?? "?"}` +
      `${input.target.session_date ? ` on ${input.target.session_date}` : ""} — ${input.target.topic}\n` +
      `Planned items (return exactly one entry per item, same order):\n` +
      input.target.items.map((i, n) => `${n + 1}. ${i}`).join("\n") +
      `\n\nTRANSCRIPT\n${input.transcript}`,
  })).object);
  return { ...object, model };
}

// ── Syllabus extraction ──────────────────────────────────────────────────────

export const syllabusSchema = z.object({
  sessions: z.array(
    z.object({
      session_number: z.number().int().nullable(),
      session_date: z
        .string()
        .nullable()
        .describe("YYYY-MM-DD only if the syllabus gives the date, or it can be computed exactly from the course start date and schedule; otherwise null."),
      topic: z.string(),
      planned_items: z.array(z.string()).describe("Content to be covered in that session, one short item each."),
    }),
  ),
  note: z.string().nullable().describe("Anything ambiguous the teacher should check, or null."),
});
export type SyllabusExtraction = z.infer<typeof syllabusSchema>;

export async function extractSyllabus(input: {
  courseName: string;
  startDate: string | null;
  schedule: string | null;
  /** Extracted text; when empty (scanned PDF) the file itself is sent. */
  text: string;
  pdf: Uint8Array;
}): Promise<SyllabusExtraction> {
  const { result: object } = await withModelFallback(async (m) => (await generateObject({
    model: m,
    schema: syllabusSchema,
    maxOutputTokens: 16000,
    system:
      "You turn course syllabi into a list of class sessions for an Islamic studies academy's portal. " +
      "Create one entry per class meeting (or per week if the syllabus is organised by week). " +
      "Keep the teacher's wording for topics; split planned content into short items. " +
      "Never invent dates: only fill session_date when the document states it, or it follows " +
      "unambiguously from the given start date and weekly schedule.",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text:
              `Course: ${input.courseName}\n` +
              `Course start date: ${input.startDate ?? "unknown"}\n` +
              `Schedule: ${input.schedule ?? "unknown"}\n\n` +
              "Extract the session-by-session outline from this syllabus." +
              (input.text.trim().length > 100 ? `\n\nSYLLABUS TEXT\n${input.text.slice(0, 200_000)}` : ""),
          },
          ...(input.text.trim().length > 100
            ? []
            : [{ type: "file" as const, data: input.pdf, mediaType: "application/pdf" }]),
        ],
      },
    ],
  })).object);
  return object;
}
