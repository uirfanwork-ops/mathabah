"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle } from "lucide-react";

import { saveReview, setPublished } from "@/lib/curriculum/actions";
import { unwrap } from "@/lib/curriculum/result";
import {
  ITEM_LABEL,
  coverageStats,
  type CoverageItem,
  type ItemStatus,
  type StoredAnalysis,
} from "@/lib/curriculum/coverage";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

/**
 * The teacher's review of the AI analysis: planned items with coverage,
 * unplanned topics, mismatch warning and the student-facing summary. Nothing
 * reaches students until "Publish to students".
 */
export function CoverageReview({
  sessionId,
  analysis,
  summary,
  published,
  otherSessionHref,
}: {
  sessionId: string;
  analysis: StoredAnalysis;
  summary: string;
  published: boolean;
  otherSessionHref: string | null;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [items, setItems] = useState<CoverageItem[]>(analysis.items ?? []);
  const [text, setText] = useState(summary);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const stats = coverageStats({ items });

  const edit = (i: number, patch: Partial<CoverageItem>) =>
    setItems((list) => list.map((it, n) => (n === i ? { ...it, ...patch } : it)));

  function run(fn: () => Promise<void>, ok: string) {
    setMessage(null);
    startTransition(async () => {
      try {
        await fn();
        setMessage({ ok: true, text: ok });
        router.refresh();
      } catch (e) {
        setMessage({ ok: false, text: e instanceof Error ? e.message : "Something went wrong" });
      }
    });
  }

  const save = async () => {
    unwrap(await saveReview({ sessionId, summary: text, items }));
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-2xl font-semibold">
          {stats.covered}/{stats.total} covered
        </span>
        {stats.partial > 0 && <Badge variant="warning">{stats.partial} partly</Badge>}
        {stats.pct !== null && (
          <div className="h-2 w-48 overflow-hidden rounded-full bg-gray-200" aria-label={`${stats.pct}% coverage`}>
            <div className="h-full bg-emerald-600" style={{ width: `${stats.pct}%` }} />
          </div>
        )}
        <Badge variant={published ? "success" : "warning"}>{published ? "Published" : "Not published yet"}</Badge>
        {analysis.model && (
          <span className="text-xs text-muted-foreground">Analysed by {analysis.model.split("/").pop()}</span>
        )}
      </div>

      {analysis.best_match_session_number != null && (
        <Alert variant="destructive">
          <AlertDescription>
            <span className="inline-flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                This class looks more like{" "}
                {otherSessionHref ? (
                  <Link href={otherSessionHref} className="font-semibold underline">
                    Session {analysis.best_match_session_number}
                  </Link>
                ) : (
                  <strong>Session {analysis.best_match_session_number}</strong>
                )}{" "}
                in your outline. Check you uploaded the transcript to the right session.
              </span>
            </span>
          </AlertDescription>
        </Alert>
      )}
      {analysis.note && (
        <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">{analysis.note}</p>
      )}

      <div className="space-y-3">
        <h3 className="text-lg font-semibold">Planned content</h3>
        {items.map((it, i) => (
          <div key={i} className="grid gap-2 rounded-md border p-3 sm:grid-cols-[1fr_170px_110px]">
            <div>
              <p className="font-medium">{it.item}</p>
              <p className="text-sm text-muted-foreground">{it.evidence}</p>
            </div>
            <Select
              aria-label={`Coverage of ${it.item}`}
              value={it.status}
              onChange={(e) => edit(i, { status: e.target.value as ItemStatus })}
            >
              {(Object.keys(ITEM_LABEL) as ItemStatus[]).map((s) => (
                <option key={s} value={s}>
                  {ITEM_LABEL[s]}
                </option>
              ))}
            </Select>
            <Input
              aria-label={`Timestamp for ${it.item}`}
              placeholder="hh:mm:ss"
              value={it.timestamp ?? ""}
              onChange={(e) => edit(i, { timestamp: e.target.value || null })}
            />
          </div>
        ))}
      </div>

      {(analysis.unplanned ?? []).length > 0 && (
        <div className="space-y-2">
          <h3 className="text-lg font-semibold">Also taught (not in the plan)</h3>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {(analysis.unplanned ?? []).map((u, i) => (
              <li key={i}>
                {u.topic}
                {u.timestamp && <span className="ml-2 font-mono text-xs text-muted-foreground">{u.timestamp}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor={`summary-${sessionId}`}>Class summary for students</Label>
        <Textarea
          id={`summary-${sessionId}`}
          rows={6}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </div>

      {message && (
        <Alert variant={message.ok ? "success" : "destructive"}>
          <AlertDescription>{message.text}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={isPending} onClick={() => run(save, "Review saved.")}>
          Save review
        </Button>
        {published ? (
          <Button
            type="button"
            variant="ghost"
            disabled={isPending}
            onClick={() => run(async () => { unwrap(await setPublished(sessionId, false)); }, "Hidden from students.")}
          >
            Unpublish
          </Button>
        ) : (
          <Button
            type="button"
            disabled={isPending}
            onClick={() =>
              run(async () => {
                await save();
                unwrap(await setPublished(sessionId, true));
              }, "Published — enrolled students have been notified.")
            }
          >
            {isPending ? "Publishing…" : "Publish to students"}
          </Button>
        )}
      </div>
    </div>
  );
}
