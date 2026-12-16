import assert from "node:assert/strict";
import test from "node:test";
import { backupOverdue, type BackupHistory } from "../src/backupHistory.ts";

function time(date: string) {
    return new Date(date).getTime();
}

function history(lastSuccess: string | null, since = "2026-12-14T00:00:00"): BackupHistory {
    return {
        history: { attempts: [], lastSuccess: lastSuccess ? time(lastSuccess) / 1000 : null },
        calendar: { since: time(since) / 1000, schedule: {
            enabled: true, frequency: "daily", time: "03:00", weekdays: [0],
        } },
    };
}

test("overdue starts at the grace boundary and clears after a complete backup", () => {
    const previous = history("2026-12-14T04:00:00");
    assert.equal(backupOverdue(previous, time("2026-12-15T04:59:59")), false);
    assert.equal(backupOverdue(previous, time("2026-12-15T05:00:00")), true);
    assert.equal(backupOverdue(history("2026-12-15T04:30:00"), time("2026-12-15T05:00:00")), false);
});

test("a newly enabled or edited schedule gets its first full window", () => {
    const updated = history(null, "2026-12-15T03:01:00");
    assert.equal(backupOverdue(updated, time("2026-12-15T22:00:00")), false);
    assert.equal(backupOverdue(updated, time("2026-12-16T05:00:00")), true);
    updated.calendar!.schedule.enabled = false;
    assert.equal(backupOverdue(updated, time("2026-12-17T05:00:00")), false);
});

test("a weekly schedule uses selected local weekdays across a daylight-saving transition", () => {
    const originalTimezone = process.env.TZ;
    process.env.TZ = "America/Chicago";
    try {
        const previous = history("2026-03-01T03:30:00", "2026-02-25T00:00:00");
        previous.calendar!.schedule.frequency = "weekly";
        previous.calendar!.schedule.weekdays = [6];
        assert.equal(backupOverdue(previous, time("2026-03-08T04:59:59")), false);
        assert.equal(backupOverdue(previous, time("2026-03-08T05:00:00")), true);
    } finally {
        if (originalTimezone === undefined) delete process.env.TZ;
        else process.env.TZ = originalTimezone;
    }
});
