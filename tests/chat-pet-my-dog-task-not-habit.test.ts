// 2026-12-01 (owner, production screenshots): with an open weekly task
// "Pet my dog" and a 2×-daily habit "Walk the Dog", chat answered
//   'Checked in "Walk the Dog" — 1 of 2 today.'
// and after "No, it was a task":
//   'I don't see a task called "Pet my dog" in your data. Would you like me
//    to create that task?'
// Three defects, each pinned here:
//   1. the habit matcher let one shared word ("dog") stand for a habit;
//   2. a task named word for word lost to a habit named in part;
//   3. the context listed 15 open tasks, and a denial with no lookup run
//      reached the person unchallenged.
import { describe, it, expect, beforeEach } from "vitest";
import { matchHabitByName } from "@shared/habit-match";
import { taskNamedOverHabit } from "@shared/named-task-over-habit";
import { activeTasksContextLine } from "@shared/active-tasks-context";
import { deniesRecordExists, shouldRetryUnlookedDenial } from "@shared/unlooked-denial";
import { habitDayProgress } from "@shared/habit-progress";
import { getUserToday, DEFAULT_TIMEZONE } from "@shared/timezone";
import { MemStorage, requestStorageContext } from "../server/storage";
import { executeTool } from "../server/ai-engine";

const run = <T>(storage: MemStorage, fn: () => Promise<T>) => requestStorageContext.run(storage, fn);
let seq = 0;

describe("matchHabitByName — one shared word is not a habit", () => {
  const habits = [{ id: "walk", name: "Walk the Dog" }, { id: "poop", name: "POOP" }];
  it("'Pet my dog' does not resolve 'Walk the Dog'", () => {
    expect(matchHabitByName(habits, "Pet my dog")).toBeUndefined();
  });
  it("still resolves the habit when it is named", () => {
    expect(matchHabitByName(habits, "walk the dog")?.id).toBe("walk");
    expect(matchHabitByName(habits, "walked the dog")?.id).toBe("walk");
    expect(matchHabitByName(habits, "pooped")?.id).toBe("poop");
  });
});

describe("taskNamedOverHabit", () => {
  const tasks = [
    { id: "t1", title: "Pet my dog", status: "todo" },
    { id: "t2", title: "Put out the trash", status: "todo" },
    { id: "t3", title: "Eat", status: "todo" },
  ];
  it("a task named in full beats a habit named in part", () => {
    expect(taskNamedOverHabit({ habitName: "Walk the Dog", name: "Walk the Dog", message: "I pet my dog", tasks })?.id).toBe("t1");
    expect(taskNamedOverHabit({ habitName: "Walk the Dog", name: "Pet my dog", message: "pet my dog done", tasks })?.id).toBe("t1");
  });
  it("a habit named in full stays the habit", () => {
    expect(taskNamedOverHabit({ habitName: "Walk the Dog", name: "Walk the Dog", message: "I walked the dog and pet my dog", tasks })).toBeNull();
    expect(taskNamedOverHabit({ habitName: "Walk the Dog", name: "Walk the Dog", message: "walk the dog done", tasks })).toBeNull();
  });
  it("a done task, or a one-short-word title, is never picked", () => {
    expect(taskNamedOverHabit({ habitName: "Walk the Dog", name: "x", message: "I pet my dog", tasks: [{ ...tasks[0], status: "done" }] })).toBeNull();
    expect(taskNamedOverHabit({ habitName: "Drink Water", name: "x", message: "eat and drink", tasks })).toBeNull();
  });
});

