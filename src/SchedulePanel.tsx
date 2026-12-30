import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import type { Profile } from "./profiles";
import { defaultSchedule, formatBackupStepTime, scheduledFailure, lastSuccess, scheduledBackupProgress, schedulerAction, type Schedule, type ScheduleStatus } from "./scheduler";
import { recordSchedule } from "./configuration";
import OperationOutput from "./OperationOutput";
import ThemedSelect from "./ThemedSelect";

/** Autosave one repository’s schedule and poll the native scheduler. */
export default function SchedulePanel({ profile, busy, beforeSave, showLogs, openLogs }: { profile: Profile; busy: boolean; beforeSave: () => Promise<void>; showLogs: boolean; openLogs: () => void }) {
    const [schedule, setSchedule] = useState(defaultSchedule);
    const [status, setStatus] = useState<ScheduleStatus | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [saving, setSaving] = useState(false);
    const [timeDraft, setTimeDraft] = useState<string | null>(null);
    const saves = useRef(Promise.resolve());
    const pending = useRef(0);
    const revision = useRef(0);
    const [cancelling, setCancelling] = useState(false);
    const [error, setError] = useState("");
    const [showPasswordWarning, setShowPasswordWarning] = useState(false);
    const desktop = isTauri();
    const missingRepositoryCredential = !profile.passwordFile.trim() && !profile.noPassword;
    const passwordWarningVisible = showPasswordWarning && missingRepositoryCredential;

    const pollInterval = status?.active ? 1000 : 5000;
    useEffect(() => {
        if (!desktop) return;
        let disposed = false;
        let polling = false;
        async function refresh() {
            if (polling || pending.current) return;
            polling = true;
            const current = revision.current;
            try {
                const next = await schedulerAction<ScheduleStatus>("status", profile.id);
                if (!disposed && current === revision.current) {
                    setStatus(next);
                    setSchedule(next.schedule);
                    setLoaded(true);
                }
            } catch (error) {
                if (!disposed && current === revision.current) setError(String(error));
            } finally { polling = false; }
        }
        void refresh();
        const timer = window.setInterval(() => void refresh(), pollInterval);
        return () => { disposed = true; window.clearInterval(timer); };
    }, [desktop, profile.id, pollInterval]);

    function save(next: Schedule) {
        setSchedule(next);
        setSaving(true); setError("");
        pending.current++;
        const current = ++revision.current;
        saves.current = saves.current.then(async () => {
            try {
                await beforeSave();
                await recordSchedule(profile.id, next);
            } catch (error) {
                if (current === revision.current) setError(String(error));
            } finally {
                pending.current--;
            }
            if (current !== revision.current) return;
            try {
                const saved = await schedulerAction<ScheduleStatus>("status", profile.id);
                if (current === revision.current) {
                    setStatus(saved);
                    setSchedule(saved.schedule);
                }
            } catch (error) {
                if (current === revision.current) setError(String(error));
            } finally {
                if (current === revision.current) setSaving(false);
            }
        });
    }
    function toggleSchedule(enabled: boolean) {
        if (enabled && missingRepositoryCredential) {
            setShowPasswordWarning(true);
            return;
        }
        setShowPasswordWarning(false);
        save({ ...schedule, enabled });
    }
    async function cancel() {
        setCancelling(true); setError("");
        try {
            await schedulerAction("cancel", profile.id);
            setStatus(await schedulerAction<ScheduleStatus>("status", profile.id));
        } catch (error) { setError(String(error)); }
        finally { setCancelling(false); }
    }
    const run = status?.lastRun;
    const timerStarted = status?.active && run?.state === "running" && !cancelling && !showLogs
        ? run.stepStarted ?? run.started : null;
    const [stepClock, setStepClock] = useState(() => Date.now());
    useEffect(() => {
        if (timerStarted == null) return;
        const tick = () => setStepClock(Date.now());
        tick();
        const timer = window.setInterval(tick, 1000);
        return () => window.clearInterval(timer);
    }, [timerStarted]);
    const failure = status && scheduledFailure(status);
    if (showLogs) return <section className="card output-card">
        <h2>Scheduled-run output</h2>
        {error && <p role="alert" className="result-error">{error}</p>}
        {failure && <p className="result-error" role="alert">{failure}</p>}
        <OperationOutput compact output={status?.logs ?? ""} empty={status?.reason || "Scheduled backup output for this repository will appear here."} />
    </section>;
    const tone = run?.state === "success" ? "success" : run?.state === "failed" ? "error" : run?.state === "running" || run?.state === "waiting" ? "progress" : "warning";
    const scheduleState = !desktop || status?.available === false ? "Unavailable"
        : !status ? (error ? "Unavailable" : "Loading…")
        : status.schedule.enabled ? "Enabled" : "Disabled";
    const scheduleTone = scheduleState === "Enabled" ? "success" : scheduleState === "Loading…" ? "progress" : "warning";
    return <section className="card form-card schedule-card" aria-labelledby="schedule-heading">
        <div className="card-heading">
            <h2 id="schedule-heading">Backup schedule</h2>
            <span className={`status-indicator result-${scheduleTone}`} role="status">{scheduleState}</span>
        </div>
        {status && !status.available && status.reason && <p>{status.reason}</p>}
        {profile.readOnly && <p>Read-only mode is enabled. Scheduled backups are disabled for this repository.</p>}
        <fieldset className="workspace" disabled={profile.readOnly || !loaded || !status?.available || busy || cancelling}>
            <label className="checkbox"><input type="checkbox" role="switch" checked={schedule.enabled} aria-describedby={passwordWarningVisible ? "schedule-password-hint" : undefined} disabled={!schedule.enabled && schedule.frequency === "weekly" && !schedule.weekdays.length} onChange={e => toggleSchedule(e.target.checked)} />Enable scheduled backups</label>
            {passwordWarningVisible && <p id="schedule-password-hint" className="banner" role="alert">Open <strong>Repository</strong> and test the connection before enabling scheduled backups.</p>}
            <div className="form-grid"><label>Frequency<ThemedSelect ariaLabel="Schedule frequency" value={schedule.frequency} onChange={value => save({ ...schedule, frequency: value as Schedule["frequency"], weekdays: schedule.weekdays.length ? schedule.weekdays : [0] })} options={[{ value: "daily", label: "Daily" }, { value: "weekly", label: "Weekly" }]} /></label><label>Local time<input type="time" required value={timeDraft ?? schedule.time}
                onChange={e => setTimeDraft(e.target.value)}
                onBlur={e => {
                    setTimeDraft(null);
                    if (e.target.validity.valid && e.target.value !== schedule.time) save({ ...schedule, time: e.target.value });
                }}
                onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} /></label></div>
            {schedule.frequency === "weekly" && <fieldset className="weekday-picker"><legend>Days of the week</legend>{["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].map((day, index) => <label className="checkbox" key={day}><input type="checkbox" checked={schedule.weekdays.includes(index)} disabled={schedule.weekdays.length === 1 && schedule.weekdays.includes(index)} onChange={e => save({ ...schedule, weekdays: e.target.checked ? [...schedule.weekdays, index] : schedule.weekdays.filter(d => d !== index) })} />{day}</label>)}</fieldset>}
        </fieldset>
        <dl className="schedule-details"><div><dt>Next run</dt><dd>{saving ? "Updating…" : status?.schedule.enabled === false ? "Disabled" : status?.nextRun || "Not scheduled"}</dd></div><div className="schedule-current-state"><dt>Current state:</dt><dd className={status?.active || cancelling ? "result-progress" : undefined}>
            <span role="status">{scheduledBackupProgress(status, cancelling)}</span>
            {timerStarted != null && <small> · {formatBackupStepTime(stepClock / 1000 - timerStarted, run?.stepStarted != null)}</small>}
        </dd></div><div><dt>Latest attempt</dt><dd>{status?.serviceError ? <span className="result-error">Failed</span> : run ? <span className={`result-${tone}`}>{run.state} · {new Date((run.finished ?? run.started) * 1000).toLocaleString()}{run.code !== null ? ` · Exit ${run.code}` : ""}</span> : "No scheduled backup yet"}</dd></div><div><dt>Last successful run</dt><dd>{lastSuccess(run)}</dd></div></dl>
        {run && run.state !== "success" && !status?.active && !status?.serviceError && <p>{run.message}</p>}
        {status?.serviceError && <p role="alert" className="result-error">{status.serviceError}</p>}
        {error && <p role="alert" className="result-error">{error}</p>}
        {status?.active && <button type="button" className="danger" disabled={cancelling || saving}
            onClick={() => void cancel()}>{cancelling ? "Cancelling…" : "Cancel scheduled backup"}</button>}
        {status?.logs && <button className="open-logs" onClick={openLogs}>Open scheduled-run logs</button>}
    </section>;
}
