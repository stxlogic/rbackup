import { invoke } from "@tauri-apps/api/core";
import type { Profile } from "./profiles";

export type Schedule = { enabled: boolean; frequency: "daily" | "weekly"; time: string; weekdays: number[] };
export type ScheduledRun = { state: "waiting" | "running" | "success" | "incomplete" | "cancelled" | "failed"; started: number; lastSuccess?: number | null; finished: number | null; code: number | null; message: string };
export type ScheduleStatus = { available: boolean; reason: string; schedule: Schedule; active: boolean; serviceError: string; nextRun: string; lastRun: ScheduledRun | null; logs: string };
export const defaultSchedule = (): Schedule => ({ enabled: false, frequency: "daily", time: "03:00", weekdays: [0] });

/** Invoke the typed scheduler boundary; profiles contain metadata and password-file paths only. */
export function schedulerAction<T = void>(action: "status" | "last_run" | "save" | "sync" | "remove" | "cancel", profileId: string, profile?: Profile, schedule?: Schedule): Promise<T> {
    return invoke<T>("scheduler_action", { action, profileId, profile: profile ?? null, schedule: schedule ?? null });
}

export type RunSummary = Pick<ScheduleStatus, "lastRun" | "serviceError"> & { enabled: boolean };

export function scheduledFailure({ lastRun, serviceError }: Pick<RunSummary, "lastRun" | "serviceError">, includeAttempt = true) {
    if (serviceError) return serviceError;
    if (!lastRun || !["failed", "incomplete"].includes(lastRun.state)) return "";
    if (!includeAttempt) return lastRun.message;
    return `Scheduled run ${lastRun.state} · ${new Date(lastRun.started * 1000).toLocaleString()}. ${lastRun.message}`;
}

export function lastSuccess(run: ScheduledRun | null | undefined) {
    const timestamp = run?.state === "success" ? run.finished : run?.lastSuccess;
    return timestamp ? new Date(timestamp * 1000).toLocaleString() : "No recorded success";
}
