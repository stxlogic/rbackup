import type { Schedule } from "./scheduler";

type Outcome = "success" | "failed" | "incomplete" | "cancelled" | "maintenanceFailed" | "maintenanceCancelled";

export type BackupHistory = {
    history: {
        lastSuccess: number | null;
        attempts: { started: number; finished: number; scheduled: boolean; outcome: Outcome; code: number | null; maintenance: string | null; diagnostic?: string | null }[];
    };
    calendarUnavailable?: boolean;
    calendar: { schedule: Schedule; since: number } | null;
};

export const backupOutcomes: Record<Outcome, { label: string; tone: string }> = {
    success: { label: "Backup completed", tone: "success" },
    failed: { label: "Backup failed", tone: "error" },
    incomplete: { label: "Backup incomplete · some paths were skipped", tone: "warning" },
    cancelled: { label: "Backup cancelled", tone: "warning" },
    maintenanceFailed: { label: "Backup completed · maintenance failed", tone: "error" },
    maintenanceCancelled: { label: "Backup completed · maintenance cancelled", tone: "warning" },
};

export function backupOverdue({ history, calendar }: BackupHistory, now = Date.now()) {
    if (!calendar?.schedule.enabled) return false;
    const cutoff = now - 2 * 60 * 60 * 1000;
    const { schedule, since } = calendar;
    const [hour, minute] = schedule.time.split(":").map(Number);
    const day = new Date(cutoff);
    day.setHours(12, 0, 0, 0);
    // Check local calendar days so a weekly occurrence stays at the selected
    // wall-clock time even when the offset changes between occurrences.
    for (let offset = 0; offset <= 7; offset++) {
        const weekday = (day.getDay() + 6) % 7;
        if (schedule.frequency === "daily" || schedule.weekdays.includes(weekday)) {
            const occurrence = new Date(day);
            occurrence.setHours(hour, minute, 0, 0);
            const expected = occurrence.getTime();
            if (expected <= cutoff) {
                return expected >= since * 1000 && (history.lastSuccess ?? 0) * 1000 < expected;
            }
        }
        day.setDate(day.getDate() - 1);
    }
    return false;
}
