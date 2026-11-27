"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

import { createSession, updateSession } from "@/lib/curriculum/actions";
import { unwrap } from "@/lib/curriculum/result";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

export interface EditableSession {
  id: string;
  session_number: number | null;
  session_date: string | null;
  topic: string;
  planned_content: string | null;
}

/** Add a class session to the outline, or edit an existing one. */
export function SessionForm({
  courseId,
  session,
  nextNumber,
}: {
  courseId: string;
  session?: EditableSession;
  nextNumber?: number;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const editing = !!session;

  return (
    <form
      ref={formRef}
      action={(fd) => {
        setMessage(null);
        fd.set("course_id", courseId);
        if (session) fd.set("session_id", session.id);
        startTransition(async () => {
          try {
            if (editing) {
              unwrap(await updateSession(fd));
              setMessage({ ok: true, text: "Session saved." });
            } else {
              unwrap(await createSession(fd));
              formRef.current?.reset();
              setMessage({ ok: true, text: "Session added to the curriculum." });
            }
            router.refresh();
          } catch (e) {
            setMessage({ ok: false, text: e instanceof Error ? e.message : "Couldn't save" });
          }
        });
      }}
      className="grid gap-4"
    >
      <div className="grid gap-4 sm:grid-cols-[110px_180px_1fr]">
        <div className="space-y-2">
          <Label htmlFor={`sn-${session?.id ?? "new"}`}>Session #</Label>
          <Input
            id={`sn-${session?.id ?? "new"}`}
            name="session_number"
            type="number"
            min={1}
            defaultValue={session?.session_number ?? nextNumber ?? ""}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={`sd-${session?.id ?? "new"}`}>Date</Label>
          <Input
            id={`sd-${session?.id ?? "new"}`}
            name="session_date"
            type="date"
            defaultValue={session?.session_date ?? ""}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={`st-${session?.id ?? "new"}`}>Topic</Label>
          <Input
            id={`st-${session?.id ?? "new"}`}
            name="topic"
            required
            maxLength={300}
            defaultValue={session?.topic ?? ""}
            placeholder="e.g. Surah An-Nisa, verses 1–10"
          />
        </div>
      </div>
      <div className="space-y-2">
        <Label htmlFor={`sp-${session?.id ?? "new"}`}>Content to be covered (one item per line)</Label>
        <Textarea
          id={`sp-${session?.id ?? "new"}`}
          name="planned_content"
          rows={editing ? 6 : 4}
          defaultValue={session?.planned_content ?? ""}
          placeholder={"Context of revelation\nRights of orphans (4:2)\nInheritance principles (4:7)"}
        />
      </div>
      {message && (
        <Alert variant={message.ok ? "success" : "destructive"}>
          <AlertDescription>{message.text}</AlertDescription>
        </Alert>
      )}
      <div>
        <Button type="submit" disabled={isPending}>
          {isPending ? "Saving…" : editing ? "Save session" : "Add session"}
        </Button>
      </div>
    </form>
  );
}