describe("checkin_habit through the real tool", () => {
  let storage: MemStorage;
  let USER: string;
  let walkId: string;
  let taskId: string;

  beforeEach(async () => {
    storage = new MemStorage();
    USER = `user-pet-dog-${++seq}`;
    const walk = await run(storage, () => executeTool("create_habit", {
      name: "Walk the Dog", dailyTarget: 2,
      __userMessage: "create a habit to walk the dog twice a day",
    }, USER)) as any;
    walkId = walk.id;
    const task = await run(storage, () => storage.createTask({ title: "Pet my dog", status: "todo", priority: "medium" } as any));
    taskId = task.id;
  });

  for (const [msg, name] of [
    ["I pet my dog", "Pet my dog"],
    ["Pet my dog done", "Walk the Dog"],
    ["mark pet my dog done", "dog"],
  ] as const) {
    it(`"${msg}" (model passed "${name}") completes the task and leaves the habit alone`, async () => {
      const res = await run(storage, () => executeTool("checkin_habit", { name, __userMessage: msg }, USER)) as any;
      expect(res.error).toBeUndefined();
      expect(res.resolvedAs).toBe("task");
      const task = await run(storage, () => storage.getTask(taskId));
      expect(task?.status).toBe("done");
      const habit = await run(storage, () => storage.getHabit(walkId));
      expect(habitDayProgress(habit as any, getUserToday(DEFAULT_TIMEZONE)).completed).toBe(0);
    });
  }

  it("\"I walked the dog\" still checks in the habit", async () => {
    const res = await run(storage, () => executeTool("checkin_habit", { name: "Walk the Dog", __userMessage: "I walked the dog" }, USER)) as any;
    expect(res.error).toBeUndefined();
    expect(res.resolvedAs).toBeUndefined();
    const habit = await run(storage, () => storage.getHabit(walkId));
    expect(habitDayProgress(habit as any, getUserToday(DEFAULT_TIMEZONE)).completed).toBe(1);
    expect((await run(storage, () => storage.getTask(taskId)))?.status).not.toBe("done");
  });

  it("complete_task finds the task the context line would have cut", async () => {
    for (let i = 0; i < 30; i++) {
      await run(storage, () => storage.createTask({ title: `Filler task ${i}`, status: "todo", priority: "low" } as any));
    }
    const res = await run(storage, () => executeTool("complete_task", { title: "Pet my dog", __userMessage: "No, it was a task" }, USER)) as any;
    expect(res.error).toBeUndefined();
    expect((await run(storage, () => storage.getTask(taskId)))?.status).toBe("done");
  });
});

describe("activeTasksContextLine", () => {
  const many = [
    ...Array.from({ length: 30 }, (_, i) => ({ title: `Filler ${i}`, status: "todo" })),
    { title: "Pet my dog", status: "todo", dueDate: "2026-11-25" },
    { title: "Old thing", status: "done" },
  ];
  it("lists every open task, dated ones first, and none that are done", () => {
    const line = activeTasksContextLine(many, false);
    expect(line).toContain("Pet my dog (due: 2026-11-25)");
    expect(line.indexOf("Pet my dog")).toBeLessThan(line.indexOf("Filler 0"));
    expect(line).toContain("Filler 29");
    expect(line).not.toContain("Old thing");
    expect(line).toContain("Active Tasks (31; complete list");
  });
  it("a scoped list says it is not the account", () => {
    const line = activeTasksContextLine(many, true);
    expect(line).toContain("NOT the whole account");
    expect(line).toContain("complete_task");
  });
});

describe("a denial with no lookup gets a lookup", () => {
  const reply = 'I don\'t see a task called "Pet my dog" in your data. Would you like me to create that task, or did you mean a different task name?';
  it("recognises the production reply", () => {
    expect(deniesRecordExists(reply)).toBe(true);
    expect(shouldRetryUnlookedDenial({ reply, toolCallsSoFar: 0 })).toBe(true);
  });
  it("does not retry once a tool answered", () => {
    expect(shouldRetryUnlookedDenial({ reply, toolCallsSoFar: 1 })).toBe(false);
  });
  it("leaves ordinary replies alone", () => {
    for (const r of [
      'Checked in "Walk the Dog" — 1 of 2 today.',
      "You have 6 open tasks today.",
      "I can see your task list now.",
      "Done — marked Pet my dog complete.",
    ]) expect(deniesRecordExists(r), r).toBe(false);
  });
  it("catches the other phrasings", () => {
    for (const r of [
      "There's no habit called Meditate.",
      "I couldn't find a goal named Run a marathon.",
      "No task named \"Pay rent\" on your list.",
    ]) expect(deniesRecordExists(r), r).toBe(true);
  });
});

