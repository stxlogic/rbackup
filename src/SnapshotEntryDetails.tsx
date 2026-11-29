import type { Entry } from "./SnapshotBrowser";

function formatSize(bytes = 0) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1048576).toFixed(2)} MB`;
}

export function SnapshotEntryIcon({ type }: { type: Entry["type"] }) {
    return <span className="tree-icon" aria-hidden="true">{type === "dir"
        ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
            <path d="M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z" /><path d="M3 8h18" />
        </svg>
        : type === "symlink" ? "↗" : "·"}</span>;
}

export function SnapshotEntryMetadata({ entry }: { entry: Entry }) {
    return <>
        <span className="tree-size">{entry.type === "dir" ? "Folder" : formatSize(entry.size)}</span>
        <span className="tree-modified">{entry.mtime ? new Date(entry.mtime).toLocaleString() : ""}</span>
    </>;
}
