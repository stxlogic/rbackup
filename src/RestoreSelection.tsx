import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export default function RestoreSelection({ selection, disabled, restoring, setRestoring, restore, cancel, cancelling, cancelError, clear, waiting }: {
    selection: ReadonlySet<string>;
    disabled: boolean;
    restoring: boolean;
    setRestoring: (restoring: boolean) => void;
    restore: (paths: string[], destination: string) => Promise<boolean>;
    cancel: () => void;
    cancelling: boolean;
    cancelError: string;
    clear?: () => void;
    waiting?: boolean;
}) {
    const [target, setTarget] = useState("");
    const [result, setResult] = useState<{ selection: ReadonlySet<string>; error: string }>();
    const feedback = result?.selection === selection ? result : undefined;
    const locked = disabled || restoring;
    const canRestore = !locked && !!selection.size && !!target.trim();

    async function browse() {
        try {
            const folder = await invoke<string | null>("browse_restore_target");
            if (folder !== null) { setTarget(folder); setResult(undefined); }
        } catch (error) { setResult({ selection, error: `Could not choose a restore destination: ${String(error)}` }); }
    }

    async function submit() {
        if (!canRestore) return;
        setRestoring(true);
        setResult(undefined);
        try {
            const done = await restore([...selection], target.trim());
            setResult({ selection, error: done ? "" : "Restore did not complete. Open Logs for details." });
        } catch (error) {
            setResult({ selection, error: String(error) });
        } finally {
            setRestoring(false);
        }
    }

    return <section className="browser-restore" aria-label="Restore selection">
        <div className="restore-actions">
            <div className="restore-destination"><label>Restore destination<input value={target} disabled={locked}
                onChange={event => { setTarget(event.target.value); setResult(undefined); }} placeholder="/home/you/Recovered" /></label>
                <button type="button" disabled={locked} onClick={() => void browse()}>Choose folder</button></div>
            <button type="button" className="primary" disabled={!canRestore} onClick={() => void submit()}>Restore selected</button>
            {(restoring || feedback) && <div className={`status visible action-feedback status-${restoring ? "progress" : feedback?.error ? "error" : "success"}`}>
                <span role={feedback?.error ? "alert" : "status"}>{restoring
                    ? (cancelling ? "Cancelling restore…" : waiting ? "Stopping search to start restore…" : "Restoring selected files and folders…")
                    : feedback?.error || "Restore completed and verified."}</span>
                {restoring && <a className="action-cancel" href="#" aria-disabled={cancelling || undefined} onClick={event => {
                    event.preventDefault();
                    if (!cancelling) cancel();
                }}>{cancelling ? "Cancelling…" : "Cancel"}</a>}
                {restoring && cancelError && <div role="alert" className="result-error">{cancelError}</div>}
            </div>}
        </div>
        <div>
            <strong>{selection.has("/") ? "Entire snapshot selected" : `${selection.size} file${selection.size === 1 ? "" : "s"} / folder${selection.size === 1 ? "" : "s"} selected`}</strong>
            {clear && <button type="button" className="restore-clear" disabled={restoring || !selection.size} onClick={clear}>Clear selection</button>}
        </div>
    </section>;
}
