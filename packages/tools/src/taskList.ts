import { randomUUID } from "node:crypto";

export const TASK_STATUSES = ["pending", "in_progress", "completed"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export interface SessionTask {
  readonly id: string;
  readonly title: string;
  readonly status: TaskStatus;
}

export function parseSessionTasks(value: unknown): SessionTask[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Session tasks must be an array.");
  const ids = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object")
      throw new Error("Invalid session task.");
    const task = entry as Record<string, unknown>;
    if (
      typeof task.id !== "string" ||
      !task.id ||
      ids.has(task.id) ||
      typeof task.title !== "string" ||
      !task.title.trim() ||
      !TASK_STATUSES.includes(task.status as TaskStatus)
    ) {
      throw new Error("Invalid session task ID, title or status.");
    }
    ids.add(task.id);
    return {
      id: task.id,
      title: task.title,
      status: task.status as TaskStatus,
    };
  });
}

/** Owned by one conversation host; never shared through a global registry. */
export class SessionTaskList {
  private tasks: SessionTask[] = [];

  list(): SessionTask[] {
    return this.tasks.map((task) => ({ ...task }));
  }

  restore(value: unknown): void {
    this.tasks = parseSessionTasks(value);
  }

  create(title: string): SessionTask {
    if (!title.trim()) throw new Error("Task title must not be empty.");
    const task: SessionTask = {
      id: randomUUID(),
      title: title.trim(),
      status: "pending",
    };
    this.tasks.push(task);
    return { ...task };
  }

  update(id: string, status: TaskStatus): SessionTask {
    if (!TASK_STATUSES.includes(status))
      throw new Error("Invalid task status.");
    const index = this.tasks.findIndex((task) => task.id === id);
    if (index < 0) throw new Error(`Unknown task ID: ${id}`);
    const task = { ...this.tasks[index]!, status };
    this.tasks[index] = task;
    return { ...task };
  }
}
