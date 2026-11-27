import { useEffect, useRef, useState } from "react";
import FolderIcon from "./FolderIcon";
import type { Entry, Snapshot } from "./SnapshotBrowser";

type Scope = "one" | "selected" | "all";
export type SearchResult = { matches: Entry[]; truncated: boolean };

export default function SnapshotSearch({ snapshots, initialSnapshot, visible, close, disabled, search, setSearching, cancel, open }: {
    snapshots: Snapshot[];
    initialSnapshot: string;
    visible: boolean;
    close: () => void;
    disabled: boolean;
    search: (snapshot: string, pattern: string, fullPath: boolean, literal: boolean) => Promise<SearchResult | null>;
    setSearching: (searching: boolean) => void;
    cancel: () => Promise<boolean>;
    open: (snapshot: string, path: string) => void;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const element = dialog.current;
        if (!element) return;
        if (visible) element.showModal();
        else element.close();
    }, [visible]);

    const [scope, setScope] = useState<Scope>("one");
    const [ids, setIds] = useState<string[]>(initialSnapshot ? [initialSnapshot] : []);
    const [pattern, setPattern] = useState("");
    const [useRegex, setUseRegex] = useState(false);
    const [fullPath, setFullPath] = useState(false);
    const [progress, setProgress] = useState("");
    const [processed, setProcessed] = useState(0);
    const [message, setMessage] = useState("");
    const [failures, setFailures] = useState<string[]>([]);
    const [results, setResults] = useState<Array<SearchResult & { snapshot: Snapshot }>>([]);
    const stop = useRef(false);
    const running = useRef(false);
    const searchRun = useRef(0);

    async function cancelSearch() {
        if (stop.current || !running.current) return;
        const runId = searchRun.current;
        stop.current = true;
        setProgress("Cancelling search…");
        try {
            // The worker may still be registering its cancellation flag.
            while (running.current && searchRun.current === runId) {
                if (await cancel()) return;
                await new Promise(resolve => window.setTimeout(resolve, 50));
            }
        } catch (error) {
            if (running.current && searchRun.current === runId) {
                stop.current = false;
                setProgress("Search is still running.");
                setFailures(previous => [...previous, `Could not cancel search: ${String(error)}`]);
            }
        }
    }
    const single = snapshots.find(snapshot => snapshot.id === ids[0]) ?? snapshots[0];
    const targets = scope === "all" ? snapshots : scope === "selected"
        ? snapshots.filter(snapshot => ids.includes(snapshot.id)) : single ? [single] : [];

    async function run() {
        if (disabled || running.current || !pattern || !targets.length) return;
        running.current = true;
        searchRun.current += 1;
        stop.current = false;
        setResults([]); setFailures([]); setMessage(""); setProcessed(0); setSearching(true);
        let attempted = 0;
        let completed = 0;
        let matches = 0;
        try {
            for (const snapshot of targets) {
                if (stop.current) break;
                setProgress(`Searching snapshot ${attempted + 1} of ${targets.length}…`);
                try {
                    const result = await search(snapshot.id, pattern, fullPath, !useRegex);
                    if (result === null || stop.current) break;
                    completed += 1;
                    if (result.matches.length) {
                        matches += result.matches.length;
                        setResults(previous => [...previous, { ...result, snapshot }]);
                    }
                } catch (error) {
                    if (stop.current) break;
                    const reason = String(error);
                    setFailures(previous => [...previous, `${snapshot.short_id || snapshot.id.slice(0, 8)} · ${reason}`]);
                    if (reason.startsWith("Invalid regular expression") || reason.startsWith("Enter a search pattern")) return;
                }
                attempted += 1;
                setProcessed(attempted);
            }
            setMessage(`${stop.current || attempted < targets.length ? "Search stopped. " : ""}${matches} matches from ${completed} of ${targets.length} snapshots searched.`);
        } finally {
            running.current = false;
            setProgress(""); setSearching(false);
        }
    }

    const label = (snapshot: Snapshot) => `${snapshot.short_id || snapshot.id.slice(0, 8)} · ${snapshot.hostname} · ${new Date(snapshot.time).toLocaleString()}`;
    return <dialog ref={dialog} className="snapshot-browser" aria-labelledby="snapshot-search-title"
        onCancel={event => { event.preventDefault(); if (!progress) close(); }}>
        <div className="browser-heading">
            <h2 id="snapshot-search-title">Search files</h2>
            <button type="button" disabled={!!progress} onClick={close}>Close ✕</button>
        </div>
        <div className="snapshot-search-content">
            <form onSubmit={event => { event.preventDefault(); void run(); }}>
                <fieldset className="workspace" disabled={disabled || !!progress}>
                    <div className="form-grid">
                        <label>Search in<select value={scope} onChange={event => setScope(event.target.value as Scope)}>
                            <option value="one">One snapshot</option>
                            <option value="selected">Selected snapshots</option>
                            <option value="all">All snapshots</option>
                        </select></label>
                        <label>Match against<select value={fullPath ? "path" : "name"} onChange={event => setFullPath(event.target.value === "path")}>
                            <option value="name">File or folder name</option><option value="path">Full path</option>
                        </select></label>
                    </div>
                    {scope === "one" && <label>Snapshot<select value={single?.id ?? ""} onChange={event => setIds([event.target.value])}>
                        {snapshots.map(snapshot => <option key={snapshot.id} value={snapshot.id}>{label(snapshot)}</option>)}
                    </select></label>}
                    {scope === "selected" && <label>Snapshots<select multiple value={ids} onChange={event => setIds(Array.from(event.target.selectedOptions, option => option.value))}>
                        {snapshots.map(snapshot => <option key={snapshot.id} value={snapshot.id}>{label(snapshot)}</option>)}
                    </select></label>}
                    <label className="snapshot-search-pattern">{useRegex ? "Regular expression" : "Search text"}
                        <input required value={pattern} onChange={event => setPattern(event.target.value)} spellCheck={false} autoComplete="off"
                            placeholder={useRegex ? String.raw`^report.*\.pdf$` : "e.g. report or documents"} />
                    </label>
                    <label className="checkbox snapshot-search-pattern"><input type="checkbox" role="switch" checked={useRegex} onChange={event => setUseRegex(event.target.checked)} />Use regular expression</label>
                    <div className="actions"><button className="primary" disabled={!pattern || !targets.length}>Search</button></div>
                </fieldset>
            </form>
            <div role="status" className={progress ? "status visible status-progress" : message ? `status visible status-${failures.length || message.startsWith("Search stopped.") ? "warning" : "success"}` : undefined}>
                {progress || message}
                {progress && <a className="action-cancel" href="#" aria-disabled={stop.current || undefined} onClick={event => {
                    event.preventDefault();
                    void cancelSearch();
                }}>{stop.current ? "Cancelling…" : "Cancel"}</a>}
                {progress && targets.length > 1 && <progress className="snapshot-search-progress" aria-label="Snapshot search progress"
                    max={targets.length} value={processed} />}
            </div>
            {!!failures.length && <ul className="result-error">{failures.map((failure, index) => <li key={index}>{failure}</li>)}</ul>}
            {results.map(({ snapshot, matches, truncated }) => <details key={snapshot.id}>
                <summary>{label(snapshot)} · {matches.length}{truncated ? "+" : ""} matches</summary>
                {truncated && <p className="result-warning">Showing the first 500 matches. Refine the pattern for more specific results.</p>}
                <div className="file-list">{matches.map(entry => <button type="button" key={entry.path} title="Browse / restore" aria-label={`Browse or restore ${entry.path}`}
                    disabled={disabled || !!progress || !snapshots.some(item => item.id === snapshot.id)}
                    onClick={() => open(snapshot.id, entry.path)}><span>{entry.path}</span><FolderIcon /></button>)}</div>
            </details>)}
        </div>
    </dialog>;
}
