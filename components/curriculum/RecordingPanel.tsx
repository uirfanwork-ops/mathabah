"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Sparkles, UploadCloud } from "lucide-react";

import { analyzeSession, saveRecording } from "@/lib/curriculum/actions";
import { parseTranscript } from "@/lib/curriculum/transcript";
import { unwrap } from "@/lib/curriculum/result";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * Recording link + transcript upload. The transcript (Zoom .vtt, .srt or
 * .txt) is converted to compact timestamped text in the browser, saved, and
 * then compared with the session plan.
 */
export function RecordingPanel({
  sessionId,
  recordingUrl,
  transcriptInfo,
  status,
}: {
  sessionId: string;
  recordingUrl: string | null;
  transcriptInfo: { filename: string | null; minutes: number | null } | null;
  status: string | null;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [step, setStep] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function runAnalysis() {
    setStep("Comparing the class with your plan… (this can take a minute)");
    const res = await analyzeSession(sessionId);
    router.refresh();
    if (!res.ok) throw new Error(res.error);
    setMessage({ ok: true, text: "Analysis ready — review it below, then publish to students." });
  }

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setMessage(null);
    const fd = new FormData(e.currentTarget);
    const url = String(fd.get("recording_url") ?? "").trim();
    const file = fd.get("transcript") as File | null;

    startTransition(async () => {
      try {
        let transcript: { filename: string; text: string; durationSeconds: number | null } | null = null;
        if (file && file.size > 0) {
          if (file.size > 15 * 1024 * 1024) throw new Error("Transcript file is too large (max 15 MB).");
          setStep("Reading transcript…");
          const parsed = parseTranscript(await file.text());
          if (parsed.text.length < 200) throw new Error("That file doesn't look like a class transcript.");
          transcript = { filename: file.name, text: parsed.text, durationSeconds: parsed.durationSeconds };
        }
        setStep("Saving…");
        const { transcriptSaved } = unwrap(await saveRecording({ sessionId, recordingUrl: url || null, transcript }));
        (e.target as HTMLFormElement).reset();
        if (transcriptSaved) await runAnalysis();
        else setMessage({ ok: true, text: "Recording link saved." });
        router.refresh();
      } catch (err) {
        setMessage({ ok: false, text: err instanceof Error ? err.message : "Something went wrong" });
        router.refresh();
      } finally {
        setStep(null);
      }
    });
  }

  return (
    <div className="space-y-4">
      <form onSubmit={onSubmit} className="grid gap-4">
        <div className="space-y-2">
          <Label htmlFor={`rec-url-${sessionId}`}>Recording link (Zoom share link, YouTube, Drive…)</Label>
          <Input
            id={`rec-url-${sessionId}`}
            name="recording_url"
            type="url"
            placeholder="https://zoom.us/rec/share/…"
            defaultValue={recordingUrl ?? ""}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={`rec-tr-${sessionId}`}>Transcript file</Label>
          <Input
            id={`rec-tr-${sessionId}`}
            name="transcript"
            type="file"
            accept=".vtt,.srt,.txt,text/vtt,text/plain"
            className="cursor-pointer file:mr-3 file:rounded-md file:border-0 file:bg-brand-crimson file:px-3 file:py-1.5 file:text-sm file:font-semibold file:text-brand-parchment"
          />
          <p className="text-xs text-muted-foreground">
            In Zoom: Recordings → this class → download the <strong>Audio transcript</strong> (.vtt).
            {transcriptInfo &&
              ` Current transcript: ${transcriptInfo.filename ?? "uploaded"}${
                transcriptInfo.minutes ? ` (${transcriptInfo.minutes} min)` : ""
              } — uploading a new one replaces it.`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={isPending}>
            <UploadCloud className="mr-2 h-4 w-4" />
            {isPending ? "Working…" : "Save"}
          </Button>
          {transcriptInfo && (
            <Button
              type="button"
              variant="outline"
              disabled={isPending || status === "processing"}
              onClick={() =>
                startTransition(async () => {
                  setMessage(null);
                  try {
                    await runAnalysis();
                  } catch (err) {
                    setMessage({ ok: false, text: err instanceof Error ? err.message : "Analysis failed" });
                  } finally {
                    setStep(null);
                  }
                })
              }
            >
              <Sparkles className="mr-2 h-4 w-4" />
              {status === "needs_review" || status === "published" ? "Re-run analysis" : "Analyse transcript"}
            </Button>
          )}
          {step && <span className="text-sm text-muted-foreground">{step}</span>}
        </div>
      </form>
      {message && (
        <Alert variant={message.ok ? "success" : "destructive"}>
          <AlertDescription>{message.text}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
