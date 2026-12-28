import { tool } from "ai";
import { z } from "zod";
import { taskScheduleSchema } from "../lib/tasks";
import type { ToolContext } from "./context";

/** Scheduled-task agent tools (T3 parity 2026-12-28: "use a scheduled task
 *  for a single prompt on a timer"). Creating/canceling tasks MUTATES the
 *  user's automation surface, so writes are approval-gated; listing is a
 *  read. The prompt fires into the CURRENT session by default. */
export function buildTaskTools(ctx: ToolContext) {
  const sessionId = ctx.getSessionId() ?? "";

  return {
    schedule_task: tool({
      description:
        "Schedule a recurring prompt that fires into this chat on a timer - e.g. \"check the CI status every morning at 09:00\" or \"summarize the diff every 60 minutes\". " +
        "schedule.interval fires every N minutes; schedule.daily fires at a local HH:MM time of day. " +
        "The machine must be on and KAI running at fire time; if the session is busy or the fire was missed by >10 minutes (machine off), the occurrence is SKIPPED and the next one proceeds on schedule. " +
        "RESOLVE TIMES YOURSELF: for daily, pass a concrete HH:MM in the user's local time. ",
      inputSchema: z.object({
        prompt: z.string().describe("The prompt to run at each fire - specific enough to act on unattended."),
        schedule: taskScheduleSchema,
        webhook: z
          .boolean()
          .optional()
          .describe(
            "Bind this task to the local webhook receiver instead of the timer (the schedule is ignored). " +
            "The receiver is loopback-only; the secret path is in app-data `kai-hook-port` / `kai-hook-secret`.",
          ),
      }),
      needsApproval: true,
      execute: async ({ prompt, schedule, webhook }) => {
        const { createTask } = await import("../lib/tasks");
        try {
          const task = await createTask({ prompt, schedule, sessionId, webhook });
          return {
            ok: true,
            id: task.id,
            nextFireAt: task.nextFireAt,
            schedule: task.schedule,
            webhook: task.webhook === true,
          };
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
    list_tasks: tool({
      description:
        "List scheduled tasks for this chat (recurring prompts on a timer). Shows the prompt, schedule, next fire time, and enabled state. Use before creating one to avoid duplicates.",
      inputSchema: z.object({}),
      needsApproval: false,
      execute: async () => {
        const { loadTasks } = await import("../lib/tasks");
        try {
          const tasks = (await loadTasks()).filter((t) => t.sessionId === sessionId);
          return {
            tasks: tasks.map((t) => ({
              id: t.id,
              prompt: t.prompt,
              schedule: t.schedule,
              nextFireAt: t.nextFireAt,
              lastFiredAt: t.lastFiredAt,
              enabled: t.enabled,
              webhook: t.webhook === true,
            })),
          };
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
    cancel_task: tool({
      description: "Cancel (delete) a scheduled task by id, or pause/resume it with enabled=false/true.",
      inputSchema: z.object({
        id: z.string(),
        enabled: z.boolean().optional(),
      }),
      needsApproval: true,
      execute: async ({ id, enabled }) => {
        const { deleteTask, setTaskEnabled } = await import("../lib/tasks");
        try {
          if (enabled === undefined) {
            await deleteTask(id);
            return { ok: true, deleted: id };
          }
          await setTaskEnabled(id, enabled);
          return { ok: true, id, enabled };
        } catch (error) {
          return { error: String(error) };
        }
      },
    }),
  };
}
