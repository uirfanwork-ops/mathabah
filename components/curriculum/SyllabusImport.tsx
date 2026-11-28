"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { FileText, Sparkles } from "lucide-react";

import {
  bulkCreateSessions,
  extractSessionsFromSyllabus,
  type SessionDraft,
} from "@/lib/curriculum/actions";
import { unwrap } from "@/lib/curriculum/result";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

interface Syllabus {
  id: string;
  name: string;
  file_url: string | null;
  link_url: string | null;
}

interface Row extends SessionDraft {
  keep: boolean;
}

/**
 * Lists the course's syllabus files and lets the teacher turn a PDF into a
 * draft session list, review/edit it, then add the sessions to the outline.
 */
export function SyllabusImport({ courseId, syllabi }: { courseId: string; syllabi: Syllabus[] }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  function read(id: string) {
    setMessage(null);
    setNote(null);
    setBusyId(id);
    startTransition(async () => {
      try {
        const res = unwrap(await extractSessionsFromSyllabus(id));
        if (!res.sessions.length) {
          setMessage({ ok: false, text: "No sessions could be found in that PDF." });
        } else {
          setRows(res.sessions.map((s) => ({ ...s, keep: true })));
          setNote(res.note);
        }
      } catch (e) {
        setMessage({ ok: false, text: e instanceof Error ? e.message : "Couldn't read the syllabus" });
      } finally {
        setBusyId(null);
      }
    });
  }

  function add() {
    if (!rows) return;
    const keep = rows.filter((r) => r.keep && r.topic.trim());
    startTransition(async () => {
      try {
        const { added } = unwrap(
          await bulkCreateSessions(
            courseId,
            keep.map(({ keep: _k, ...d }) => d),
          ),
        );
        setRows(null);
        setNote(null);
        setMessage({ ok: true, text: `Added ${added} session${added === 1 ? "" : "s"} to the curriculum.` });
        router.refresh();
      } catch (e) {
        setMessage({ ok: false, text: e instanceof Error ? e.message : "Couldn't add sessions" });
      }
    });
  }

  const update = (i: number, patch: Partial<Row>) =>
    setRows((r) => (r ? r.map((row, n) => (n === i ? { ...row, ...patch } : row)) : r));

  return (
    <div className="space-y-4">
      {syllabi.length === 0 ? (
        <p className="text-sm text-muted-foreground">No syllabus uploaded yet.</p>
      ) : (
        <ul className="space-y-2">
          {syllabi.map((s) => {
            const href = s.file_url || s.link_url || "#";
            const isPdf = !!s.file_url && /\.pdf$/i.test(s.file_url);
            return (
              <li
                key={s.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3"
              >
                <a
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-2 font-medium text-brand-ink hover:underline"
                >
                  <FileText className="h-4 w-4 text-brand-gold" />
                  {s.name}
                </a>
                {isPdf && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isPending}
                    onClick={() => read(s.id)}
                  >
                    <Sparkles className="mr-2 h-4 w-4" />
                    {busyId === s.id ? "Reading syllabus… (about a minute)" : "Build sessions from this PDF"}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {message && (
        <Alert variant={message.ok ? "success" : "destructive"}>
          <AlertDescription>{message.text}</AlertDescription>
        </Alert>
      )}

      {rows && (
        <div className="space-y-3 rounded-lg border-2 border-brand-gold/40 p-4">
          <div>
            <p className="font-semibold">Review the sessions found in the syllabus</p>
            <p className="text-sm text-muted-foreground">
              Edit anything that&apos;s wrong and untick sessions you don&apos;t want. Nothing is saved
              until you click Add.
            </p>
            {note && <p className="mt-2 text-sm text-amber-800">Note: {note}</p>}
          </div>
          <div className="space-y-3">
            {rows.map((r, i) => (
              <div key={i} className="grid gap-2 rounded-md border p-3 sm:grid-cols-[auto_80px_160px_1fr]">
                <input
                  type="checkbox"
                  aria-label={`Keep session ${i + 1}`}
                  checked={r.keep}
                  onChange={(e) => update(i, { keep: e.target.checked })}
                  className="mt-3 h-4 w-4"
                />
                <Input
                  aria-label="Session number"
                  type="number"
                  value={r.session_number ?? ""}
                  onChange={(e) => update(i, { session_number: e.target.value ? Number(e.target.value) : null })}
                />
                <Input
                  aria-label="Date"
                  type="date"
                  value={r.session_date ?? ""}
                  onChange={(e) => update(i, { session_date: e.target.value || null })}
                />
                <Input
                  aria-label="Topic"
                  value={r.topic}
                  onChange={(e) => update(i, { topic: e.target.value })}
                />
                <Textarea
                  aria-label="Planned content"
                  className="sm:col-span-4"
                  rows={Math.min(5, Math.max(2, r.planned_items.length))}
                  value={r.planned_items.join("\n")}
                  onChange={(e) => update(i, { planned_items: e.target.value.split("\n") })}
                />
              </div>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={add} disabled={isPending}>
              {isPending ? "Adding…" : `Add ${rows.filter((r) => r.keep).length} sessions`}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setRows(null)} disabled={isPending}>
              Discard
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
