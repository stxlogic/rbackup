import { useEffect, useRef, useState } from "react";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { getTauriVersion } from "@tauri-apps/api/app";
import "./App.css";
import { loadProfiles, type Profile } from "./profiles";
import { isMissingRepository, pendingPasswordFile } from "./repositoryConnection";
import FolderIcon from "./FolderIcon";
import SnapshotSearch from "./SnapshotSearch";
import SnapshotBrowser, { type Entry, type SearchResult, type Snapshot } from "./SnapshotBrowser";
import SchedulePanel from "./SchedulePanel";
import OperationOutput from "./OperationOutput";
import RcloneSetup from "./RcloneSetup";
import RepositoryDialog from "./RepositoryDialog";
import SftpSetup from "./SftpSetup";
import S3Setup from "./S3Setup";
import { schedulerAction, type ScheduledRun } from "./scheduler";

type MountedSnapshot = { snapshot: string; path: string; repository: string };
type Result = { stdout: string; stderr: string; code: number; interruptedMaintenance?: string };
const repositoryTypes = {
    local: "Local",
    sftp: "SFTP",
    s3: "S3",
    rclone: "rclone",
    other: "Other backend",
} as const;
type RepositoryType = keyof typeof repositoryTypes;

function getRepositoryType(location: string): RepositoryType {
    const backend = /^([a-z][a-z0-9+.-]+):/.exec(location.trim())?.[1];
    if (!backend || backend === "local") return "local";
    if (backend === "sftp" || backend === "s3" || backend === "rclone") return backend;
    return "other";
}

/** Create a new repository profile with a random UUID and empty connection and backup settings. */
const blank = (): Profile => ({ id: crypto.randomUUID(), name: "My repository", repository: "", passwordFile: "", sources: "", excludes: "", tags: "" });
/** Load saved profiles. Return a blank profile if none exist or storage, JSON parsing, or validation fails. */
function load(): Profile[] {
    try {
        const profiles = loadProfiles(localStorage);
        return profiles.length ? profiles : [blank()];
    } catch {
        return [blank()];
    }
}
/** Split multiline source paths, excludes, or tags into trimmed, nonempty strings. */
const lines = (s: string) => s.split("\n").map(s => s.trim()).filter(Boolean);
/** Format a byte count using B, KB, MB, or GB with powers of 1024. */
const size = (n = 0) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;

const snapshotViews = [
    ["history", "Snapshots"],
    ["browser", "Snapshot browser"],
    ["find", "Snapshot find"],
] as const;
type SnapshotView = typeof snapshotViews[number][0];

type Theme = "system" | "light" | "dark";

