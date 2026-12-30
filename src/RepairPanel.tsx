import { useState, type ReactNode } from "react";

type Result = { code: number };
type Props = {
    run: (operation: string, extra?: Record<string, unknown>) => Promise<Result | null>;
    disabled: boolean;
    feedback: (...operations: string[]) => ReactNode;
    previewReady: boolean;
};

function ConfirmRepair({ phrase, label, disabled, onConfirm }: {
    phrase: string;
    label: string;
    disabled: boolean;
    onConfirm: (confirmation: string) => void;
}) {
    const [confirmation, setConfirmation] = useState("");
    return <div className="actions">
        <label>Type {phrase} to confirm<input disabled={disabled} value={confirmation}
            onChange={event => setConfirmation(event.target.value)} autoComplete="off" /></label>
        <button className="danger" disabled={disabled || confirmation !== phrase} onClick={() => {
            onConfirm(confirmation);
            setConfirmation("");
        }}>{label}</button>
    </div>;
}

export default function RepairPanel({ run, disabled, feedback, previewReady }: Props) {
    const [packs, setPacks] = useState("");
    const ids = packs.split(/[\s,]+/).filter(Boolean);
    return <section className="card form-card repair-tools">
        <h2>Repair and recovery</h2>
        <p>Verify the repository under Manual first. Follow Restic’s findings in Logs.</p>
        <details>
            <summary>Rebuild index</summary>
            <p>Use the full rebuild only when Restic recommends scanning all packs.</p>
            <div className="actions">
                <button disabled={disabled} onClick={() => void run("repair_index")}>Rebuild index</button>
                <button disabled={disabled} onClick={() => void run("repair_index_all")}>Rebuild index from all packs</button>
            </div>
            {feedback("repair_index", "repair_index_all")}
        </details>
        <details>
            <summary>Salvage damaged packs</summary>
            <p className="result-warning">Salvage removes the damaged packs. Some data may become unavailable.</p>
            <label>Damaged pack IDs<textarea disabled={disabled} rows={2} value={packs}
                onChange={event => setPacks(event.target.value)} placeholder="Full pack IDs, separated by spaces or commas" /></label>
            <ConfirmRepair key={packs} phrase="REPAIR PACKS" label="Salvage selected packs"
                disabled={disabled || !ids.length} onConfirm={confirmation => void run("repair_packs", { packIds: ids, confirmation })} />
            {feedback("repair_packs")}
        </details>
        <details>
            <summary>Repair snapshots</summary>
            <p className="result-warning">Repair replaces the original snapshots and removes inaccessible files and directories. Review the preview in Logs first.</p>
            <button disabled={disabled} onClick={() => void run("repair_snapshots", { dryRun: true })}>Preview snapshot repair</button>
            {feedback("repair_snapshots")}
            {previewReady && <ConfirmRepair phrase="REPAIR SNAPSHOTS" label="Repair snapshots"
                disabled={disabled} onConfirm={confirmation => void run("repair_snapshots", { confirmation })} />}
        </details>
        <details>
            <summary>Recover unreferenced data</summary>
            <p>Create a new snapshot from data that existing snapshots no longer reference.</p>
            <ConfirmRepair phrase="RECOVER" label="Recover unreferenced data" disabled={disabled}
                onConfirm={confirmation => void run("recover", { confirmation })} />
            {feedback("recover")}
        </details>
    </section>;
}