describe("guard: the chat context has one task line, and it is never a cut list", () => {
  it("ai-engine builds Active Tasks only through activeTasksContextLine", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../server/ai-engine.ts", import.meta.url), "utf8");
    expect(src).toContain("activeTasksContextLine(tasks,");
    expect(src).not.toMatch(/`Active Tasks:/);
  });
});

describe("the owner's second message: \"Mark off the task that I petted my dog\"", () => {
  let storage: MemStorage;
  let USER: string;
  let walkId: string;
  let taskId: string;
  beforeEach(async () => {
    storage = new MemStorage();
    USER = `user-pet-dog-b-${++seq}`;
    walkId = ((await run(storage, () => executeTool("create_habit", {
      name: "Walk the Dog", dailyTarget: 2, __userMessage: "create a habit to walk the dog twice a day",
    }, USER))) as any).id;
    taskId = (await run(storage, () => storage.createTask({ title: "Pet my dog", status: "todo", priority: "medium" } as any))).id;
  });
  const walkCount = async () =>
    habitDayProgress((await run(storage, () => storage.getHabit(walkId))) as any, getUserToday(DEFAULT_TIMEZONE)).completed;

  it("a past tense names the task (\"petted\" → \"Pet my dog\")", () => {
    expect(taskNamedOverHabit({
      habitName: "Walk the Dog", name: "Walk the Dog",
      message: "Mark off the task that I petted my dog",
      tasks: [{ id: "t1", title: "Pet my dog", status: "todo" }],
    })?.id).toBe("t1");
  });

  for (const name of ["Walk the Dog", "Pet my dog", "dog"]) {
    it(`completes the task, not the habit (model passed "${name}")`, async () => {
      const res = await run(storage, () => executeTool("checkin_habit", {
        name, __userMessage: "Mark off the task that I petted my dog",
      }, USER)) as any;
      expect(res.error).toBeUndefined();
      expect(res.resolvedAs).toBe("task");
      expect((await run(storage, () => storage.getTask(taskId)))?.status).toBe("done");
      expect(await walkCount()).toBe(0);
    });
  }

  it("\"task\" with no matching task touches no habit", async () => {
    const res = await run(storage, () => executeTool("checkin_habit", {
      name: "Walk the Dog", __userMessage: "mark off the task walk the dog",
    }, USER)) as any;
    expect(res.code).toBe("WRONG_ENTITY_KIND");
    expect(await walkCount()).toBe(0);
  });
});

// 2026-12-01, third report: "Mark off that I DID MY Oil change — Honda AND
// play Xbox once a day" → "Couldn't find an oil change task for the Honda —
// want me to create one?". The model passed forProfile:"Honda", which matched
// the Honda CR-V VEHICLE profile; the task is under My Tasks.
describe("a thing named in forProfile is what the task is about, not its owner", () => {
  const MSG = "Mark off that  I DID MY Oil change — Honda AND play Xbox once a day";
  let storage: MemStorage;
  let USER: string;
  let oilId: string;
  let xboxId: string;
  beforeEach(async () => {
    storage = new MemStorage();
    USER = `user-oil-${++seq}`;
    xboxId = ((await run(storage, () => executeTool("create_habit", {
      name: "Play Xbox", __userMessage: "create a habit to play xbox once a day",
    }, USER))) as any).id;
    await run(storage, () => storage.createProfile({ type: "vehicle", name: "Honda CR-V 2021" } as any));
    oilId = (await run(storage, () => storage.createTask({
      title: "Oil change — Honda (every 5,000 miles or 6 months)", status: "todo", priority: "medium",
    } as any))).id;
  });
  const oilStatus = async () => (await run(storage, () => storage.getTask(oilId)))?.status;

  for (const [tool, input] of [
    ["complete_task", { title: "Oil change", forProfile: "Honda" }],
    ["complete_task", { title: "Oil change — Honda", forProfile: "Honda" }],
    ["checkin_habit", { name: "Oil change", forProfile: "Honda" }],
    ["checkin_habit", { name: "Oil change — Honda" }],
  ] as const) {
    it(`${tool} ${JSON.stringify(input)} completes the task`, async () => {
      const res = await run(storage, () => executeTool(tool, { ...input, __userMessage: MSG }, USER)) as any;
      expect(res.error).toBeUndefined();
      expect(await oilStatus()).toBe("done");
    });
  }

  it("the Xbox half still checks in the habit, and leaves the task alone", async () => {
    const res = await run(storage, () => executeTool("checkin_habit", { name: "Play Xbox", __userMessage: MSG }, USER)) as any;
    expect(res.error).toBeUndefined();
    expect(res.resolvedAs).toBeUndefined();
    const xbox = await run(storage, () => storage.getHabit(xboxId));
    expect(habitDayProgress(xbox as any, getUserToday(DEFAULT_TIMEZONE)).completed).toBe(1);
    expect(await oilStatus()).not.toBe("done");
  });

  it("a PERSON in forProfile is still an owner: their name never completes my task", async () => {
    await run(storage, () => storage.createProfile({ type: "person", name: "Joe" } as any));
    const res = await run(storage, () => executeTool("complete_task", {
      title: "Oil change", forProfile: "Joe", __userMessage: "mark Joe's oil change done",
    }, USER)) as any;
    expect(res.error).toBeTruthy();
    expect(await oilStatus()).not.toBe("done");
  });

  it("delete_task follows the same rule", async () => {
    const res = await run(storage, () => executeTool("delete_task", {
      title: "Oil change", forProfile: "Honda", __userMessage: "delete the oil change task for the Honda",
    }, USER)) as any;
    expect(res.error).toBeUndefined();
    expect(res.deleted).toBe(true);
  });
});
