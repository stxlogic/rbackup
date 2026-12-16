import assert from "node:assert/strict";
import { backupSteps, defaultSchedule, formatBackupStepTime, lastSuccess, scheduledBackupProgress, scheduledFailure, type ScheduledRun, type ScheduleStatus } from "../src/scheduler.ts";

const success: ScheduledRun = {
    state: "success", started: 100, finished: 120, code: 0, message: "Backup completed.",
};
const launchError = "Scheduled backup failed to start. No snapshot was created.";
assert.equal(scheduledFailure({ lastRun: success, serviceError: launchError }), launchError);
assert.equal(scheduledFailure({ lastRun: null, serviceError: launchError }), launchError);
assert.equal(scheduledFailure({ lastRun: success, serviceError: "" }), "");
assert.equal(lastSuccess(success), new Date(120000).toLocaleString());

const failed: ScheduledRun = {
    state: "failed", started: 200, finished: 210, lastSuccess: 120, code: 1, message: "Repository unavailable.",
};
assert.equal(lastSuccess(failed), lastSuccess(success));
assert.match(scheduledFailure({ lastRun: failed, serviceError: "" }), /failed .*Repository unavailable/);
assert.match(scheduledFailure({ lastRun: { ...failed, state: "incomplete" }, serviceError: "" }), /incomplete/);
assert.equal(lastSuccess(null), "No recorded success");

const active: ScheduleStatus = {
    available: true, reason: "", schedule: defaultSchedule(), active: true,
    lastRun: { ...success, state: "running", step: "prune", finished: null, code: null },
    serviceError: "", nextRun: "", logs: "",
};
assert.equal(scheduledBackupProgress(active, false), backupSteps.prune);
assert.equal(scheduledBackupProgress({ ...active, lastRun: { ...active.lastRun!, state: "waiting" } }, false), "Waiting for another operation…");
assert.match(scheduledBackupProgress(active, true), /Cancelling scheduled backup/);
assert.equal(scheduledBackupProgress({ ...active, active: false }, false), "Idle");
assert.equal(scheduledBackupProgress({ ...active, available: false }, false), "Unavailable");

assert.equal(formatBackupStepTime(0), "0m 00s on this step");
assert.equal(formatBackupStepTime(65.9), "1m 05s on this step");

assert.equal(formatBackupStepTime(65, false), "1m 05s elapsed");
assert.equal(scheduledBackupProgress({
    ...active,
    lastRun: { ...active.lastRun!, step: undefined, message: "Backup completed; automatic forget in progress." },
}, false), backupSteps.forget);
