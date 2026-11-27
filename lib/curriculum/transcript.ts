/**
 * Transcript parsing — shared by the browser (to shrink uploads) and the
 * server. Accepts Zoom's WebVTT export (.vtt), SubRip (.srt) or plain text,
 * and returns compact lines of the form
 *
 *   [00:12:34] Speaker Name: what was said …
 *
 * Consecutive cues from the same speaker are merged so a 3-hour class stays
 * small enough to send in one request and to analyse in one model call.
 */

export interface ParsedTranscript {
  text: string;
  durationSeconds: number | null;
  lineCount: number;
}

const TIME_RE =
  /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/;

function toSeconds(h: string | undefined, m: string, s: string) {
  return Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s);
}

export function formatTimestamp(totalSeconds: number) {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = Math.floor(totalSeconds % 60);
  return [h, m, s].map((n) => String(n).padStart(2, "0")).join(":");
}

/** Parse a timestamp like "01:02:03" or "02:03" into seconds (null if invalid). */
export function parseTimestamp(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const parts = ts.trim().split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n)) || parts.length < 2 || parts.length > 3) return null;
  return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
}

export function parseTranscript(raw: string): ParsedTranscript {
  const input = raw.replace(/\r\n?/g, "\n").replace(/^﻿/, "");
  const lines = input.split("\n");
  const looksTimed = lines.some((l) => TIME_RE.test(l.trim()));

  if (!looksTimed) {
    // Plain text (or text we already compacted): keep it, normalise whitespace,
    // and take the duration from the last "[hh:mm:ss]" marker if there is one.
    const text = lines.map((l) => l.trim()).filter(Boolean).join("\n");
    let durationSeconds: number | null = null;
    for (const m of text.matchAll(/^\[(\d{1,2}:\d{2}(?::\d{2})?)\]/gm)) {
      const secs = parseTimestamp(m[1]);
      if (secs !== null && (durationSeconds === null || secs > durationSeconds)) durationSeconds = secs;
    }
    return { text, durationSeconds, lineCount: text ? text.split("\n").length : 0 };
  }

  type Cue = { start: number; end: number; speaker: string | null; text: string };
  const cues: Cue[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].trim().match(TIME_RE);
    if (!m) continue;
    const start = toSeconds(m[1], m[2], m[3]);
    const end = toSeconds(m[5], m[6], m[7]);
    const body: string[] = [];
    for (i = i + 1; i < lines.length && lines[i].trim() !== ""; i++) {
      if (TIME_RE.test(lines[i].trim())) {
        i--;
        break;
      }
      body.push(lines[i].trim());
    }
    let text = body
      .join(" ")
      .replace(/<v\s+([^>]+)>/gi, "$1: ")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    let speaker: string | null = null;
    const sm = text.match(/^([^:]{1,60}):\s+(.*)$/);
    if (sm) {
      speaker = sm[1].trim();
      text = sm[2];
    }
    cues.push({ start, end, speaker, text });
  }

  // Merge consecutive cues by the same speaker (cap ~90s per merged line so
  // timestamps stay useful for jumping around the recording).
  const merged: Cue[] = [];
  for (const c of cues) {
    const last = merged[merged.length - 1];
    if (last && last.speaker === c.speaker && c.start - last.start < 90) {
      last.text += " " + c.text;
      last.end = c.end;
    } else {
      merged.push({ ...c });
    }
  }

  const out = merged.map(
    (c) => `[${formatTimestamp(c.start)}] ${c.speaker ? `${c.speaker}: ` : ""}${c.text}`,
  );
  const durationSeconds = cues.length ? Math.round(Math.max(...cues.map((c) => c.end))) : null;
  return { text: out.join("\n"), durationSeconds, lineCount: out.length };
}

/** Planned content is entered one item per line; strip bullets/numbering. */
export function plannedItems(plannedContent: string | null | undefined, topic: string): string[] {
  const items = (plannedContent ?? "")
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-*•–]|\d+[.)])\s*/, "").trim())
    .filter(Boolean);
  return items.length ? items : [topic];
}
