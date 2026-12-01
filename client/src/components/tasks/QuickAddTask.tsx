// "I want to…" — the quick add on the one Tasks screen (owner, 2026-12-01:
// one version of Tasks; this box came over from the dashboard's old Tasks
// popup). Enter files a one-time task; a date in the words ("renew passport
// before December") becomes its due date (shared/quick-add). The owner is the
// profile the person is working in, as in the New Task form. A save that
// fails puts what was typed back in the box (I21): nothing typed is lost.

import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ListTodo } from "lucide-react";
import type { Profile, Task } from "@shared/schema";
import { parseQuickTaskText } from "@shared/quick-add";
import { getUserToday } from "@shared/timezone";
import { apiRequest, BROWSER_TIMEZONE } from "@/lib/queryClient";
import { invalidateDomain } from "@/lib/cache-bus";
import { formatApiError } from "@/lib/formatError";
import { useActiveCreateProfileId } from "@/hooks/useProfileScope";
import { useToast } from "@/hooks/use-toast";

export function QuickAddTask() {
  const { toast } = useToast();
  const [text, setText] = useState("");
  const { data: profiles = [] } = useQuery<Profile[]>({
    queryKey: ["/api/profiles"],
    queryFn: () => apiRequest("GET", "/api/profiles").then(r => r.json()),
  });
  const ownerId = useActiveCreateProfileId(profiles);

  const add = useMutation<Task, Error, string>({
    mutationFn: async (typed) => {
      const parsed = parseQuickTaskText(typed, getUserToday(BROWSER_TIMEZONE));
      const res = await apiRequest("POST", "/api/tasks", {
        title: parsed.title,
        status: "todo",
        priority: "medium",
        ...(parsed.dueDate ? { dueDate: parsed.dueDate } : {}),
        ...(ownerId ? { linkedProfiles: [ownerId] } : {}),
      });
      return res.json();
    },
    onSuccess: (task) => {
      invalidateDomain("tasks");
      toast({ title: `"${task?.title ?? "Task"}" added` });
    },
    onError: (err, typed) => {
      setText((now) => (now.trim() ? now : typed));
      toast({ title: "Couldn't add the task", description: `${formatApiError(err)} — what you typed is back in the box.`, variant: "destructive" });
    },
  });

  const submit = () => {
    const typed = text.trim();
    if (!typed || add.isPending) return;
    setText("");
    add.mutate(typed);
  };

  return (
    <div className="bubble flex items-center gap-2 px-3 py-2" style={{ borderRadius: "0.9rem" }} data-testid="tasks-quick-add">
      <ListTodo className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <input
        className="flex-1 min-w-0 text-sm bg-transparent focus:outline-none placeholder:text-muted-foreground/70"
        placeholder="I want to…"
        aria-label="Add a task"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } }}
        disabled={add.isPending}
        data-testid="input-quick-task"
      />
    </div>
  );
}
