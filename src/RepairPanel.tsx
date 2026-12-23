import { useState } from "react";

type Result = { stdout: string; stderr: string; code: number };

export default function RepairPanel({ run, disabled }: { run: (operation: string, extra?: Record<string, unknown>) => Promise<Result | null>; disabled: boolean }) {
    const [packs, setPacks] = useState("");
    const [confirmation, setConfirmation] = useState("");
    const [previewReady, setPreviewReady] = useState(false);
    const ids = packs.split(/[\s,]+/).map(id => id.trim()).filter(Boolean);
    async function preview() {
        const result = await run("repair_snapshots", { dryRun: true });
        setPreviewReady(!!result && result.code === 0);
    }
    return <section className="card form-card">
        <h2>Repair and recovery</h2>
        <p>Start with an integrity check and follow Restic’s findings. Repair can remove damaged data. Recover salvages unreferenced data into a separate snapshot.</p>
        <div className="actions">
            <button disabled={disabled} onClick={() => { setConfirmation(""); void run("repair_index"); }}>Rebuild index</button>
            <button disabled={disabled} onClick={() => { setConfirmation(""); void run("repair_index_all"); }}>Rebuild index from all packs</button>
        </div>
        <p>Use the full pack IDs reported by the integrity check. Salvaging removes those damaged pack files and may leave some data unavailable.</p>
        <label>Damaged pack IDs<textarea disabled={disabled} rows={2} value={packs} onChange={event => setPacks(event.target.value)} placeholder="Full pack IDs, separated by spaces or commas" /></label>
        <label>Type REPAIR PACKS to confirm<input disabled={disabled} value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" /></label>
        <button className="danger" disabled={disabled || !ids.length || confirmation !== "REPAIR PACKS"} onClick={() => { void run("repair_packs", { packIds: ids, confirmation }); setConfirmation(""); }}>Salvage selected packs</button>
        <hr />
        <p>Preview snapshot repair first. Restic rewrites affected snapshots with inaccessible files or directories removed and forgets the original snapshots, which can cause data loss.</p>
        <div className="actions"><button disabled={disabled} onClick={() => void preview()}>Preview snapshot repair</button>
            <label>Type REPAIR SNAPSHOTS to confirm<input disabled={disabled} value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" /></label>
            <button className="danger" disabled={disabled || !previewReady || confirmation !== "REPAIR SNAPSHOTS"} onClick={() => { void run("repair_snapshots", { confirmation }); setPreviewReady(false); setConfirmation(""); }}>Repair snapshots</button></div>
        <hr />
        <p>Restic creates a new snapshot from data it finds that existing snapshots do not reference.</p>
        <div className="actions"><label>Type RECOVER to confirm<input disabled={disabled} value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" /></label>
            <button className="danger" disabled={disabled || confirmation !== "RECOVER"} onClick={() => { void run("recover", { confirmation }); setConfirmation(""); }}>Recover unreferenced data</button></div>
    </section>;
}
