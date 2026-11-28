"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";

import { deleteSession } from "@/lib/curriculum/actions";
import { Button } from "@/components/ui/button";

export function DeleteSessionButton({ sessionId, courseId }: { sessionId: string; courseId: string }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="text-red-700"
      disabled={isPending}
      onClick={() => {
        if (!confirm("Delete this session? Its recording link, transcript and notes are removed too.")) return;
        startTransition(async () => {
          const fd = new FormData();
          fd.set("session_id", sessionId);
          const res = await deleteSession(fd);
          if (!res.ok) {
            alert(res.error);
            return;
          }
          router.push(`/teacher/my-courses/${courseId}`);
          router.refresh();
        });
      }}
    >
      {isPending ? "Deleting…" : "Delete session"}
    </Button>
  );
}
