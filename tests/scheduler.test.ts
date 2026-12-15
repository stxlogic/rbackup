import assert from "node:assert/strict";
import { lastSuccess, scheduledFailure, type ScheduledRun } from "../src/scheduler.ts";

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
