import { invoke } from "@tauri-apps/api/core";
import type { Profile } from "./profiles";

export type Schedule = { enabled: boolean; frequency: "daily" | "weekly"; time: string; weekdays: number[] };
export type ScheduledRun = { step?: BackupStep | null; stepStarted?: number | null; state: "waiting" | "running" | "success" | "incomplete" | "cancelled" | "failed"; started: number; lastSuccess?: number | null; finished: number | null; code: number | null; message: string };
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

export const backupSteps = {
    prepare: "Preparing backup…",
    unlock: "Checking repository locks…",
    backup: "Backing up files…",
    check: "Verifying repository structure…",
    check_data: "Verifying all backup data…",
    verify_snapshot_data: "Verifying new snapshot data…",
    forget: "Applying snapshot retention…",
    prune: "Pruning unused data…",
    stats: "Refreshing repository statistics…",
    reload: "Reloading snapshots…",
};
export type BackupStep = keyof typeof backupSteps;

export function scheduledBackupProgress(status: ScheduleStatus | null, cancelling: boolean) {
    if (cancelling) return "Cancelling scheduled backup… Waiting for restic to stop.";
    if (!status) return "—";
    if (!status.available) return "Unavailable";
    if (!status.active) return "Idle";
    const run = status.lastRun;
    if (run?.state === "waiting") return "Waiting for another operation…";
    if (run?.state === "running") {
        if (run.step && backupSteps[run.step]) return backupSteps[run.step];
        // Older installed runners report maintenance only in their status message.
        const phase = run.message.match(/automatic (check|forget|prune) in progress/i)?.[1]?.toLowerCase();
        if (phase === "check") return "Verifying repository…";
        if (phase === "forget" || phase === "prune") return backupSteps[phase];
        return backupSteps.backup;
    }
    return run?.finished ? "Finishing scheduled backup…" : backupSteps.prepare;
}

export function formatBackupStepTime(seconds: number, perStep = true) {
    const elapsed = Math.max(0, Math.floor(seconds));
    return `${Math.floor(elapsed / 60)}m ${String(elapsed % 60).padStart(2, "0")}s ${perStep ? "on this step" : "elapsed"}`;
}
