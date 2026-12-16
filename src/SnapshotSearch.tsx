import { useRef, useState } from "react";
import { SnapshotEntryIcon, SnapshotEntryMetadata } from "./SnapshotEntryDetails";
import RestoreSelection from "./RestoreSelection";
import ThemedSelect from "./ThemedSelect";
import type { Entry, SearchResult, Snapshot } from "./SnapshotBrowser";

type Scope = "one" | "selected" | "all";

export default function SnapshotSearch({ snapshots, disabled, search, setSearching, cancel, restore, cancelRestore, cancellingRestore, restoreCancelError }: {
    snapshots: Snapshot[];
    disabled: boolean;
    search: (snapshot: string, pattern: string, fullPath: boolean, literal: boolean, preview: (entries: Entry[]) => void) => Promise<SearchResult | null>;
    setSearching: (searching: boolean) => void;
    cancel: () => Promise<boolean>;
    restore: (snapshot: string, paths: string[], destination: string) => Promise<boolean>;
    cancelRestore: () => void;
    cancellingRestore: boolean;
    restoreCancelError: string;
}) {
    const [scope, setScope] = useState<Scope>("one");
    const [ids, setIds] = useState<string[]>([]);
    const [pattern, setPattern] = useState("");
    const [useRegex, setUseRegex] = useState(false);
    const [fullPath, setFullPath] = useState(false);
    const [progress, setProgress] = useState("");
    const [processed, setProcessed] = useState(0);
    const [message, setMessage] = useState("");
    const [failures, setFailures] = useState<string[]>([]);
    const [results, setResults] = useState<Array<SearchResult & { snapshot: Snapshot }>>([]);
    const [selection, setSelection] = useState<{ snapshot: string; paths: Set<string> }>({ snapshot: "", paths: new Set() });
    const [restoring, setRestoring] = useState(false);
    const locked = disabled || restoring;
    function clearSelection() {
        setSelection({ snapshot: "", paths: new Set() });
    }
    function toggleResult(snapshot: string, path: string) {
        setSelection(current => {
            if (current.paths.size && current.snapshot !== snapshot) return current;
            const paths = new Set(current.paths);
            if (paths.has(path)) paths.delete(path);
            else paths.add(path);
            return { snapshot: paths.size ? snapshot : "", paths };
        });
    }
    const stop = useRef(false);
    const running = useRef(false);
    const searchRun = useRef(0);
    const pendingSearch = useRef<Promise<void> | null>(null);
    const waitingToRestore = useRef(false);
    const [cancelQueuedRestore, setCancelQueuedRestore] = useState(false);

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
        if (locked || running.current || !pattern || !targets.length) return;
        running.current = true;
        searchRun.current += 1;
        stop.current = false;
        clearSelection();
        setResults([]); setFailures([]); setMessage(""); setProcessed(0); setSearching(true);
        let attempted = 0;
        let completed = 0;
        let matches = 0;
        try {
            for (const snapshot of targets) {
                if (stop.current) break;
                setProgress(`Searching snapshot ${attempted + 1} of ${targets.length}…`);
                let preview: Entry[] = [];
                let accepting = true;
                function show(result: SearchResult) {
                    setResults(previous => {
                        const other = previous.filter(group => group.snapshot.id !== snapshot.id);
                        return result.matches.length ? [...other, { ...result, snapshot }] : other;
                    });
                }
                try {
                    const result = await search(snapshot.id, pattern, fullPath, !useRegex, entries => {
                        if (!accepting || stop.current) return;
                        preview = [...preview, ...entries];
                        show({ matches: preview, truncated: false });
                    });
                    if (result === null || stop.current) {
                        matches += preview.length;
                        break;
                    }
                    completed += 1;
                    matches += result.matches.length;
                    show(result);
                } catch (error) {
                    matches += preview.length;
                    if (stop.current) break;
                    const reason = String(error);
                    setFailures(previous => [...previous, `${snapshot.short_id || snapshot.id.slice(0, 8)} · ${reason}`]);
                    if (reason.startsWith("Invalid regular expression") || reason.startsWith("Enter a search pattern")) return;
                } finally {
                    accepting = false;
                }
                attempted += 1;
                setProcessed(attempted);
            }
            setMessage(`${stop.current || attempted < targets.length ? "Search stopped. " : ""}${matches} matches. ${completed} of ${targets.length} snapshots fully searched.`);
        } finally {
            running.current = false;
            setProgress(""); setSearching(false);
        }
    }

    const label = (snapshot: Snapshot) => `${snapshot.short_id || snapshot.id.slice(0, 8)} · ${snapshot.hostname} · ${new Date(snapshot.time).toLocaleString()}`;
    return <>
      <div className="snapshot-search-content">
        <form onSubmit={event => {
            event.preventDefault();
            if (!running.current) pendingSearch.current = run();
        }}>
            <fieldset className="workspace" disabled={locked || !!progress}>
                <div className="form-grid">
                    <label>Search in<ThemedSelect ariaLabel="Search in" value={scope} onChange={value => setScope(value as Scope)} options={[
                        { value: "one", label: "One snapshot" }, { value: "selected", label: "Selected snapshots" }, { value: "all", label: "All snapshots" },
                    ]} /></label>
                    <label>Match against<ThemedSelect ariaLabel="Match against" value={fullPath ? "path" : "name"} onChange={value => setFullPath(value === "path")} options={[
                        { value: "name", label: "File or folder name" }, { value: "path", label: "Full path" },
                    ]} /></label>
                </div>
                {scope === "one" && <label>Snapshot<ThemedSelect ariaLabel="Snapshot" value={single?.id ?? ""} onChange={value => setIds([value])}
                    options={snapshots.map(snapshot => ({ value: snapshot.id, label: label(snapshot) }))} /></label>}
                {scope === "selected" && <label>Snapshots<select className="snapshot-search-list" multiple size={6} value={ids} onChange={event => setIds(Array.from(event.target.selectedOptions, option => option.value))}>
                    {snapshots.map(snapshot => <option key={snapshot.id} value={snapshot.id}>{label(snapshot)}</option>)}
                </select></label>}
                <label className="snapshot-search-pattern">{useRegex ? "Regular expression" : "Search text"}
                    <input required value={pattern} onChange={event => setPattern(event.target.value)} spellCheck={false} autoComplete="off"
                        placeholder={useRegex ? String.raw`^report.*\.pdf$` : "e.g. report or *.pdf"} />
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
        {!!results.length && <div className="snapshot-search-results">
            {results.map(({ snapshot, matches, truncated }) => <details key={snapshot.id} open>
                <summary>{label(snapshot)} · {matches.length}{truncated ? "+" : ""} matches</summary>
                {truncated && <p className="result-warning">Showing the first 500 matches. Refine the pattern for more specific results.</p>}
                <div className="snapshot-result-list tree-files"><ul>{matches.map(entry => {
                    const unavailable = locked || !snapshots.some(item => item.id === snapshot.id);
                    const checked = selection.snapshot === snapshot.id && selection.paths.has(entry.path);
                    return <li className={`tree-row snapshot-result-row${checked ? " selected" : ""}`} key={entry.path}>
                        <input type="checkbox" aria-label={`Select ${entry.path} from snapshot ${snapshot.short_id || snapshot.id.slice(0, 8)}`}
                            checked={checked}
                            disabled={unavailable || (!!selection.snapshot && selection.snapshot !== snapshot.id)}
                            onChange={() => toggleResult(snapshot.id, entry.path)} />
                        <span className="tree-name"><SnapshotEntryIcon type={entry.type} /><span>{entry.path}</span></span>
                        <SnapshotEntryMetadata entry={entry} />
                    </li>;
                })}</ul></div>
            </details>)}
            {results.length > 1 && <p>Select files or folders from one snapshot per restore.</p>}
        </div>}
      </div>
      {!!results.length && <RestoreSelection selection={selection.paths}
          disabled={locked}
          restoring={restoring} setRestoring={setRestoring}
          waiting={restoring && !!progress}
          restore={async (paths, destination) => {
              if (!snapshots.some(item => item.id === selection.snapshot)) {
                  throw new Error("The selected snapshot is no longer available. Clear the selection and choose another snapshot.");
              }
              setCancelQueuedRestore(false);
              if (running.current) {
                  waitingToRestore.current = true;
                  try {
                      await cancelSearch();
                      if (running.current && !stop.current) throw new Error("Could not stop the search to start the restore.");
                      await pendingSearch.current;
                      if (!waitingToRestore.current) throw new Error("Restore cancelled.");
                  } finally {
                      waitingToRestore.current = false;
                  }
              }
              return restore(selection.snapshot, paths, destination);
          }}
          cancel={() => {
              if (waitingToRestore.current) {
                  waitingToRestore.current = false;
                  setCancelQueuedRestore(true);
              } else {
                  cancelRestore();
              }
          }}
          cancelling={cancellingRestore || (restoring && cancelQueuedRestore)}
          cancelError={restoreCancelError} clear={clearSelection} />}
    </>;
}
