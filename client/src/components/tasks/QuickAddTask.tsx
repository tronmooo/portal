// "Add or find a task…" (owner's design, 2026-12-02; it was "I want to…") —
// the box on the one Tasks screen. What is typed FILTERS the board as you go
// (`onQueryChange`); Enter or the + files it as a task, and + on an empty box
// opens the full New Task form (`onNew`). The quick add (owner, 2026-12-01:
// one version of Tasks; this box came over from the dashboard's old Tasks
// popup). Enter files a one-time task; a date in the words ("renew passport
// before December") becomes its due date (shared/quick-add). The owner is the
// profile the person is working in, as in the New Task form. A save that
// fails puts what was typed back in the box (I21): nothing typed is lost.

import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import type { Profile, Task } from "@shared/schema";
import { parseQuickTaskText } from "@shared/quick-add";
import { getUserToday } from "@shared/timezone";
import { apiRequest, BROWSER_TIMEZONE } from "@/lib/queryClient";
import { invalidateDomain } from "@/lib/cache-bus";
import { formatApiError } from "@/lib/formatError";
import { useActiveCreateProfileId } from "@/hooks/useProfileScope";
import { useToast } from "@/hooks/use-toast";

export function QuickAddTask({ onQueryChange, onNew, onCreated }: {
  /** A task was added from the box: its id, so the board can show it. */
  onCreated?: (id: string) => void;
  /** The board's find: called with what is typed. */
  onQueryChange?: (text: string) => void;
  /** + on an empty box: the full New Task form. */
  onNew?: () => void;
} = {}) {
  const { toast } = useToast();
  const [text, setTextState] = useState("");
  const current = useRef("");
  const setText = (next: string | ((now: string) => string)) => {
    const v = typeof next === "function" ? next(current.current) : next;
    current.current = v;
    setTextState(v);
    onQueryChange?.(v);
  };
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
      if (task?.id) onCreated?.(String(task.id));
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
    <div className="bubble flex items-center gap-1 pl-1 pr-3" style={{ borderRadius: "1rem" }} data-testid="tasks-quick-add">
      <button
        type="button"
        onClick={() => (text.trim() ? submit() : onNew?.())}
        className="shrink-0 h-11 w-11 flex items-center justify-center text-foreground touch-manipulation"
        aria-label={text.trim() ? `Add "${text.trim()}" as a task` : "New task"}
        data-testid="button-new-task"
      >
        <Plus className="h-5 w-5" />
      </button>
      <input
        className="flex-1 min-w-0 py-3 text-base bg-transparent focus:outline-none placeholder:text-muted-foreground/80"
        placeholder="Add or find a task…"
        aria-label="Add or find a task"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } }}
        disabled={add.isPending}
        data-testid="input-quick-task"
      />
    </div>
  );
}