/** Render the desktop workspace and own theme, profiles, connection, operation, snapshot, restore, and retention state. Browser mode previews the interface without executing restic. */
function App() {
    const [theme, setTheme] = useState<Theme>(() => {
        try {
            const saved = localStorage.getItem("restic-theme");
            return saved === "light" || saved === "dark" ? saved : "system";
        } catch { return "system"; }
    });
    useEffect(() => {
        const system = window.matchMedia("(prefers-color-scheme: dark)");
        const apply = () => { document.documentElement.dataset.theme = theme === "system" ? (system.matches ? "dark" : "light") : theme; };
        apply();
        try { localStorage.setItem("restic-theme", theme); } catch { /* Theme still works without storage. */ }
        system.addEventListener("change", apply);
        return () => system.removeEventListener("change", apply);
    }, [theme]);
    const [profiles, setProfiles] = useState<Profile[]>(load);
    const [active, setActive] = useState(() => {
        try {
            const saved = localStorage.getItem("restic-active-profile");
            return profiles.find(p => p.id === saved)?.id ?? profiles[0].id;
        } catch { return profiles[0].id; }
    });
    useEffect(() => {
        try { localStorage.setItem("restic-active-profile", active); } catch { /* Selection still works without storage. */ }
    }, [active]);
    const profile = profiles.find(p => p.id === active)!;
    const [password, setPassword] = useState("");
    const [tab, setTab] = useState(profile.repository ? "Overview" : "Repository");
    const settingsMenu = useRef<HTMLDetailsElement>(null);
    const mobileMenu = useRef<HTMLDialogElement>(null);
    const pageHeading = useRef<HTMLHeadingElement>(null);
    const repositorySettings = useRef<HTMLElement>(null);
    const repositoryName = useRef<HTMLInputElement>(null);
    const mainContent = useRef<HTMLDivElement>(null);
    const [menuOpen, setMenuOpen] = useState(false);
    useEffect(() => {
        const phone = window.matchMedia("(max-width: 720px)");
        const closeOnDesktop = () => { if (!phone.matches) mobileMenu.current?.close(); };
        phone.addEventListener("change", closeOnDesktop);
        return () => phone.removeEventListener("change", closeOnDesktop);
    }, []);
    function navigate(name: string, focusRepositoryName = false) {
        if (browseNavigationLocked) return;
        if (browsing && listing && !chosenMountPath) void invoke("cancel_restic").catch(() => {});
        if (snapshotView !== "find") setSnapshotView("history");
        setTab(name);
        if (name !== "Snapshots") setQuery("");
        focusPage(focusRepositoryName);
    }
    function focusPage(focusRepositoryName = false) {
        mobileMenu.current?.close();
        requestAnimationFrame(() => {
            const input = focusRepositoryName ? repositoryName.current : null;
            if (input) {
                input.focus({ preventScroll: true });
                input.select();
                repositorySettings.current?.scrollIntoView({ block: "start" });
                return;
            }
            pageHeading.current?.focus({ preventScroll: true });
            mainContent.current?.scrollTo({ top: 0 });
        });
    }
    const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
    const [connected, setConnected] = useState(false);
    const [selectedRepositoryType, setSelectedRepositoryType] = useState<RepositoryType>();
    const savedRepositoryType = getRepositoryType(profile.repository);
    const repositoryType = selectedRepositoryType ?? savedRepositoryType;
    const locationMatchesType = repositoryType === savedRepositoryType;
    const createDialog = useRef<HTMLDialogElement>(null);
    const removeDialog = useRef<HTMLDialogElement>(null);
    const deleteDialog = useRef<HTMLDialogElement>(null);
    const pruneDialog = useRef<HTMLDialogElement>(null);
    const [snapshotToDelete, setSnapshotToDelete] = useState<Snapshot | null>(null);
    const [pruneConfirmation, setPruneConfirmation] = useState("");
    const connectionPending = useRef(false);
    const stagedPassword = useRef<{ profileId: string; repository: string; password: string; path: string } | null>(null);
    const pendingPasswordKey = `restic-pending-password:${profile.id}`;
    const pendingFile = pendingPasswordFile(localStorage.getItem(pendingPasswordKey), profile.repository);
    const availablePassword = pendingFile || profile.passwordFile;
    const credentials = { password: "", passwordFile: profile.passwordFile, noPassword: profile.noPassword ?? false, managedPassword: profile.managedPassword ?? false };
    const [selected, setSelected] = useState("");
    const [snapshotView, setSnapshotView] = useState<SnapshotView>("history");
    const [mounted, setMounted] = useState<MountedSnapshot | null>(null);
    const [mountBusy, setMountBusy] = useState(false);
    const [listing, setListing] = useState(false);
    const [searching, setSearching] = useState(false);
    const searchActive = useRef(false);
    function updateSearching(active: boolean) {
        searchActive.current = active;
        setSearching(active);
    }
    const [query, setQuery] = useState("");
    const [busy, setBusy] = useState("");
    const [cancelling, setCancelling] = useState(false);
    const [cancelError, setCancelError] = useState("");
    const [feedbackTarget, setFeedbackTarget] = useState<{ tab: string; action: string }>();
    const [notice, setNotice] = useState("");
    const [noticeTone, setNoticeTone] = useState<"success" | "warning" | "error">("error");
    const [output, setOutput] = useState("");
    const [activity, setActivity] = useState<{ operation: string; time: string; result: string; tone: "success" | "warning" | "error" }[]>([]);
    const [dryRun, setDryRun] = useState(true);
    const [readData, setReadData] = useState(false);
    const [policy, setPolicy] = useState({ keepLast: 3, keepDaily: 7, keepWeekly: 4, keepMonthly: 6 });
    const [preview, setPreview] = useState("");
    const [confirmation, setConfirmation] = useState("");
    const [stats, setStats] = useState<{ total_size?: number; total_file_count?: number } | null>(null);
    const desktop = isTauri();
    const [resticVersion, setResticVersion] = useState("—");
    const [tauriVersion, setTauriVersion] = useState("—");
    useEffect(() => {
        if (!desktop) return;
        let current = true;
        void invoke<Result>("run_restic", {
            request: { operation: "version", repository: "", password: "", passwordFile: "" },
        }).then(result => {
            if (current) setResticVersion(result.code === 0
                ? result.stdout.match(/^restic\s+(\S+)/)?.[1] ?? "Unavailable"
                : "Unavailable");
        }).catch(() => { if (current) setResticVersion("Unavailable"); });
        void getTauriVersion()
            .then(version => { if (current) setTauriVersion(version); })
            .catch(() => { if (current) setTauriVersion("Unavailable"); });
        return () => { current = false; };
    }, [desktop]);

    const synchronizedProfiles = useRef(new Map<string, string>());
    const synchronization = useRef<Promise<void>>(Promise.resolve());
    const [scheduleSyncError, setScheduleSyncError] = useState("");
    /** Serialize profile snapshot updates so background backups use the latest saved settings. */
    function syncProfiles(current: Profile[]) {
        synchronization.current = synchronization.current.then(async () => {
            let failure = "";
            for (const item of current) {
                const serialized = JSON.stringify(item);
                if (synchronizedProfiles.current.get(item.id) === serialized) continue;
                try {
                    await schedulerAction("sync", item.id, item);
                    synchronizedProfiles.current.set(item.id, serialized);
                } catch (error) { failure = String(error); }
            }
            setScheduleSyncError(failure);
        });
        return synchronization.current;
    }
    useEffect(() => {
        if (!desktop) return;
        const timer = window.setTimeout(() => void syncProfiles(profiles), 500);
        return () => window.clearTimeout(timer);
    }, [profiles, desktop]);
    async function flushScheduleProfiles() {
        if (desktop) await syncProfiles(profiles);
    }
    function addProfile() {
        const next = blank();
        next.name = "New repository";
        for (let number = 2; profiles.some(item => item.name === next.name); number++) {
            next.name = `New repository ${number}`;
        }
        save([...profiles, next]);
        reset();
        setActive(next.id);
        navigate("Repository", true);
    }
    /** Remove the schedule and stop its service before deleting the local profile. */
    async function removeProfile() {
        setFeedbackTarget({ tab: "Repository", action: "repository" });
        setBusy("profile removal"); setNotice("");
        try {
            if (desktop) { await synchronization.current; await schedulerAction("remove", profile.id); }
            const next = profiles.filter(p => p.id !== active);
            const referenced = new Set(next.flatMap(item => [
                item.passwordFile,
                pendingPasswordFile(localStorage.getItem(`restic-pending-password:${item.id}`)),
            ]));
            const paths = [...new Set([
                profile.passwordFile,
                pendingPasswordFile(localStorage.getItem(pendingPasswordKey)),
            ])].filter(path => path && !referenced.has(path));
            save(next);
            reset();
            try {
                localStorage.removeItem(pendingPasswordKey);
                if (desktop && paths.length) await invoke("remove_password_files", { paths });
            } catch (error) {
                throw new Error(`Repository profile removed. ${String(error)}`);
            } finally {
                setActive(next[0].id);
            }
        } catch (error) {
            setFeedbackTarget({ tab: "Repository", action: "repository" });
            setNoticeTone("error");
            setNotice(String(error));
        } finally { setBusy(""); }
    }
    /** Update profile state and persist the supplied profiles in local storage. Storage errors propagate to the caller. */
    function save(next: Profile[]) { localStorage.setItem("restic-profiles", JSON.stringify(next)); setProfiles(next); }
    /** Clear the session password, loaded repository data, connection status, retention preview, output, and notice when switching profiles. Activity history remains session-wide. */
    function reset() { setFeedbackTarget(undefined); setSelectedRepositoryType(undefined); setPassword(""); setQuery(""); setSnapshots([]); setSelected(""); setSnapshotView("history"); setConnected(false); setPreview(""); setConfirmation(""); setStats(null); setOutput(""); setNotice(""); }
    async function browseRepository() {
        setListing(true);
        try {
            const folder = await invoke<string | null>("browse_repository");
            if (folder !== null) {
                setSelectedRepositoryType(undefined);
                if (folder !== profile.repository) update("repository", folder);
            }
        } catch (error) {
            setFeedbackTarget({ tab: "Repository", action: "browse" });
            setNoticeTone("error");
            setNotice(`Could not browse for a repository folder: ${String(error)}`);
        } finally { setListing(false); }
    }

    function updateRepositoryLocation(location: string) {
        if (getRepositoryType(location) !== "local") setSelectedRepositoryType(undefined);
        update("repository", location);
    }

    /** Persist one field and invalidate loaded data when the location changes. */
    function update<K extends keyof Profile>(key: K, value: Profile[K]) { save(profiles.map(p => p.id === active ? { ...p, [key]: value } : p)); if (key === "repository" || key === "passwordFile") { setFeedbackTarget(undefined); setConnected(false); setSnapshots([]); setSelected(""); setSnapshotView("history"); setStats(null); setPreview(""); } }
    function invokeRestic(operation: string, extra: Record<string, unknown> = {}, onMatches?: Channel<Entry[]>) {
        return invoke<Result>(onMatches ? "search_restic" : "run_restic", { onMatches, request: { repository: profile.repository, ...credentials, operation, maintenance: profile.maintenance, paths: lines(profile.sources), excludes: lines(profile.excludes), tags: lines(profile.tags), snapshot: selected, ...policy, confirmation, ...extra } });
    }
    /** Run and record one operation, reloading snapshots after a backup or prune. */
    async function run(operation: string, extra: Record<string, unknown> = {}, throwErrors = false) {
        if (busy || searchActive.current || listing || mountBusy) return null;
        const dryRun = extra.dryRun === true;
        const backupPreview = operation === "backup" && dryRun;
        const retentionPreview = operation === "forget" && dryRun;
        setFeedbackTarget({ tab, action: operation });
        const label = backupPreview ? "backup preview" : retentionPreview ? "retention preview" : operation;
        let reloadSnapshots = false;
        setCancelling(false); setCancelError("");
        setBusy(label); setNotice(""); setNoticeTone("error"); setOutput("");
        try {
            if (!desktop) throw new Error("Open the desktop app with npm run tauri dev to run restic. Browser mode only previews the interface.");
            const result = await invokeRestic(operation, extra);
            setOutput([result.stdout, result.stderr].filter(Boolean).join("\n"));
            const incomplete = operation === "backup" && result.code === 3 && !result.interruptedMaintenance;
            reloadSnapshots = (operation === "backup" && !dryRun && (result.code === 0 || incomplete || !!result.interruptedMaintenance))
                || (operation === "prune" && result.code === 0);
            const tone: typeof noticeTone = result.code === 0 ? "success" : incomplete || result.code === 130 || (operation === "snapshots" && result.code === 10) ? "warning" : "error";
            const outcome = result.interruptedMaintenance
                ? `Backup completed; maintenance ${result.code === 130 ? "cancelled" : `failed (exit ${result.code})`}`
                : incomplete ? "Some files skipped · Exit 3" : result.code === 130 ? "Cancelled" : `Exit ${result.code}`;
            setActivity(a => [{ operation: label, time: new Date().toLocaleString(), result: outcome, tone }, ...a].slice(0, 20));
            if (result.interruptedMaintenance) {
                setNoticeTone(tone);
                setNotice(`Backup completed. Automatic ${result.interruptedMaintenance} ${result.code === 130 ? "was cancelled" : `failed with exit ${result.code}`}. Open Logs.`);
                return null;
            }
            if (result.code === 130) {
                setNoticeTone("warning");
                setNotice(operation === "snapshots"
                    ? connected ? "Repository refresh cancelled." : "Repository connection cancelled."
                    : dryRun ? `${label} cancelled.`
                        : `${label} cancelled. Changes already made are not undone. Refresh repository data before continuing.`);
                if (dryRun) return null;
                setConnected(false); setSnapshots([]); setSelected(""); setSnapshotView("history"); setStats(null); setPreview("");
                return null;
            }
            if (incomplete) {
                setNoticeTone(tone);
                setNotice(backupPreview
                    ? "Backup preview finished with unreadable files skipped. No snapshot was created. Open Logs for the errors."
                    : "Backup continued with unreadable files skipped. Open Logs for the errors.");
                return null;
            }
            if (result.code !== 0) {
                setNoticeTone(tone);
                throw new Error(`restic ${label} exited with code ${result.code}. Open Logs for details.`);
            }
            setNoticeTone("success");
            if (operation !== "snapshots") setNotice(backupPreview ? "Backup preview completed. No snapshot was created."
                : retentionPreview ? "Retention preview ready. Open Logs to review it."
                    : operation === "backup" ? (profile.maintenance ? "Backup and automatic maintenance completed." : "Backup completed.")
                        : `${operation} completed successfully.`);
            return result;
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            const context = operation === "snapshots" ? (connected ? "Could not refresh repository. " : "Could not connect to repository. ") : "";
            setNotice(context + reason);
            if (throwErrors) throw error;
            return null;
        }
        finally {
            if (reloadSnapshots) {
                setBusy("snapshot reload"); setCancelling(false);
                setStats(null); setPreview("");
                try {
                    const result = await invokeRestic("snapshots");
                    if (result.code !== 0) throw new Error(result.stderr || `Snapshot reload exited with code ${result.code}.`);
                    loadSnapshotList(result.stdout);
                } catch (error) {
                    setConnected(false);
                    setNoticeTone(tone => tone === "success" ? "warning" : tone);
                    setNotice(message => `${message} Could not reload snapshots. Use Connect repository to retry.`);
                    setOutput(previous => [previous, `Snapshot reload: ${error instanceof Error ? error.message : String(error)}`].filter(Boolean).join("\n"));
                }
            }
            setBusy(""); setCancelling(false);
        }
    }
    /** Request cancellation of the current app-owned restic operation. */
    async function cancelOperation() {
        setCancelling(true); setCancelError("");
        try { await invoke("cancel_restic"); }
        catch (error) {
            setCancelling(false);
            setCancelError(error instanceof Error ? error.message : String(error));
        }
    }
    const refreshedScheduledRuns = useRef(new Map<string, string>());
    const scheduleRefresh = useRef({
        repositoryKey: "",
        idle: false,
        probe: () => invokeRestic("probe"),
    });
    const repositoryKey = JSON.stringify([profile.id, profile.repository]);
    scheduleRefresh.current = {
        repositoryKey,
        idle: connected && !busy && !listing && !mountBusy,
        probe: () => invokeRestic("probe"),
    };
    useEffect(() => {
        if (!desktop || !connected) return;
        let disposed = false;
        let polling = false;
        const isCurrent = () => !disposed && scheduleRefresh.current.repositoryKey === repositoryKey;
        const canRefresh = () => isCurrent() && scheduleRefresh.current.idle && !searchActive.current && !connectionPending.current;

        async function poll() {
            if (polling || !canRefresh()) return;
            polling = true;
            try {
                const run = await schedulerAction<ScheduledRun | null>("last_run", profile.id);
                if (!run || run.finished === null || !canRefresh()) return;
                const completion = JSON.stringify([run.started, run.finished, run.state]);
                if (refreshedScheduledRuns.current.get(repositoryKey) === completion) return;
                setBusy("scheduled snapshot refresh");
                try {
                    const result = await scheduleRefresh.current.probe();
                    if (result.code !== 0 || !isCurrent()) return;
                    const data = JSON.parse(result.stdout) as Snapshot[] | null;
                    if (data !== null && !Array.isArray(data)) return;
                    setSnapshotList(data, true);
                    setStats(null);
                    refreshedScheduledRuns.current.set(repositoryKey, completion);
                } finally {
                    setBusy("");
                }
            } catch { /* Retry transient scheduler or repository failures on the next poll. */ }
            finally { polling = false; }
        }
        void poll();
        const timer = window.setInterval(() => void poll(), 5000);
        return () => { disposed = true; window.clearInterval(timer); };
    }, [desktop, connected, profile.id, repositoryKey]);

    function loadSnapshotList(stdout: string) {
        setSnapshotList(JSON.parse(stdout) as Snapshot[] | null);
    }
    function setSnapshotList(data: Snapshot[] | null, keepMountedBrowser = false) {
        setSnapshots((data ?? []).sort((a, b) => Date.parse(b.time) - Date.parse(a.time)));
        setConnected(true);
        if (!keepMountedBrowser) { setSelected(""); setSnapshotView("history"); }
        setPreview("");
    }
    async function refresh(action: "test" | "reconnect" | "create" = "test", keepMountedBrowser = false) {
        if (busy || searching || connectionPending.current || !profile.repository.trim() || !locationMatchesType) return;
        connectionPending.current = true;
        setFeedbackTarget({ tab: "Repository", action: "repository" });
        setBusy("repository connection"); setCancelling(false); setCancelError(""); setNotice(""); setNoticeTone("error");
        const typed = action === "reconnect" ? "" : password;
        const noPassword = !typed && !availablePassword;
        let auth = { password: typed, passwordFile: typed ? "" : availablePassword, noPassword, managedPassword: !typed && (!!pendingFile || (profile.managedPassword ?? false)) };
        let initialized = false;
        try {
            if (!desktop) throw new Error("Open the desktop app to test the repository connection.");
            async function savePassword() {
                const staged = stagedPassword.current;
                if (staged && staged.profileId === profile.id && staged.repository === profile.repository && staged.password === typed) {
                    return staged.path;
                }
                const path = await invoke<string>("create_password_file", { profileId: crypto.randomUUID(), password: typed });
                stagedPassword.current = { profileId: profile.id, repository: profile.repository, password: typed, path };
                return path;
            }
            if (action === "create") {
                if (typed) {
                    const passwordFile = await savePassword();
                    localStorage.setItem(pendingPasswordKey, JSON.stringify({ repository: profile.repository, passwordFile }));
                    auth = { ...auth, password: "", passwordFile, managedPassword: true };
                }
                const result = await invokeRestic("init", auth);
                initialized = result.code === 0;
                if (!initialized) {
                    setOutput([result.stdout, result.stderr].filter(Boolean).join("\n"));
                    if (result.code === 130) throw new Error("Creation was interrupted. Connect again to see whether the repository was created.");
                    throw new Error(result.stderr || result.stdout || `Initialization failed (exit ${result.code}). Connect before retrying.`);
                }
            }
            const probe = await invokeRestic("probe", auth);
            setOutput([probe.stdout, probe.stderr].filter(Boolean).join("\n"));
            if (isMissingRepository(probe.code, `${probe.stdout}\n${probe.stderr}`) && action !== "create") {
                setConnected(false); setSnapshots([]); setStats(null); setPreview("");
                if (!keepMountedBrowser) { setSelected(""); setSnapshotView("history"); setTab("Repository"); }
                setNoticeTone("warning");
                setNotice(`No repository found at ${profile.repository}.`);
                if (action === "test") createDialog.current?.showModal();
                return;
            }
            if (probe.code !== 0) {
                if (probe.code === 12) throw new Error("The repository could not be opened with this password. Check the repository password and try again.");
                if (probe.code === 130) {
                    setNoticeTone("warning");
                    throw new Error("Repository connection cancelled.");
                }
                throw new Error(probe.stderr || probe.stdout || `Connection test exited with code ${probe.code}.`);
            }
            const data = JSON.parse(probe.stdout) as Snapshot[] | null;
            if (data !== null && !Array.isArray(data)) throw new Error("Could not read the repository’s snapshot list.");
            if (typed && action !== "create") auth = { ...auth, password: "", passwordFile: await savePassword(), managedPassword: true };
            const { passwordFile, managedPassword } = auth;
            if (passwordFile !== profile.passwordFile || noPassword !== (profile.noPassword ?? false)) {
                save(profiles.map(item => item.id === profile.id ? { ...item, passwordFile, noPassword, managedPassword } : item));
            }
            if (pendingPasswordFile(localStorage.getItem(pendingPasswordKey), profile.repository)) {
                localStorage.removeItem(pendingPasswordKey);
            }
            setSnapshotList(data, keepMountedBrowser);
            stagedPassword.current = null;
            setPassword("");
            setNoticeTone("success");
            setNotice(action === "create" ? "Repository created and connected." : typed && availablePassword ? "Repository connected. Saved password updated." : "Repository connected.");
        } catch (error) {
            if (action !== "test" || !typed) setConnected(false);
            if (action === "reconnect" && !keepMountedBrowser) setTab("Repository");
            const reason = error instanceof Error ? error.message : String(error);
            setNotice(initialized ? `Repository was created, but verification did not finish. Connect again. ${reason}` : reason);
        } finally {
            connectionPending.current = false;
            setBusy(""); setCancelling(false);
        }
    }
    async function deleteSnapshot(snapshot: Snapshot) {
        const label = snapshot.short_id || snapshot.id.slice(0, 8);
        const result = await run("delete snapshot", { operation: "forget_snapshot", snapshot: snapshot.id, confirmation: "FORGET" });
        if (!result) return;

        setSnapshots(current => current.filter(item => item.id !== snapshot.id));
        if (selected === snapshot.id) {
            setSelected("");
            setSnapshotView("history");
        }
        setStats(null);
        setPreview("");
        setConfirmation("");
        setNotice(`Snapshot ${label} deleted.`);
    }
    // Reconnect after the selected profile and its session credentials have been reset.
    useEffect(() => {
        if (!desktop || !profile.repository.trim()) return;
        const timer = window.setTimeout(() => {
            if (availablePassword || profile.noPassword) void refresh("reconnect", !!(snapshotView === "browser" && chosenMountPath));
            else if (!(snapshotView === "browser" && chosenMountPath)) {
                setFeedbackTarget({ tab: "Repository", action: "repository" });
                setTab("Repository");
                setNoticeTone("warning");
                setNotice("Enter the repository password if it has one, then connect.");
            }
        }, 0);
        return () => window.clearTimeout(timer);
    }, [active, desktop]);
    async function loadDirectory(snapshot: string, directory: string): Promise<Entry[]> {
        if (!desktop) throw new Error("Open the desktop app to browse snapshots.");
        setListing(true);
        try {
            if (mounted?.snapshot === snapshot && mounted.repository === profile.repository) {
                const entries = await invoke<Entry[]>("snapshot_mount_entries", { snapshot, directory });
                return entries.sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir") || a.path.localeCompare(b.path));
            }
            const result = await invoke<Result>("run_restic", {
                request: {
                    repository: profile.repository, ...credentials,
                    operation: "ls", snapshot, directory,
                }
            });
            if (result.code !== 0) throw new Error(result.stderr || `Folder listing failed (${result.code}).`);
            return result.stdout.split("\n").filter(Boolean).map(line => JSON.parse(line))
                .filter(node => node.struct_type === "node" && node.path !== directory)
                .sort((a: Entry, b: Entry) => Number(b.type === "dir") - Number(a.type === "dir") || a.path.localeCompare(b.path));
        } finally { setListing(false); }
    }
    async function mountAction(action: "start" | "stop", snapshot = selected) {
        if (mountBusy || searching || busy || listing) return;
        setFeedbackTarget({ tab, action: "mount" });
        setMountBusy(true); setNotice("");
        try {
            const info = await invoke<MountedSnapshot | null>("snapshot_mount", {
                action, request: action === "start" ? {
                    repository: profile.repository, ...credentials, operation: "ls", snapshot
                } : null,
            });
            setMounted(info); setNoticeTone("success");
            if (action === "start" && info && !browsing) openBrowser(info.snapshot);
            setNotice(action === "stop" ? "Snapshot unmounted." : "Snapshot mounted read-only. Copy its path to open it manually.");
        } catch (error) {
            setNoticeTone("error"); setNotice(String(error));
            // Refresh state in case a mount process exited during the operation.
            try { setMounted(await invoke("snapshot_mount", { action: "status", request: null })); } catch { /* Original error is already shown. */ }
        } finally { setMountBusy(false); }
    }
    useEffect(() => {
        if (!desktop) return;
        void invoke<MountedSnapshot | null>("snapshot_mount", { action: "status", request: null })
            .then(setMounted).catch(() => { /* Mounting is unavailable on some platforms. */ });
    }, [desktop]);
    const mountedHere = mounted?.repository === profile.repository ? mounted : undefined;
    const browseSnapshots = mountedHere && !snapshots.some(item => item.id === mountedHere.snapshot)
        ? [...snapshots, { id: mountedHere.snapshot, short_id: mountedHere.snapshot.slice(0, 8), hostname: "Read-only mount", time: "", paths: [] }]
        : snapshots;
    const chosen = browseSnapshots.find(item => item.id === selected);
    const finding = tab === "Snapshots" && snapshotView === "find";
    const browsing = tab === "Snapshots" && snapshotView === "browser" && !!chosen;
    const chosenMountPath = mountedHere?.snapshot === selected ? mountedHere.path : undefined;
    const browseNavigationLocked = tab === "Snapshots" && (busy === "restore" || (browsing && (!!busy || mountBusy)));
    async function searchSnapshot(snapshot: string, searchPattern: string, matchFullPath: boolean, literalSearch: boolean, preview: (entries: Entry[]) => void) {
        const matches = new Channel<Entry[]>(preview);
        const result = await invokeRestic("search_snapshot", { snapshot, searchPattern, matchFullPath, literalSearch }, matches);
        if (result.code === 130) return null;
        if (result.code !== 0) throw new Error(result.stderr || result.stdout || `Search failed (exit ${result.code}).`);
        return JSON.parse(result.stdout) as SearchResult;
    }
    async function restoreSnapshot(snapshot: string, restorePaths: string[], target: string) {
        return !!await run("restore", { snapshot, target, restorePaths }, true);
    }
    function switchSnapshotView(view: SnapshotView, focus = false) {
        if (view === snapshotView || busy || mountBusy || (searching && view === "browser")) return;
        if (browsing && listing && !chosenMountPath) void invoke("cancel_restic").catch(() => {});
        if (view === "browser" && !chosen && browseSnapshots[0]) {
            setSelected(browseSnapshots[0].id);
        }
        setSnapshotView(view);
        if (focus) document.getElementById(`snapshot-tab-${view}`)?.focus();
    }
    function openBrowser(snapshot: string) {
        setSelected(snapshot);
        setSnapshotView("browser");
        setTab("Snapshots");
        requestAnimationFrame(() => {
            document.getElementById("snapshot-tab-browser")?.focus();
            mainContent.current?.scrollTo({ top: 0 });
        });
    }
    const filtered = snapshots.filter(s => `${s.id} ${s.hostname} ${s.paths.join(" ")} ${s.tags?.join(" ")}`.toLowerCase().includes(query.toLowerCase()));
    const policyKey = JSON.stringify([active, profile.repository, policy]);
    const progressText = busy === "repository connection"
        ? cancelling ? (connected ? "Cancelling repository refresh…" : "Cancelling repository connection…")
            : connected ? "Refreshing repository…" : "Connecting to repository…"
        : cancelling ? `Cancelling ${busy}… Waiting for restic to stop.`
            : busy === "snapshot reload" ? "Reloading snapshots…"
                : `Running ${busy}… Keep the app open until it finishes.`;
    const statusClass = `status${busy || notice ? " visible" : ""} status-${busy ? "progress" : noticeTone}`;
    const statusMessage = busy ? progressText : notice;
    function actionFeedback(...actions: string[]) {
        if (busy === "scheduled snapshot refresh" || (!busy && !notice) || feedbackTarget?.tab !== tab || !actions.includes(feedbackTarget.action)) return null;
        const canCancel = !!busy && busy !== "profile removal";
        return <div className={`${statusClass} action-feedback`}>
            <span role="status">{statusMessage}</span>
            {canCancel && <a className="action-cancel" href="#" aria-disabled={cancelling || undefined} onClick={event => {
                event.preventDefault();
                if (!cancelling) void cancelOperation();
            }}>{cancelling ? "Cancelling…" : "Cancel"}</a>}
            {canCancel && cancelError && <div role="alert" className="result-error">{cancelError}</div>}
        </div>;
    }
    useEffect(() => {
        function dismissSettings(event: Event) {
            const menu = settingsMenu.current;
            if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
        }
        document.addEventListener("pointerdown", dismissSettings);
        document.addEventListener("focusin", dismissSettings);
        return () => {
            document.removeEventListener("pointerdown", dismissSettings);
            document.removeEventListener("focusin", dismissSettings);
        };
    }, []);
    function closeSettings() {
        const menu = settingsMenu.current;
        if (!menu) return;
        menu.open = false;
        menu.querySelector("summary")?.focus();
    }
    const sidebarContents = <>
        <div className="brand"><img className="brand-mark" src="/rbackup.svg" alt="" width="40" height="40" /><div>rbackup<span>Backup Manager for Restic</span></div></div>
        <div className="nav-label">WORKSPACE</div>
        <nav aria-label="Main navigation">{["Overview", "Repository", "Backup", "Snapshots", "Maintenance", "Logs"].map((name, i) => <button key={name} className={tab === name ? "nav-item active" : "nav-item"} disabled={browseNavigationLocked} onClick={() => navigate(name)} aria-current={tab === name ? "page" : undefined}><span aria-hidden="true">{["◫", "▣", "↑", "◷", "⚙", "≡"][i]}</span>{name}</button>)}</nav>
        {searching && (tab !== "Snapshots" || snapshotView !== "find") && <button type="button" className="text-button background-search"
            onClick={() => { setTab("Snapshots"); setSnapshotView("find"); focusPage(); }}>Search running · View results</button>}
        <div className="sidebar-bottom">
            <div>Restic {resticVersion}</div>
            <div>Tauri {tauriVersion}</div>
        </div>
    </>;
    return <div className="app-shell">
        <aside className="sidebar desktop-sidebar">{sidebarContents}</aside>
        <dialog ref={mobileMenu} id="mobile-navigation" className="mobile-menu" aria-label="Main navigation"
            onClose={() => setMenuOpen(false)} onClick={event => { if (event.target === event.currentTarget) mobileMenu.current?.close(); }}>
            <aside className="sidebar mobile-sidebar">
                <div className="mobile-menu-heading"><span>Navigation</span><button aria-label="Close navigation" onClick={() => mobileMenu.current?.close()}>✕</button></div>
                {sidebarContents}
            </aside>
        </dialog>
        <main>
            <header>
                <div className="header-navigation">
                    <button className="menu-toggle" aria-label="Open navigation" aria-haspopup="dialog" aria-controls="mobile-navigation" aria-expanded={menuOpen}
                        onClick={() => { mobileMenu.current?.showModal(); setMenuOpen(true); }}>
                        <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                            <path d="M4 6h16M4 12h16M4 18h16" />
                        </svg>
                    </button>
                    <div className={tab === "Snapshots" ? "breadcrumb snapshot-breadcrumb" : "breadcrumb"} role="navigation" aria-label="Breadcrumb">
                        Workspace <span aria-hidden="true">/</span>{" "}
                        {tab === "Snapshots" && snapshotView !== "history" ? <>
                            <button type="button" disabled={!!busy || mountBusy} onClick={() => switchSnapshotView("history", true)}>Snapshots</button>{" "}
                            <span aria-hidden="true">/</span>{" "}<strong aria-current="page">{snapshotView === "find" ? "Find" : "Browse"}</strong></>
                            : <strong aria-current="page">{tab}</strong>}
                    </div>
                </div>
                <div className="header-controls">
                    <div className="header-repository">
                        <label htmlFor="active-repository">Repository</label>
                        <select id="active-repository" disabled={!!busy || listing || searching || mountBusy} value={active}
                            onChange={event => { reset(); setActive(event.target.value); }}>
                            {profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                        </select>
                        <button className="primary" type="button" disabled={!!busy || listing || searching || mountBusy} onClick={addProfile}>+ New repository</button>
                        <span role="status" className={`profile-connection result-${busy === "repository connection" ? "progress" : connected ? "success" : "warning"}`}>
                            {busy === "repository connection" ? "Connecting…" : connected ? "Connected" : "Not connected"}
                        </span>
                    </div>
                    <details className="header-settings" ref={settingsMenu}
                        onKeyDown={event => {
                            if (event.key === "Escape" && event.currentTarget.open) {
                                event.preventDefault();
                                closeSettings();
                            }
                        }}>
                        <summary aria-label="Settings" title="Settings">
                            <svg viewBox="0 0 24 24" aria-hidden="true">
                                <path d="M10 3h4l.6 2.5 2 .9 2.3-1.1 2 3.4-1.8 1.8v2.2l1.8 1.8-2 3.4-2.3-1.1-2 .9L14 21h-4l-.6-2.5-2-.9-2.3 1.1-2-3.4 1.8-1.8v-2.2L3.1 9.5l2-3.4 2.3 1.1 2-.9L10 3Z" />
                                <circle cx="12" cy="12" r="3" />
                            </svg>
                        </summary>
                        <div className="settings-dropdown">
                            <div className="settings-group-label">Theme</div>
                            {(["system", "light", "dark"] as const).map(option => <button key={option} type="button" aria-pressed={theme === option}
                                onClick={() => { setTheme(option); closeSettings(); }}>
                                {option}<span aria-hidden="true">{theme === option ? "✓" : ""}</span>
                            </button>)}
                        </div>
                    </details>
                </div>
            </header>
            <div className={`main-content${tab === "Snapshots" ? (snapshotView === "browser" ? " snapshot-browser-view" : " snapshot-history-view") : ""}`} ref={mainContent} role="region" aria-label="Workspace content" tabIndex={0}>
            <div className="page-heading"><div>
                {/* <div className="eyebrow">YOUR DATA, PROTECTED</div> */}
                <h1 ref={pageHeading} tabIndex={-1}>{browsing ? "Browse snapshot" : finding ? "Search Snapshots" : tab === "Overview" ? "Backup overview" : tab}</h1>
                <p>{browsing ? "Expand folders and check the files or folders to recover. Selecting a folder includes its contents." : finding ? "Find files and folders by name or path across your snapshots." : ({ Overview: "A clear view of your backups, from source to recovery.", Repository: "Connect to an existing repository or create an encrypted one.", Backup: "Choose what matters. Keep a recoverable copy.", Snapshots: "Explore your history and bring your files back.", Maintenance: "Check integrity and manage your retention policy.", Logs: "Review command output and recent runs." } as Record<string, string>)[tab]}</p>
            </div></div>
            {!desktop && <div className="banner">Interface preview · Run the Tauri desktop app to connect to restic.</div>}
            <div className="profile-bar" hidden>
                <div className="repository-path"><span>Repository path</span><code>{profile.repository || "No location configured"}</code></div>
            </div>
            {scheduleSyncError && <p role="alert" className="result-error">Schedule synchronization: {scheduleSyncError}</p>}
            <RepositoryDialog dialogRef={createDialog} title="Create repository?"
                confirmLabel={password || availablePassword ? "Create repository" : "Create without a password"}
                onConfirm={() => void refresh("create")}>
                <p>No repository exists at <code>{profile.repository}</code>.</p>
                {!password && !availablePassword && <p>Anyone with access to the repository storage can read its contents if it has no password.</p>}
            </RepositoryDialog>
            <RepositoryDialog dialogRef={removeDialog} title="Remove repository?"
                confirmLabel="Remove repository" destructive onConfirm={() => void removeProfile()}>
                <p>Remove <strong>{profile.name}</strong> from rbackup? Repository data will not be removed.</p>
            </RepositoryDialog>
            <RepositoryDialog dialogRef={deleteDialog} title="Delete snapshot?"
                confirmLabel="Delete snapshot" destructive onConfirm={() => { if (snapshotToDelete) void deleteSnapshot(snapshotToDelete); }}>
                {snapshotToDelete && <p>Permanently delete snapshot <code>{snapshotToDelete.short_id || snapshotToDelete.id.slice(0, 8)}</code> from {snapshotToDelete.hostname}, created {new Date(snapshotToDelete.time).toLocaleString()}? This recovery point cannot be restored after deletion.</p>}
            </RepositoryDialog>
            <RepositoryDialog dialogRef={pruneDialog} title="Prune repository?"
                confirmLabel="Prune repository" destructive confirmDisabled={pruneConfirmation !== "PRUNE"}
                onConfirm={() => void run("prune", { confirmation: pruneConfirmation })}>
                <p>Pruning permanently removes unused data from the repository.</p>
                <label>Type PRUNE to confirm<input value={pruneConfirmation} onChange={event => setPruneConfirmation(event.target.value)} autoComplete="off" /></label>
            </RepositoryDialog>
            <fieldset hidden={tab === "Snapshots"} disabled={!!busy || listing || mountBusy || (searching && tab === "Repository")} className="workspace">
                {tab === "Overview" && <>
                    <div className="metrics"><button type="button" className="snapshot-metric" onClick={() => navigate("Snapshots")}><span>AVAILABLE SNAPSHOTS</span><strong>{connected ? snapshots.length : "—"}</strong><small>{connected ? "In this repository" : "Connect to load snapshots"}</small></button><article><span>LATEST BACKUP</span><strong className="date-value">{snapshots.length ? new Date([...snapshots].sort((a, b) => b.time.localeCompare(a.time))[0].time).toLocaleDateString() : "—"}</strong><small>{snapshots.length ? "Most recent snapshot" : "No snapshot loaded"}</small></article><article><span>RESTORE SIZE</span><strong>{stats ? size(stats.total_size) : "—"}</strong><small>{stats ? `${stats.total_file_count ?? 0} files (all snapshots)` : "Load statistics below"}</small></article></div>
                    <div className="columns"><section className="card"><div className="card-heading"><h2>Your backup workflow</h2><span className="badge">RESTIC POWERED</span></div>{[["01", "Connect a repository", "Set your storage location and unlock credentials.", "Repository"], ["02", "Create a snapshot", "Back up files with tags and exclusion patterns.", "Backup"], ["03", "Test your recovery", "Browse snapshots and restore into a new folder.", "Snapshots"]].map(([n, title, description, destination]) => <button className="workflow" key={n} onClick={() => navigate(destination)}><span className="step">{n}</span><div><strong>{title}</strong><p>{description}</p></div><span>→</span></button>)}</section><section className="card"><h2>Repository health</h2><p>Check the repository structure regularly, and run a full data check when you need deeper verification.</p><button disabled={searching} onClick={() => void run("check")}>Run integrity check</button><button disabled={searching} onClick={async () => { const r = await run("stats"); if (r) { try { setStats(JSON.parse(r.stdout)); } catch { setNoticeTone("error"); setNotice("Could not parse repository statistics."); } } }}>Load statistics</button>{actionFeedback("check", "stats")}<div className="tip">Keep your repository password somewhere safe. A backup is useful only if you can restore it.</div></section></div>
                </>}
                {tab === "Repository" && <section ref={repositorySettings} className="card form-card"><h2>Repository settings</h2><p>Repository settings save automatically on this device.</p>{repositoryType === "sftp" && <p className="banner">SFTP uses SSH authentication separately from the repository encryption password. Configure an SSH key or agent and verify the server’s host key outside the app. Connections run without password or host-trust prompts.</p>}<label>Repository name<input ref={repositoryName} value={profile.name} onChange={e => update("name", e.target.value)} /></label>
                <label className="repository-type">Repository type
                    <select value={repositoryType} onChange={e => setSelectedRepositoryType(e.target.value as RepositoryType)}>
                        {Object.entries(repositoryTypes).map(([type, label]) => <option key={type} value={type}>{label}</option>)}
                    </select>
                </label>
                {repositoryType === "sftp" && <SftpSetup key={profile.id} useLocation={updateRepositoryLocation} />}
                {repositoryType === "rclone" && <RcloneSetup key={profile.id} useLocation={updateRepositoryLocation} />}
                {repositoryType === "s3" && <S3Setup key={profile.id} useLocation={updateRepositoryLocation} />}
                <div className="repository-location">
                    <label>Repository location<input placeholder={repositoryType === "local" ? "/mnt/backups/restic" : "Enter a restic backend URL"} value={profile.repository} onChange={e => updateRepositoryLocation(e.target.value)} spellCheck={false} /></label>
                    {desktop && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) && <button type="button" aria-label="Browse for a repository folder" onClick={() => void browseRepository()}>Browse</button>}
                </div>
                {actionFeedback("browse")}
                {!!profile.repository.trim() && !locationMatchesType && <p>Enter a repository location that matches the selected type.</p>}
                <label>Repository password<input className="repository-password" type="password" autoComplete="off" placeholder={availablePassword ? "••••••••" : undefined} value={password} onChange={e => { setPassword(e.target.value); setFeedbackTarget(undefined); setPreview(""); }} /></label>
                <p>{availablePassword ? "Your saved password is used when this field is blank." : "Leave blank for a repository without a password."}</p>
                <p>Use an absolute local path or a Restic backend URL. Remote storage credentials are inherited from the app’s environment.</p>
                <div className="actions"><button className="primary" disabled={!locationMatchesType || !profile.repository.trim()} onClick={() => void refresh()}>Connect repository</button>
                    {profiles.length > 1 && <button className="danger" onClick={() => removeDialog.current?.showModal()}>Remove repository</button>}</div>{actionFeedback("repository")}</section>}
                {tab === "Backup" && <section className="card form-card"><h2>Create a backup</h2><label>Source paths · one absolute path per line<textarea rows={5} placeholder={"/home/you/Documents\n/home/you/Pictures"} value={profile.sources} onChange={e => update("sources", e.target.value)} /></label><div className="form-grid"><label>Exclude patterns · one per line<textarea rows={4} placeholder={"*.tmp\n**/node_modules"} value={profile.excludes} onChange={e => update("excludes", e.target.value)} /></label><label>Tags · one per line<textarea rows={4} placeholder={"documents\nmanual"} value={profile.tags} onChange={e => update("tags", e.target.value)} /></label></div><label className="checkbox"><input type="checkbox" role="switch" checked={dryRun} onChange={e => setDryRun(e.target.checked)} /> Dry run · preview without creating a snapshot</label><div className="actions"><button className="primary" disabled={searching} onClick={() => void run("backup", { dryRun })}>{dryRun ? "Preview backup" : "Back up now"} ↑</button></div>{actionFeedback("backup")}<p>Sources must exist on this computer. Snapshots reload automatically after a backup.</p></section>}
                {tab === "Maintenance" && <><section className="card form-card"><h2>Automatic maintenance</h2>
                    <label className="checkbox"><input type="checkbox" role="switch" checked={!!profile.maintenance} onChange={e => update("maintenance", e.target.checked ? { ...policy, readData: false } : undefined)} />After each successful backup: check integrity, apply retention, then prune</label>
                    <p>Applies to manual and scheduled backups. Dry runs and unsuccessful backups skip maintenance. A failed step stops the remaining steps. Settings save automatically for this repository.</p>
                    {profile.maintenance && <>
                        <label className="checkbox"><input type="checkbox" role="switch" checked={profile.maintenance.readData} onChange={e => update("maintenance", { ...profile.maintenance!, readData: e.target.checked })} />Read all backup data during the integrity check</label>
                        <div className="retention-grid">{(["keepLast", "keepDaily", "keepWeekly", "keepMonthly"] as const).map((key, i) => <label key={key}>{["Keep last", "Daily", "Weekly", "Monthly"][i]}<input type="number" min="0" max="10000" value={profile.maintenance![key]} onChange={e => update("maintenance", { ...profile.maintenance!, [key]: Math.max(0, Math.min(10000, Math.trunc(Number(e.target.value)))) })} /></label>)}</div>
                        <p className="result-warning">Automatic retention deletes snapshots outside this policy; pruning reclaims their unused storage. Keep at least one retention count above zero.</p>
                    </>}
                </section><section className="card form-card"><h2>Verify repository</h2><p>Structural checks validate repository metadata. Reading all data also validates stored pack contents and can take much longer.</p><label className="checkbox"><input type="checkbox" role="switch" checked={readData} onChange={e => setReadData(e.target.checked)} /> Read and verify all stored data</label><button disabled={searching} onClick={() => void run("check", { readData })}>Run integrity check</button>{actionFeedback("check")}</section><section className="card form-card"><h2>Snapshot retention</h2><p>Keep recovery points per host and source-path group. Preview the policy before removing any snapshots.</p><div className="retention-grid">{(Object.keys(policy) as (keyof typeof policy)[]).map((k, i) => <label key={k}>{["Keep last", "Daily", "Weekly", "Monthly"][i]}<input type="number" min="0" max="10000" value={policy[k]} onChange={e => { setPolicy({ ...policy, [k]: Math.max(0, Math.min(10000, Math.trunc(Number(e.target.value)))) }); setPreview(""); }} /></label>)}</div><div className="actions"><button disabled={searching} onClick={async () => { const r = await run("forget", { dryRun: true }); setPreview(r ? policyKey : ""); setConfirmation(""); }}>Preview retention</button><label>Type FORGET to confirm<input value={confirmation} onChange={e => setConfirmation(e.target.value)} autoComplete="off" /></label><button className="danger" disabled={searching || preview !== policyKey || confirmation !== "FORGET"} onClick={async () => { const r = await run("forget"); setPreview(""); setConfirmation(""); if (r) { setSnapshots([]); setSelected(""); setSnapshotView("history"); setStats(null); setConnected(false); } }}>Apply retention</button></div>{actionFeedback("forget")}</section><section className="card form-card"><h2>Reclaim unused storage</h2><p>Prune permanently removes data no longer referenced by snapshots. Run after reviewing and applying retention.</p><button className="danger" disabled={searching} onClick={() => { setPruneConfirmation(""); pruneDialog.current?.showModal(); }}>Prune repository</button>{actionFeedback("prune")}</section></>}
            </fieldset>
            {tab === "Logs" && <>
                <section className="card output-card"><h2>Operation output</h2>
                    <OperationOutput output={output} empty="Command output will appear here when an operation finishes." />
                </section>
                {activity.length > 0 && <section className="card"><h2>Recent operations</h2>
                    {activity.map((a, i) => <div className="activity" key={i}><span>{a.time} · {a.operation}</span><span className={`result-${a.tone}`}>{a.result}</span></div>)}
                </section>}
            </>}
            {(tab === "Backup" || tab === "Logs") && <SchedulePanel key={profile.id} profile={profile} busy={!!busy} beforeSave={flushScheduleProfiles} showLogs={tab === "Logs"} openLogs={() => navigate("Logs")} />}
            <section className="snapshot-workspace" hidden={tab !== "Snapshots"}>
                <div className="snapshot-tabs" role="tablist" aria-label="Snapshot views">
                    {snapshotViews.map(([view, label], index) => <button key={view} type="button" role="tab"
                        id={`snapshot-tab-${view}`} aria-controls={`snapshot-panel-${view}`} aria-selected={snapshotView === view}
                        tabIndex={snapshotView === view ? 0 : -1} aria-disabled={snapshotView !== view && (!!busy || mountBusy || (searching && view === "browser")) || undefined}
                        onClick={() => switchSnapshotView(view)}
                        onKeyDown={event => {
                            const count = snapshotViews.length;
                            const next = ({ ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 } as Record<string, number>)[event.key];
                            if (next === undefined) return;
                            event.preventDefault();
                            switchSnapshotView(snapshotViews[searching && snapshotViews[next][0] === "browser" ? (event.key === "ArrowRight" ? 2 : 0) : next][0], true);
                        }}>{label}</button>)}
                </div>
                <div id="snapshot-panel-history" role="tabpanel" aria-labelledby="snapshot-tab-history"
                    className="card snapshot-panel snapshot-panel-history" hidden={snapshotView !== "history"}>
                    <fieldset disabled={!!busy || listing || mountBusy} className="workspace snapshot-history">
                        <div className="card-heading">
                            <h2>Snapshot history <span className="count">{snapshots.length}</span></h2>
                            <div className="snapshot-actions snapshot-filter">
                                <input aria-label="Filter snapshots" placeholder="Filter by host, path, tag or ID…" value={query} onChange={e => setQuery(e.target.value)} />
                            </div>
                        </div>
                        {actionFeedback("delete snapshot", "restore")}
                        {noticeTone === "error" && actionFeedback("mount")}
                        {!filtered.length ? <div className="empty">{connected ? "No matching snapshots. Create a backup to get started." : "Connect to your repository to load its snapshots."}</div> :
                            <div className="table-scroll snapshot-history-list" role="region" aria-label="Snapshot history" tabIndex={0}>
                                <table>
                                    <thead><tr><th>Snapshot</th><th>Created</th><th>Host / sources</th><th>Tags</th><th>Actions</th></tr></thead>
                                    <tbody>{filtered.map(snapshot => {
                                        const label = snapshot.short_id || snapshot.id.slice(0, 8);
                                        const isMounted = mounted?.repository === profile.repository && mounted.snapshot === snapshot.id;
                                        return <tr key={snapshot.id} className={`snapshot-history-row${selected === snapshot.id ? " selected" : ""}`}
                                            onClick={event => {
                                                if (!busy && !listing && !mountBusy && !(event.target as Element).closest("button")) {
                                                    setSelected(snapshot.id);
                                                }
                                            }}>
                                            <td><button type="button" className="snapshot-select" aria-label={`Select snapshot ${label}`}
                                                aria-pressed={selected === snapshot.id} onClick={() => setSelected(snapshot.id)}><code>{label}</code></button></td>
                                            <td>{new Date(snapshot.time).toLocaleString()}</td>
                                            <td>{snapshot.hostname}<small>{snapshot.paths.join(", ")}</small></td>
                                            <td>{snapshot.tags?.join(", ") || "—"}</td>
                                            <td><div className="snapshot-actions">
                                                <button type="button" title="Browse / restore" aria-label={`Browse or restore snapshot ${label}`} disabled={searching} onClick={() => openBrowser(snapshot.id)}>
                                                    <FolderIcon />
                                                </button>
                                                <button type="button" title={isMounted ? "Snapshot mounted" : "Mount snapshot"} aria-label={isMounted ? `Snapshot ${label} is mounted` : `Mount snapshot ${label}`} disabled={searching || !connected || isMounted} onClick={() => void mountAction("start", snapshot.id)}>
                                                    <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="14" width="18" height="7" rx="2" /><path d="M12 11V3m-4 4 4-4 4 4M16 17.5h2" /></svg>
                                                </button>
                                                <button type="button" className="danger" title="Delete snapshot" aria-label={`Delete snapshot ${label}`} disabled={searching || !connected || mounted?.repository === profile.repository} onClick={() => { setSnapshotToDelete(snapshot); deleteDialog.current?.showModal(); }}>
                                                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7" /></svg>
                                                </button>
                                            </div></td>
                                        </tr>;
                                    })}</tbody>
                                </table>
                            </div>}
                    </fieldset>
                </div>
                <div id="snapshot-panel-browser" role="tabpanel" aria-labelledby="snapshot-tab-browser"
                    className="card snapshot-panel snapshot-panel-browser" hidden={snapshotView !== "browser"}>
                    {!chosen && <p className="empty">{connected ? "No snapshots to browse." : "Connect to a repository to browse snapshots."}</p>}
                    {browsing && chosen && <SnapshotBrowser
                        key={JSON.stringify([active, chosen.id, chosenMountPath])} snapshot={chosen}
                        snapshotPicker={<label className="dropdown">Snapshot<select value={chosen.id} disabled={!!busy || listing || searching || mountBusy}
                            onChange={event => setSelected(event.target.value)}>
                            {browseSnapshots.map(item => <option key={item.id} value={item.id}>
                                {item.short_id || item.id.slice(0, 8)} · {item.hostname}{item.time ? ` · ${new Date(item.time).toLocaleString()}` : ""}
                            </option>)}
                        </select></label>}
                        loadDirectory={loadDirectory} busy={!!busy} mountBusy={mountBusy}
                        mountFeedback={actionFeedback("mount")} mountedPath={chosenMountPath} unmount={chosenMountPath ? () => void mountAction("stop") : undefined}
                        mount={() => void mountAction("start", chosen.id)} cancel={cancelOperation} cancelling={cancelling} cancelError={cancelError}
                        restore={(paths, destination) => restoreSnapshot(chosen.id, paths, destination)} />}
                </div>
                <div id="snapshot-panel-find" role="tabpanel" aria-labelledby="snapshot-tab-find"
                    className="card snapshot-panel snapshot-panel-find" hidden={snapshotView !== "find"}>
                    {connected ? <SnapshotSearch key={`${profile.id}:${profile.repository}`} snapshots={snapshots}
                        disabled={!!busy || listing || mountBusy} setSearching={updateSearching}
                        cancel={() => invoke<boolean>("cancel_restic", { searchOnly: true })}
                        search={searchSnapshot} restore={restoreSnapshot}
                        cancelRestore={cancelOperation} cancellingRestore={cancelling} restoreCancelError={cancelError} />
                        : <p className="empty">Connect to a repository to search snapshots.</p>}
                </div>
            </section>
            {/* <footer>rbackup · Backup Manager for Restic <span>Local control · Encrypted storage · Verified recovery</span></footer> */}
            </div>

        </main>
    </div>;
}
export default App;
