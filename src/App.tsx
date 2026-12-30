import WindowTitlebar from "./WindowTitlebar";
import { backupOutcomes, backupOverdue, type BackupHistory } from "./backupHistory";
import { useEffect, useId, useRef, useState } from "react";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { getTauriVersion } from "@tauri-apps/api/app";
import { version as appVersion } from "../package.json";
import "./App.css";
import type { Profile } from "./profiles";
import { settings, flushConfiguration, persistProfiles, autosave, retryConfiguration, onStorageError } from "./configuration";
import { isMissingRepository, pendingPasswordFile } from "./repositoryConnection";
import { CheckMenu, type HealthCheck } from "./HealthStatus";
import SnapshotSearch from "./SnapshotSearch";
import SnapshotBrowser, { type Entry, type SearchResult, type Snapshot } from "./SnapshotBrowser";
import SchedulePanel from "./SchedulePanel";
import OperationOutput from "./OperationOutput";
import { retentionSummary } from "./formatOperationOutput";
import RcloneSetup from "./RcloneSetup";
import RepositoryDialog from "./RepositoryDialog";
import SftpSetup from "./SftpSetup";
import S3Setup from "./S3Setup";
import RepairPanel from "./RepairPanel";
import ThemedSelect from "./ThemedSelect";
import { backupSteps, formatBackupStepTime, type BackupStep, lastSuccess, scheduledFailure, schedulerAction, type RunSummary } from "./scheduler";

type MountedSnapshot = { snapshot: string; path: string; repository: string };
type Result = { stdout: string; stderr: string; code: number; interruptedMaintenance?: string; repositoryId?: string };
type RepositoryHealth = {
    repository: HealthCheck | null;
    attempt: HealthCheck | null;
    stats?: { time: number; total_size: number; total_file_count: number } | null;
};

const repositoryCheckLabels: Record<HealthCheck["status"], string> = {
    structureVerified: "Repository structure check passed",
    dataVerified: "Full repository data check passed",
    issuesFound: "Repository integrity issues found",
    checkIncomplete: "Repository check incomplete",
};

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
/** Split multiline source paths, excludes, or tags into trimmed, nonempty strings. */
const lines = (s: string) => s.split("\n").map(s => s.trim()).filter(Boolean);
/** Format a byte count using B, KB, MB, or GB with powers of 1024. */
const size = (n = 0) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;

const backupViews = [
    ["backup", "Backup"],
    ["schedule", "Backup Schedule"],
] as const;

const maintenanceViews = [
    ["manual", "Manual"],
    ["automatic", "Automatic"],
    ["repair", "Repair and recovery"],
] as const;

function WorkspaceTabs<T extends string>({ name, views, selected, onSelect, busy }: {
    name: string;
    views: readonly (readonly [T, string])[];
    selected: T;
    onSelect: (view: T) => void;
    busy: boolean;
}) {
    const prefix = name.toLowerCase();
    const count = views.length;
    return <div className="workspace-tabs settings-tabs" role="tablist" aria-label={name + " views"}>
        {views.map(([view, label], index) => <button key={view} type="button" role="tab"
            id={`${prefix}-tab-${view}`} aria-controls={`${prefix}-panel-${view}`} aria-selected={selected === view}
            tabIndex={selected === view ? 0 : -1} aria-disabled={busy && selected !== view || undefined}
            onClick={() => { if (!busy) onSelect(view); }}
            onKeyDown={event => {
                const next = ({ ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count,
                    Home: 0, End: count - 1 } as Record<string, number>)[event.key];
                if (next === undefined) return;
                event.preventDefault();
                if (busy) return;
                const [nextView] = views[next];
                onSelect(nextView);
                document.getElementById(`${prefix}-tab-${nextView}`)?.focus();
            }}>{label}</button>)}
    </div>;
}

const retentionFields = [
    ["keepLast", "Keep last"], ["keepDaily", "Daily"], ["keepWeekly", "Weekly"], ["keepMonthly", "Monthly"],
] as const;

const snapshotViews = [
    ["history", "Snapshots"],
    ["browser", "Browser"],
    ["find", "Find"],
] as const;
type SnapshotView = typeof snapshotViews[number][0];

const themes = { system: "System", light: "Light", dark: "Dark", charcoal: "Slate" } as const;
type Theme = keyof typeof themes;

function ThemePicker({ theme, onChange }: { theme: Theme; onChange: (value: Theme) => void }) {
    const menuId = useId();
    const trigger = useRef<HTMLButtonElement>(null);
    const menu = useRef<HTMLDivElement>(null);

    return <div className="theme-picker">
        <button ref={trigger} className="theme-trigger" type="button" aria-label="Theme" title={`Theme: ${themes[theme]}`}
            aria-haspopup="menu" popoverTarget={menuId}
            onKeyDown={event => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    menu.current?.showPopover();
                }
            }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                <path d="M10 2h4l.5 2.4 1.8.8 2.1-1.3 2.8 2.8-1.3 2.1.7 1.7 2.4.5v4l-2.4.5-.7 1.7 1.3 2.1-2.8 2.8-2.1-1.3-1.8.8L14 24h-4l-.5-2.4-1.8-.8-2.1 1.3-2.8-2.8 1.3-2.1-.7-1.7L1 15v-4l2.4-.5.7-1.7-1.3-2.1 2.8-2.8 2.1 1.3 1.8-.8Z" transform="translate(0 -1)" />
                <circle cx="12" cy="12" r="3.5" />
            </svg>
        </button>
        <div ref={menu} id={menuId} className="theme-menu" popover="auto" role="menu" aria-label="Theme"
            onToggle={event => {
                const panel = event.currentTarget;
                if (!panel.matches(":popover-open") || !trigger.current) return;
                const rect = trigger.current.getBoundingClientRect();
                panel.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
                panel.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - panel.offsetHeight - 8))}px`;
                panel.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
            }}
            onKeyDown={event => {
                const items = Array.from(event.currentTarget.querySelectorAll("button"));
                const index = items.indexOf(document.activeElement as HTMLButtonElement);
                const next = ({ ArrowDown: (index + 1) % items.length, ArrowUp: (index + items.length - 1) % items.length,
                    Home: 0, End: items.length - 1 } as Record<string, number>)[event.key];
                if (next !== undefined) {
                    event.preventDefault();
                    items[next].focus();
                } else if (event.key === "Tab") {
                    event.currentTarget.hidePopover();
                }
            }}>
            <div className="theme-caption">Theme</div>
            {(Object.keys(themes) as Theme[]).map(value =>
                <button key={value} type="button" role="menuitemradio" tabIndex={-1} aria-checked={theme === value}
                    onClick={() => {
                        onChange(value);
                        menu.current?.hidePopover();
                        trigger.current?.focus();
                    }}>
                    <span className="theme-swatch" data-palette={value} aria-hidden="true" />
                    {themes[value]}
                    {theme === value && <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3 8 3 3 7-7" /></svg>}
                </button>)}
        </div>
    </div>;
}

/** Render the desktop workspace and own theme, profiles, connection, operation, snapshot, restore, and retention state. Browser mode previews the interface without executing restic. */
function App({ initialProfiles }: { initialProfiles: Profile[] }) {
    const [storageError, setStorageError] = useState("");
    const [scheduleWarning, setScheduleWarning] = useState("");
    useEffect(() => onStorageError(setStorageError, setScheduleWarning), []);
    const [theme, setTheme] = useState<Theme>(() => {
        try {
            const saved = settings.getItem("restic-theme");
            return saved && Object.keys(themes).includes(saved) ? saved as Theme : "system";
        } catch { return "system"; }
    });
    const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
    const resolvedTheme = theme === "system" ? (systemDark ? "dark" : "light") : theme;
    useEffect(() => {
        const preference = window.matchMedia("(prefers-color-scheme: dark)");
        const update = () => setSystemDark(preference.matches);
        update();
        preference.addEventListener("change", update);
        return () => preference.removeEventListener("change", update);
    }, []);
    useEffect(() => {
        document.documentElement.dataset.theme = resolvedTheme;
        try { settings.setItem("restic-theme", theme); } catch { /* Theme still works without storage. */ }
    }, [resolvedTheme, theme]);
    const [profiles, setProfiles] = useState<Profile[]>(() => initialProfiles.length ? initialProfiles : [blank()]);
    const [active, setActive] = useState(() => {
        try {
            const saved = settings.getItem("restic-active-profile");
            return profiles.find(p => p.id === saved)?.id ?? profiles[0].id;
        } catch { return profiles[0].id; }
    });
    const profile = profiles.find(p => p.id === active) ?? profiles[0];
    const configured = !!profile.repository.trim();
    useEffect(() => {
        if (!configured) return;
        try { settings.setItem("restic-active-profile", active); } catch { /* Selection still works without storage. */ }
    }, [active, configured]);
    const repositoryKey = JSON.stringify([profile.id, profile.repository]);
    const [healthRepository, setHealthRepository] = useState<{ key: string; id?: string }>();
    const repositoryId = healthRepository?.key === repositoryKey ? healthRepository.id : rememberedRepositoryId();
    function rememberedRepositoryId() {
        try {
            const [location, id] = JSON.parse(settings.getItem(`restic-repository-id:${profile.id}`) ?? "[]");
            if (location === profile.repository && typeof id === "string" && /^[a-f0-9]{64}$/i.test(id)) return id;
        } catch { /* Reconnecting can recover the repository ID. */ }
    }
    function rememberRepositoryId(id?: string, repository = profile.repository, profileId = profile.id) {
        setHealthRepository({ key: JSON.stringify([profileId, repository]), id });
        try {
            const key = `restic-repository-id:${profileId}`;
            if (id) settings.setItem(key, JSON.stringify([repository, id]));
            else settings.removeItem(key);
        } catch { /* The current session can still read saved stats. */ }
    }
    const [savedHealth, setSavedHealth] = useState<{ id: string; value: RepositoryHealth }>();
    const health = repositoryId && savedHealth?.id === repositoryId ? savedHealth.value : undefined;
    const [password, setPassword] = useState("");
    const [tab, setTab] = useState(profile.repository ? "Overview" : "Repository");
    const [backupHistory, setBackupHistory] = useState<{ key: string; value?: BackupHistory; error?: string }>();
    const [historyRevision, refreshHistory] = useState(0);
    const desktop = isTauri();
    const historyVisible = tab === "Overview" || tab === "Logs";
    useEffect(() => {
        if (!desktop || !historyVisible || !profile.repository.trim()) return;
        let stopped = false;
        let loading = false;
        async function poll() {
            if (loading) return;
            loading = true;
            try {
                const value = await invoke<BackupHistory>("backup_history", { profileId: profile.id, repository: profile.repository });
                if (!stopped) setBackupHistory({ key: repositoryKey, value });
            } catch (error) {
                if (!stopped) setBackupHistory(previous => ({
                    key: repositoryKey,
                    value: previous?.key === repositoryKey ? previous.value : undefined,
                    error: String(error),
                }));
            } finally {
                loading = false;
            }
        }
        void poll();
        const timer = window.setInterval(() => void poll(), 5000);
        return () => { stopped = true; window.clearInterval(timer); };
    }, [desktop, historyVisible, historyRevision, profile.id, profile.repository, repositoryKey]);
    const currentHistory = backupHistory?.key === repositoryKey ? backupHistory : undefined;
    const lastBackup = currentHistory?.value?.history.lastSuccess;
    const overdue = currentHistory?.value ? backupOverdue(currentHistory.value) : false;
    const [backupView, setBackupView] = useState<typeof backupViews[number][0]>("backup");
    const [maintenanceView, setMaintenanceView] = useState<typeof maintenanceViews[number][0]>("manual");
    const mobileMenu = useRef<HTMLDialogElement>(null);
    const pageHeading = useRef<HTMLHeadingElement>(null);
    const repositorySettings = useRef<HTMLElement>(null);
    const repositoryName = useRef<HTMLInputElement>(null);
    const mainContent = useRef<HTMLDivElement>(null);
    const [compactSidebar, setCompactSidebar] = useState(() => {
        try { return settings.getItem("restic-compact-sidebar") === "true"; }
        catch { return false; }
    });
    function toggleSidebar() {
        setCompactSidebar(!compactSidebar);
        try { settings.setItem("restic-compact-sidebar", String(!compactSidebar)); }
        catch { /* The toolbar still works for this session. */ }
    }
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
    const [draft, setDraft] = useState<Profile>();
    const adding = !!draft && draft.id !== profile.id;
    const editing = !!draft || !configured;
    const form = draft ?? profile;
    const location = form.repository;
    const switching = location !== profile.repository;
    const editButton = useRef<HTMLButtonElement>(null);
    const passwordInput = useRef<HTMLInputElement>(null);
    const metadataChanged = form.name !== profile.name || form.readOnly !== profile.readOnly;
    const needsProbe = !configured || adding || switching || !!password || (!connected && !metadataChanged);
    const savedRepositoryType = getRepositoryType(location);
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
    // Unsaved profiles have no durable ID. Recover interrupted setup by exact location.
    const pendingPasswordKey = adding || !configured
        ? `restic-pending-password:setup:${location}`
        : `restic-pending-password:${profile.id}`;
    const pendingFile = pendingPasswordFile(settings.getItem(pendingPasswordKey), location);
    const availablePassword = pendingFile || (switching ? "" : form.passwordFile);
    const repositoryRequest = { repository: profile.repository, readOnly: profile.readOnly ?? false, password: "", passwordFile: profile.passwordFile, noPassword: profile.noPassword ?? false, managedPassword: profile.managedPassword ?? false };
    function connectionCredentials(typed: string) {
        return {
            repository: location,
            readOnly: !!form.readOnly,
            password: typed,
            passwordFile: typed ? "" : availablePassword,
            noPassword: !typed && !availablePassword,
            managedPassword: !typed && (!!pendingFile || (!switching && !!form.managedPassword)),
        };
    }
    const [selected, setSelected] = useState("");
    const [snapshotPage, setSnapshotPage] = useState(0);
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
    const [backupStep, setBackupStep] = useState<{ name: BackupStep; started: number }>();
    const [stepSeconds, setStepSeconds] = useState(0);
    useEffect(() => {
        if (!backupStep) return;
        const { started } = backupStep;
        function tick() {
            setStepSeconds(Math.floor((performance.now() - started) / 1000));
        }
        const timer = window.setInterval(tick, 1000);
        return () => window.clearInterval(timer);
    }, [backupStep]);
    const [cancelling, setCancelling] = useState(false);
    const [cancelError, setCancelError] = useState("");
    const [feedbackTarget, setFeedbackTarget] = useState<{ tab: string; action: string; snapshot?: string }>();
    const [notice, setNotice] = useState("");
    const [noticeTone, setNoticeTone] = useState<"success" | "warning" | "error">("error");
    const [output, setOutput] = useState("");
    const [activity, setActivity] = useState<{ operation: string; time: string; result: string; tone: "success" | "warning" | "error" }[]>([]);
    const [dryRun, setDryRun] = useState(true);
    const [policy, setPolicy] = useState({ keepLast: 3, keepDaily: 7, keepWeekly: 4, keepMonthly: 6 });
    const [preview, setPreview] = useState("");
    const [confirmation, setConfirmation] = useState("");
    const stats = health?.stats;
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

    function changeForm(changes: Partial<Profile>) {
        setDraft({ ...form, ...changes });
    }
    function finishEditing() {
        setDraft(undefined);
        setPassword("");
        setSelectedRepositoryType(undefined);
        stagedPassword.current = null;
    }
    function editPassword() {
        setDraft(profile);
        setTab("Repository");
        requestAnimationFrame(() => passwordInput.current?.focus());
    }
    // Preserve backup settings changed on other tabs while this form was open.
    function updatedProfiles(connection: Partial<Profile> = {}) {
        const changes = { name: form.name, readOnly: form.readOnly, ...connection };
        return adding ? [...profiles, { ...form, ...changes }]
            : profiles.map(p => p.id === active ? { ...p, ...changes } : p);
    }
    async function saveEdits() {
        setBusy("schedule synchronization");
        try {
            await save(updatedProfiles());
            finishEditing();
            setFeedbackTarget(undefined);
            setPreview("");
            setConfirmation("");
        } catch { /* The configuration banner reports save errors. */ }
        finally { setBusy(""); }
    }
    function addProfile() {
        const next = blank();
        next.name = "New repository";
        for (let number = 2; profiles.some(item => item.name === next.name); number++) {
            next.name = `New repository ${number}`;
        }
        setDraft(next);
        setFeedbackTarget(undefined);
        navigate("Repository", true);
    }
    /** Remove the schedule and stop its service before deleting the local profile. */
    async function removeProfile() {
        setFeedbackTarget({ tab: "Repository", action: "repository" });
        setBusy("profile removal"); setNotice("");
        try {
            const next = profiles.filter(p => p.id !== active);
            const referenced = new Set(next.flatMap(item => [
                item.passwordFile,
                pendingPasswordFile(settings.getItem(`restic-pending-password:${item.id}`)),
            ]));
            const paths = [...new Set([
                profile.managedPassword ? profile.passwordFile : "",
                pendingPasswordFile(settings.getItem(pendingPasswordKey)),
            ])].filter(path => path && !referenced.has(path));
            await save(next, profile.id);
            setActive(next[0].id);
            reset();
            try {
                await settings.removeItem(pendingPasswordKey);
                if (desktop && paths.length) await invoke("remove_password_files", { paths });
            } catch (error) {
                throw new Error(`Repository profile removed. ${String(error)}`);
            }
        } catch (error) {
            setFeedbackTarget({ tab: "Repository", action: "repository" });
            setNoticeTone("error");
            setNotice(String(error));
        } finally { setBusy(""); }
    }
    // Structural changes and verified connections become visible only after a durable write.
    async function save(next: Profile[], removed?: string) {
        await flushConfiguration();
        await persistProfiles(next, removed);
        setProfiles(next);
    }
    /** Clear the session password, loaded repository data, connection status, retention preview, output, and notice when switching profiles. Activity history remains session-wide. */
    function reset() { finishEditing(); setSnapshotToDelete(null); setPruneConfirmation(""); setHealthRepository(undefined); setFeedbackTarget(undefined); setQuery(""); setSnapshots([]); setSelected(""); setSnapshotView("history"); setConnected(false); setPreview(""); setConfirmation(""); setOutput(""); setNotice(""); }
    async function browseRepository() {
        setListing(true);
        try {
            const folder = await invoke<string | null>("browse_repository");
            if (folder !== null) {
                setSelectedRepositoryType(undefined);
                updateRepositoryLocation(folder);
            }
        } catch (error) {
            setFeedbackTarget({ tab: "Repository", action: "browse" });
            setNoticeTone("error");
            setNotice(`Could not browse for a repository folder: ${String(error)}`);
        } finally { setListing(false); }
    }

    function updateRepositoryLocation(location: string) {
        if (getRepositoryType(location) !== "local") setSelectedRepositoryType(undefined);
        setFeedbackTarget(undefined);
        changeForm({ repository: location });
    }

    function update<K extends keyof Profile>(key: K, value: Profile[K]) {
        const next = profiles.map(p => p.id === active ? { ...p, [key]: value } : p);
        setProfiles(next);
        if (configured) autosave(next);
    }
    function invokeRestic(operation: string, extra: Record<string, unknown> = {}, onMatches?: Channel<Entry[]>, onStep?: Channel<BackupStep>) {
        return invoke<Result>(onMatches ? "search_restic" : onStep ? "run_backup" : "run_restic", { onMatches, onStep, profileId: profile.id, request: { ...repositoryRequest, operation, maintenance: profile.maintenance, paths: lines(profile.sources), excludes: lines(profile.excludes), tags: lines(profile.tags), snapshot: selected, ...policy, confirmation, ...extra } });
    }
    /** Run and record one operation, reloading snapshots after a backup or prune. */
    async function run(operation: string, extra: Record<string, unknown> = {}, throwErrors = false) {
        if (busy || searchActive.current || listing || mountBusy) return null;
        const dryRun = extra.dryRun === true;
        const backupPreview = operation === "backup" && dryRun;
        const retentionPreview = operation === "forget" && dryRun;
        const repairPreview = operation === "repair_snapshots" && dryRun;
        // A new operation replaces the output that the user needs to review.
        setPreview("");
        setConfirmation("");
        const snapshotCheck = operation === "check_snapshot";
        const integrityCheck = operation === "check" || snapshotCheck;
        const preserveConnectionOnCancel = dryRun || integrityCheck || operation === "unlock" || operation === "stats";
        setFeedbackTarget({ tab, action: operation, snapshot: snapshotCheck && typeof extra.snapshot === "string" ? extra.snapshot : undefined });
        const label = backupPreview ? "backup preview" : retentionPreview ? "retention preview"
            : snapshotCheck ? "snapshot verification" : operation === "unlock" ? "lock cleanup" : operation;
        let reloadSnapshots = false;
        const showBackupSteps = operation === "backup" && !dryRun;
        function beginStep(name: BackupStep) {
            setStepSeconds(0);
            setBackupStep({ name, started: performance.now() });
        }
        if (showBackupSteps) beginStep("prepare");
        setCancelling(false); setCancelError("");
        setBusy(label); setNotice(""); setNoticeTone("error"); setOutput("");
        try {
            if (!desktop) throw new Error("Open the desktop app with npm run tauri dev to run restic. Browser mode only previews the interface.");
            const onStep = showBackupSteps ? new Channel<BackupStep>(beginStep) : undefined;
            const result = await invokeRestic(operation, extra, undefined, onStep).finally(() => {
                if (showBackupSteps) refreshHistory(revision => revision + 1);
            });
            if (result.repositoryId) rememberRepositoryId(result.repositoryId);
            setOutput([result.stdout, result.stderr].filter(Boolean).join("\n"));
            const incomplete = operation === "backup" && result.code === 3 && !result.interruptedMaintenance;
            reloadSnapshots = (operation === "backup" && !dryRun && (result.code === 0 || incomplete || !!result.interruptedMaintenance))
                || (!dryRun && ["prune", "repair_index", "repair_index_all", "repair_packs", "repair_snapshots", "recover"].includes(operation) && result.code === 0);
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
                    : operation === "stats" ? "Statistics refresh cancelled."
                        : preserveConnectionOnCancel ? `${label} cancelled.`
                            : `${label} cancelled. Changes already made are not undone. Refresh repository data before continuing.`);
                if (preserveConnectionOnCancel) return null;
                setConnected(false); setSnapshots([]); setSelected(""); setSnapshotView("history"); setPreview("");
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
            if (repairPreview) setPreview("repair");
            setNoticeTone("success");
            if (operation !== "snapshots") setNotice(backupPreview ? "Backup preview completed. No snapshot was created."
                : retentionPreview ? retentionSummary(result.stdout)
                    : repairPreview ? "Snapshot repair preview ready. Review it in Logs."
                    : operation === "unlock" ? "Stale lock cleanup completed."
                    : snapshotCheck ? "Snapshot verification completed."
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
                if (showBackupSteps) beginStep("reload");
                setBusy("snapshot reload"); setCancelling(false);
                setPreview("");
                try {
                    const result = await invokeRestic("snapshots");
                    if (result.code !== 0) throw new Error(result.stderr || `Snapshot reload exited with code ${result.code}.`);
                    if (result.repositoryId) rememberRepositoryId(result.repositoryId);
                    loadSnapshotList(result.stdout);
                } catch (error) {
                    setConnected(false);
                    setNoticeTone(tone => tone === "success" ? "warning" : tone);
                    setNotice(message => `${message} Could not reload snapshots. Use Connect repository to retry.`);
                    setOutput(previous => [previous, `Snapshot reload: ${error instanceof Error ? error.message : String(error)}`].filter(Boolean).join("\n"));
                }
            }
            setBusy(""); setCancelling(false);
            if (showBackupSteps) setBackupStep(undefined);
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
    const [scheduleSummary, setScheduleSummary] = useState<{ key: string; value: RunSummary | null }>();
    const overviewVisible = tab === "Overview";
    const summary = scheduleSummary?.key === repositoryKey ? scheduleSummary.value : undefined;
    const scheduleIssue = summary?.enabled ? scheduledFailure(summary, false) : "";
    const repositoryCheck = health?.repository ?? health?.attempt;
    const incompleteAttempt = health?.repository && health.attempt?.status === "checkIncomplete" ? health.attempt : null;
    const repositoryIssue = repositoryCheck?.status === "issuesFound" || repositoryCheck?.status === "checkIncomplete" || !!incompleteAttempt;
    const issueCount = Number(Boolean(scheduleIssue)) + Number(repositoryIssue) + Number(overdue);
    const latestSnapshot = connected ? snapshots[0] : undefined;

    const refreshedScheduledRuns = useRef(new Map<string, string>());
    const scheduleRefresh = useRef({
        repositoryKey: "",
        overviewVisible: false,
        idle: false,
        probe: () => invokeRestic("probe"),
    });
    scheduleRefresh.current = {
        repositoryKey,
        overviewVisible,
        idle: connected && !busy && !listing && !mountBusy,
        probe: () => invokeRestic("probe"),
    };
    useEffect(() => {
        if (!desktop) return;
        let disposed = false;
        let polling = false;
        const isCurrent = () => !disposed && scheduleRefresh.current.repositoryKey === repositoryKey;
        const canRefresh = () => isCurrent() && scheduleRefresh.current.idle && !searchActive.current && !connectionPending.current;

        async function poll() {
            if (polling || (!scheduleRefresh.current.overviewVisible && !canRefresh())) return;
            polling = true;
            try {
                const summary = await schedulerAction<RunSummary | null>("last_run", profile.id);
                if (!isCurrent()) return;
                setScheduleSummary({ key: repositoryKey, value: summary });
                const run = summary?.lastRun;
                if (!run || run.finished === null || !canRefresh()) return;
                const completion = JSON.stringify([run.started, run.finished, run.state]);
                if (refreshedScheduledRuns.current.get(repositoryKey) === completion) return;
                setBusy("scheduled snapshot refresh");
                try {
                    const result = await scheduleRefresh.current.probe();
                    if (result.code !== 0 || !isCurrent()) return;
                    const data = JSON.parse(result.stdout) as Snapshot[] | null;
                    if (data !== null && !Array.isArray(data)) return;
                    if (result.repositoryId) rememberRepositoryId(result.repositoryId);
                    setSnapshotList(data, true);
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

    useEffect(() => {
        if (!desktop || !repositoryId) return;
        let disposed = false;
        async function refreshHealth(id: string) {
            try {
                const value = await invoke<RepositoryHealth>("repository_health", { repositoryId: id });
                if (!disposed) setSavedHealth({ id, value });
            } catch { /* Keep the last result visible if local health storage is temporarily unavailable. */ }
        }
        void refreshHealth(repositoryId);
        const timer = window.setInterval(() => void refreshHealth(repositoryId), 5000);
        return () => { disposed = true; window.clearInterval(timer); };
    }, [desktop, repositoryId, busy]);

    function loadSnapshotList(stdout: string) {
        setSnapshotList(JSON.parse(stdout) as Snapshot[] | null);
    }
    function setSnapshotList(data: Snapshot[] | null, keepMountedBrowser = false) {
        setSnapshots((data ?? []).sort((a, b) => Date.parse(b.time) - Date.parse(a.time)));
        setSnapshotPage(0);
        setConnected(true);
        if (!keepMountedBrowser) { setSelected(""); setSnapshotView("history"); }
        setPreview("");
    }
    async function refresh(action: "test" | "reconnect" | "create" = "test", keepMountedBrowser = false) {
        if (busy || searching || connectionPending.current || !location.trim() || !locationMatchesType) return;
        connectionPending.current = true;
        setPreview("");
        setConfirmation("");
        setFeedbackTarget({ tab: "Repository", action: "repository" });
        setBusy("repository connection"); setCancelling(false); setCancelError(""); setNotice(""); setNoticeTone("error");
        const typed = action === "reconnect" ? "" : password;
        const noPassword = !typed && !availablePassword;
        let auth = connectionCredentials(typed);
        let initialized = false;
        try {
            await flushConfiguration();
            if (!desktop) throw new Error("Open the desktop app to test the repository connection.");
            async function savePassword() {
                const staged = stagedPassword.current;
                if (staged && staged.profileId === form.id && staged.repository === location && staged.password === typed) {
                    return staged.path;
                }
                const path = await invoke<string>("create_password_file", { profileId: crypto.randomUUID(), password: typed });
                stagedPassword.current = { profileId: form.id, repository: location, password: typed, path };
                return path;
            }
            if (action === "create") {
                if (typed) {
                    const passwordFile = await savePassword();
                    await settings.setItem(pendingPasswordKey, JSON.stringify({ repository: location, passwordFile }));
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
                if (!editing) {
                    rememberRepositoryId();
                    setConnected(false); setSnapshots([]); setPreview("");
                    if (!keepMountedBrowser) { setSelected(""); setSnapshotView("history"); }
                }
                if (!keepMountedBrowser) setTab("Repository");
                setNoticeTone("warning");
                setNotice(`No repository found at ${location}.`);
                if (action === "test" && !form.readOnly) createDialog.current?.showModal();
                return;
            }
            if (probe.code !== 0) {
                if (probe.code === 12) {
                    if (!keepMountedBrowser && !editing) editPassword();
                    throw new Error("The repository could not be opened with this password. Check the repository password and try again.");
                }
                if (probe.code === 130) {
                    setNoticeTone("warning");
                    setNotice("Repository connection cancelled.");
                    return;
                }
                throw new Error(probe.stderr || probe.stdout || `Connection test exited with code ${probe.code}.`);
            }
            const data = JSON.parse(probe.stdout) as Snapshot[] | null;
            if (data !== null && !Array.isArray(data)) throw new Error("Could not read the repository’s snapshot list.");
            if (typed && action !== "create") auth = { ...auth, password: "", passwordFile: await savePassword(), managedPassword: true };
            const { passwordFile, managedPassword } = auth;
            if (editing || passwordFile !== profile.passwordFile || noPassword !== (profile.noPassword ?? false)) {
                await save(updatedProfiles({ repository: location, passwordFile, noPassword, managedPassword }));
            }
            if (adding) {
                reset();
                setActive(form.id);
            } else finishEditing();
            if (switching || probe.repositoryId || action === "create") rememberRepositoryId(probe.repositoryId, location, form.id);
            setSnapshotList(data, keepMountedBrowser);
            if (pendingPasswordFile(settings.getItem(pendingPasswordKey), location)) {
                void settings.removeItem(pendingPasswordKey);
            }
            setFeedbackTarget({ tab: "Repository", action: "repository" });
            setNoticeTone("success");
            setNotice(action === "create" ? "Repository created and connected." : typed && availablePassword ? "Repository connected. Saved password updated." : "Repository connected.");
        } catch (error) {
            if (!editing) setConnected(false);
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
        setPreview("");
        setConfirmation("");
        setNotice(`Snapshot ${label} deleted.`);
    }
    // Reconnect after the selected profile and its session credentials have been reset.
    useEffect(() => {
        if (!desktop || !configured || connected) return;
        const timer = window.setTimeout(() => {
            if (availablePassword || profile.noPassword) void refresh("reconnect", !!(snapshotView === "browser" && chosenMountPath));
            else if (!(snapshotView === "browser" && chosenMountPath)) {
                setFeedbackTarget({ tab: "Repository", action: "repository" });
                editPassword();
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
                    ...repositoryRequest,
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
                    ...repositoryRequest, operation: "ls", snapshot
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
    const snapshotPageSize = 100;
    const pageCount = Math.ceil(filtered.length / snapshotPageSize);
    const visibleSnapshots = filtered.slice(snapshotPage * snapshotPageSize, (snapshotPage + 1) * snapshotPageSize);
    const policyKey = JSON.stringify([active, profile.repository, policy]);
    function retentionInputs(values: typeof policy, onChange: (next: typeof policy) => void) {
        return <div className="retention-grid">{retentionFields.map(([key, label]) =>
            <label key={key}>{label}<input disabled={profile.readOnly} type="number" min="0" max="10000"
                value={values[key]} onChange={e => onChange({ ...values,
                    [key]: Math.max(0, Math.min(10000, Math.trunc(Number(e.target.value)))),
                })} /></label>
        )}</div>;
    }
    const progressText = busy === "repository connection"
        ? cancelling ? (connected ? "Cancelling repository refresh…" : "Cancelling repository connection…")
            : connected ? "Refreshing repository…" : "Connecting to repository…"
        : cancelling ? `Cancelling ${busy}… Waiting for restic to stop.`
            : backupStep ? backupSteps[backupStep.name]
                : busy === "snapshot reload" ? "Reloading snapshots…"
                    : `Running ${busy}… Keep the app open until it finishes.`;
    const statusClass = `status${busy || notice ? " visible" : ""} status-${busy ? "progress" : noticeTone}`;
    const statusMessage = busy ? progressText : notice;
    function cancelLink() {
        return <a className="action-cancel" href="#" aria-disabled={cancelling || undefined} onClick={event => {
            event.preventDefault();
            if (!cancelling) void cancelOperation();
        }}>{cancelling ? "Cancelling…" : "Cancel"}</a>;
    }
    function actionFeedback(...actions: string[]) {
        if (busy === "scheduled snapshot refresh" || (!busy && !notice) || feedbackTarget?.tab !== tab || !actions.includes(feedbackTarget.action)) return null;
        const canCancel = !!busy && busy !== "profile removal";
        return <div className={`${statusClass} action-feedback`}>
            <span role="status">{statusMessage}</span>
            {busy && backupStep && !cancelling && <small> · {formatBackupStepTime(stepSeconds)}</small>}
            {canCancel && cancelLink()}
            {canCancel && cancelError && <div role="alert" className="result-error">{cancelError}</div>}
        </div>;
    }
    const [resticMajor, resticMinor] = resticVersion.split(".").map(Number);
    const canVerifySnapshot = resticMajor > 0 || (resticMajor === 0 && resticMinor >= 19);
    const repositoryChecks = {
        scope: "repository" as const, disabled: searching,
        onCheck: (readData: boolean) => void run("check", { readData }),
    };
    const toggleLabel = compactSidebar ? "Expand sidebar" : "Collapse sidebar";
    const repositoryControls = <div className="header-controls">
        <div className="header-repository">
            <ThemedSelect className="repository-select" ariaLabel="Active repository" disabled={!!draft || !!busy || listing || searching || mountBusy} value={active}
                options={profiles.map(item => ({ value: item.id, label: item.name }))}
                onChange={id => { void flushConfiguration().then(() => { reset(); setActive(id); }).catch(() => {}); }} />
            <button className="primary" type="button" disabled={editing || !!busy || listing || searching || mountBusy} aria-label="New repository" onClick={addProfile}>+ New<span className="repository-word"> repository</span></button>
        </div>
        {desktop && <div className="titlebar-inline-drag" data-tauri-drag-region />}
        <span role="status" className={`profile-connection status-indicator result-${busy === "repository connection" ? "progress" : connected ? "success" : "warning"}`}>
            {busy === "repository connection" ? "Connecting…" : connected ? <><span className="repository-word">Repository </span>Connected</> : "Not connected"}
        </span>
        {!editing && !connected && busy !== "repository connection" && <button type="button" className="titlebar-connect"
            disabled={!!busy || listing || searching || mountBusy}
            onClick={() => void refresh("reconnect", !!(snapshotView === "browser" && chosenMountPath))}>Connect</button>}
        <ThemePicker theme={theme} onChange={setTheme} />
    </div>;
    const sidebarContents = (mobile = false) => {
        const compact = !mobile && compactSidebar;
        return <>
            <div className="brand">
                <img className="brand-mark" src="/rbackup-rounded.svg" alt={compact ? "rbackup" : ""} width="40" height="40" />
                {!compact && <div>rbackup<span>Backup Manager for Restic</span></div>}
            </div>
            <div className="nav-label">
                {!compact && "WORKSPACE"}
                {!mobile && <button type="button" className="nav-item sidebar-toggle" onClick={toggleSidebar}
                    title={toggleLabel} aria-label={toggleLabel} aria-expanded={!compact} aria-controls="desktop-navigation">
                    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
                        <rect x="2" y="4" width="20" height="16" rx="3" />
                        <path d={compact ? "M9 4v16m5-11 3 3-3 3" : "M9 4v16m8-11-3 3 3 3"} />
                    </svg>
                </button>}
            </div>
            <nav id={mobile ? undefined : "desktop-navigation"} aria-label="Main navigation">
                {[
                    ["Overview", "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z"],
                    ["Repository", "M4 6a8 3 0 1 0 16 0a8 3 0 1 0-16 0v12a8 3 0 0 0 16 0V6 M4 12a8 3 0 0 0 16 0"],
                    ["Backup", "M12 16V3m-5 5 5-5 5 5 M4 14v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5"],
                    ["Maintenance", "M21 7a6 6 0 0 1-8 7l-6.5 6.5a2.1 2.1 0 0 1-3-3L10 11a6 6 0 0 1 7-8l-4 4 4 4z"],
                    ["Snapshots", "M3 11a9 9 0 1 1 2 7 M3 5v6h6 M12 7v5l3 2"],
                    ["Logs", "M5 3h14v18H5z M9 8h6m-6 4h6m-6 4h4"],
                ].map(([name, path]) => <button key={name} className={tab === name ? "nav-item active" : "nav-item"}
                    aria-label={name} title={compact ? name : undefined} disabled={browseNavigationLocked}
                    onClick={() => navigate(name)} aria-current={tab === name ? "page" : undefined}>
                    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                        <path d={path} />
                    </svg>
                    {!compact && name}
                </button>)}
            </nav>
            {searching && (tab !== "Snapshots" || snapshotView !== "find") && <button type="button"
                className="nav-item" title="Search running · View results" aria-label="Search running · View results"
                onClick={() => { setTab("Snapshots"); setSnapshotView("find"); focusPage(); }}>
                {compact ? <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
                </svg> : "Search running · View results"}
            </button>}
            {!compact && <div className="sidebar-bottom">
                <div>rbackup {appVersion}</div>
                <div>Restic {resticVersion}</div>
                <div>Tauri {tauriVersion}</div>
            </div>}
        </>;
    };
    return <>
        {desktop && <WindowTitlebar>{repositoryControls}</WindowTitlebar>}
        <div className={compactSidebar ? "app-shell compact-sidebar" : "app-shell"}>
        <aside className="sidebar desktop-sidebar">{sidebarContents()}</aside>
        <dialog ref={mobileMenu} id="mobile-navigation" className="mobile-menu" aria-label="Main navigation"
            onClose={() => setMenuOpen(false)} onClick={event => { if (event.target === event.currentTarget) mobileMenu.current?.close(); }}>
            <aside className="sidebar mobile-sidebar">
                <div className="mobile-menu-heading"><span>Navigation</span><button aria-label="Close navigation" onClick={() => mobileMenu.current?.close()}>✕</button></div>
                {sidebarContents(true)}
            </aside>
        </dialog>
        <main>
            <header className="workspace-header">
                <button className="menu-toggle" aria-label="Open navigation" aria-haspopup="dialog" aria-controls="mobile-navigation" aria-expanded={menuOpen}
                    onClick={() => { mobileMenu.current?.showModal(); setMenuOpen(true); }}>
                    <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                        <path d="M4 6h16M4 12h16M4 18h16" />
                    </svg>
                </button>
                {repositoryControls}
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
            {storageError && <div role="alert" className="result-error">Could not save configuration. {storageError}
                <button onClick={() => void retryConfiguration(profiles).catch(() => {})}>Retry</button>
                <button onClick={() => window.location.reload()}>Discard edits and reload</button>
            </div>}
            {scheduleWarning && <p role="alert" className="result-error">{scheduleWarning}</p>}
            <RepositoryDialog dialogRef={createDialog} title="Create repository?"
                confirmLabel={password || availablePassword ? "Create repository" : "Create without a password"}
                onConfirm={() => void refresh("create")}>
                <p>No repository exists at <code>{location}</code>.</p>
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
            {tab === "Backup" && <WorkspaceTabs name="Backup" views={backupViews}
                selected={backupView} onSelect={setBackupView} busy={!!busy} />}
            {tab === "Maintenance" && <WorkspaceTabs name="Maintenance" views={maintenanceViews}
                selected={maintenanceView} onSelect={setMaintenanceView} busy={!!busy} />}
            <fieldset hidden={tab === "Snapshots"} disabled={!!busy || listing || mountBusy || (searching && tab === "Repository")} className="workspace">
                {tab === "Overview" && <>
                    <div className="metrics">
                        <button type="button" className="snapshot-metric overview-card" data-tone="blue" onClick={() => navigate("Snapshots")}>
                            <span>Available snapshots</span>
                            <strong>{connected ? snapshots.length : "—"}</strong>
                            <small>{connected ? "In this repository" : "Connect to load snapshots"}</small>
                        </button>
                        <article className="overview-card" data-tone="green">
                            <span>Latest backup</span>
                            <strong>{latestSnapshot ? <time dateTime={latestSnapshot.time}>{new Date(latestSnapshot.time).toLocaleDateString(undefined, { dateStyle: "medium" })}</time> : "—"}</strong>
                            <small>{latestSnapshot ? "Most recent snapshot" : "No snapshot loaded"}</small>
                        </article>
                        <article className="overview-card" data-tone="gold">
                            <span>Restore size</span>
                            <strong>{stats ? size(stats.total_size) : "—"}</strong>
                            <small>{stats ? `${stats.total_file_count.toLocaleString()} files across all snapshots` : "Load statistics below"}</small>
                            {stats && <small>Last measured <time dateTime={new Date(stats.time * 1000).toISOString()}>{new Date(stats.time * 1000).toLocaleString()}</time></small>}
                        </article>
                    </div>
                    <div className="columns">
                        <section className="card" aria-labelledby="overview-workflow">
                            <h2 id="overview-workflow">Your backup workflow</h2>
                            {[
                                ["Repository", "Connect a repository", "Set your storage location and unlock credentials.", "M4 5h16v14H4z M4 10h16 M8 15h2"],
                                ["Backup", "Create a snapshot", "Back up files with tags and exclusion patterns.", "M12 16V4m-5 5 5-5 5 5 M5 16v4h14v-4"],
                                ["Snapshots", "Test your recovery", "Browse snapshots and restore into a new folder.", "M4 12a8 8 0 1 1 2 5m-2-9v4h4m4-5v5l3 2"],
                            ].map(([destination, title, description, icon]) => (
                                <button type="button" className="workflow" key={destination} onClick={() => navigate(destination)}>
                                    <span className="workflow-icon" data-destination={destination}>
                                        <svg viewBox="0 0 24 24" aria-hidden="true"><path d={icon} /></svg>
                                    </span>
                                    <span><strong>{title}</strong><span className="workflow-description">{description}</span></span>
                                    <svg className="workflow-arrow" viewBox="0 0 24 24" aria-hidden="true">
                                        <path d="M4 12h15m-6-6 6 6-6 6" />
                                    </svg>
                                </button>
                            ))}
                        </section>
                        <section className="card overview-health" aria-labelledby="overview-health">
                            <div className="overview-health-heading">
                                <h2 id="overview-health">Health</h2>
                                {issueCount > 0 && <span className="overview-health-status result-warning">{issueCount} {issueCount === 1 ? "issue" : "issues"}</span>}
                            </div>
                            <div className="overview-health-row">
                                <strong>Last successful backup</strong>
                                <small>{lastBackup ? new Date(lastBackup * 1000).toLocaleString()
                                    : currentHistory?.error ? "History unavailable"
                                    : currentHistory?.value ? "No recorded success" : "—"}</small>
                                {currentHistory?.value?.calendarUnavailable && <span className="result-warning">Schedule unavailable · overdue status unknown</span>}
                                {overdue && <span className="result-warning">Backup overdue</span>}
                            </div>
                            {scheduleIssue && <div className="overview-health-row">
                                <strong>{summary?.serviceError.includes("203/EXEC") ? "Scheduled backup didn’t start" : summary?.lastRun?.state === "incomplete" && !summary.serviceError ? "Scheduled backup incomplete" : "Scheduled backup failed"}</strong>
                                <small>Last successful scheduled run: {lastSuccess(summary?.lastRun)}</small>
                                <p className="overview-issue-message">{scheduleIssue}</p>
                                <button type="button" onClick={() => navigate("Logs")}>View logs</button>
                            </div>}
                            <div className="overview-health-row">
                                {repositoryCheck ? <>
                                    <span className={`overview-health-status ${repositoryCheck.status === "structureVerified" || repositoryCheck.status === "dataVerified" ? "result-success" : "result-warning"}`}>
                                        {repositoryCheckLabels[repositoryCheck.status]}
                                    </span>
                                    <small>{new Date(repositoryCheck.time * 1000).toLocaleString()}</small>
                                </> : <p>No repository integrity check recorded.</p>}
                                {incompleteAttempt && <small className="result-warning">Latest check incomplete · {new Date(incompleteAttempt.time * 1000).toLocaleString()}</small>}
                            </div>
                            <div className="overview-health-actions">
                                <button type="button" disabled={repositoryChecks.disabled} onClick={() => repositoryChecks.onCheck(false)}>Check structure</button>
                                <button type="button" disabled={repositoryChecks.disabled} onClick={() => repositoryChecks.onCheck(true)}>Verify full data</button>
                                <button type="button" disabled={searching} onClick={() => void run("stats")}>{stats ? "Refresh statistics" : "Load statistics"}</button>
                            </div>
                            {actionFeedback("check", "stats")}
                        </section>
                    </div>
                </>}
                {tab === "Repository" && <section ref={repositorySettings} className="card form-card"><h2>Repository settings</h2>{repositoryType === "sftp" && <p className="banner">SFTP uses SSH authentication separately from the repository encryption password. Configure an SSH key or agent and verify the server’s host key outside the app. Connections run without password or host-trust prompts.</p>}<label>Repository name<input ref={repositoryName} disabled={!editing} value={form.name} onChange={e => changeForm({ name: e.target.value })} /></label>
                <label className="repository-type">Repository type
                    <ThemedSelect disabled={!editing} ariaLabel="Repository type" value={repositoryType}
                        options={Object.entries(repositoryTypes).map(([value, label]) => ({ value, label }))}
                        onChange={value => setSelectedRepositoryType(value as RepositoryType)} />
                </label>
                {editing && repositoryType === "sftp" && <SftpSetup key={form.id} useLocation={updateRepositoryLocation} />}
                {editing && repositoryType === "rclone" && <RcloneSetup key={form.id} useLocation={updateRepositoryLocation} />}
                {editing && repositoryType === "s3" && <S3Setup key={form.id} useLocation={updateRepositoryLocation} />}
                <div className="repository-location">
                    <label>Repository location<input disabled={!editing} placeholder={repositoryType === "local" ? "/mnt/backups/restic" : "Enter a restic backend URL"} value={location} onChange={e => updateRepositoryLocation(e.target.value)} spellCheck={false} /></label>
                    {desktop && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) && <button type="button" disabled={!editing} aria-label="Browse for a repository folder" onClick={() => void browseRepository()}>Browse</button>}
                </div>
                {actionFeedback("browse")}
                {connected && !adding && switching && <p>Click <strong>Connect repository</strong> to verify the new path. You’ll stay connected to <code>{profile.repository}</code> until the connection succeeds.</p>}
                {!!location.trim() && !locationMatchesType && <p>Enter a repository location that matches the selected type.</p>}
                <label>Repository password<input ref={passwordInput} disabled={!editing} className="repository-password" type="password" autoComplete="off" placeholder={availablePassword ? "••••••••" : undefined} value={password} onChange={e => { setPassword(e.target.value); setFeedbackTarget(undefined); }} /></label>
                <label className="checkbox"><input type="checkbox" role="switch" disabled={!editing} checked={form.readOnly ?? false} onChange={e => changeForm({ readOnly: e.target.checked })} /> Open repository in read-only mode</label>
                <p>{availablePassword ? "Your saved password is used when this field is blank." : "Leave blank for a repository without a password."}</p>
                <p>Use an absolute local path or a Restic backend URL. Remote storage credentials are inherited from the app’s environment.</p>
                <div className="actions">
                    {editing ? <>
                        {needsProbe
                            ? <button className="primary" disabled={!locationMatchesType || !location.trim()} onClick={() => void refresh()}>Connect repository</button>
                            : <button className="primary" disabled={!locationMatchesType} onClick={() => void saveEdits()}>Save</button>}
                        {(configured || (profiles.length > 1 && draft)) && <button onClick={() => {
                            finishEditing();
                            setFeedbackTarget(undefined);
                            requestAnimationFrame(() => editButton.current?.focus());
                        }}>Cancel</button>}
                    </> : <>
                        {!connected && <button className="primary" onClick={() => void refresh("reconnect")}>Connect repository</button>}
                        <button ref={editButton} onClick={() => { setDraft(profile); focusPage(true); }}>Edit</button>
                    </>}
                    {desktop && <button type="button" disabled={editing || profile.readOnly || !locationMatchesType || !location.trim()}
                        title="Remove locks left by interrupted restic processes" onClick={() => void run("unlock", connectionCredentials(password))}>Remove stale locks</button>}
                    {profiles.length > 1 && <button disabled={editing} className="danger" onClick={() => removeDialog.current?.showModal()}>Remove repository</button>}</div>{actionFeedback("repository", "unlock")}</section>}
                {tab === "Backup" && <div id="backup-panel-backup" role="tabpanel" aria-labelledby="backup-tab-backup" hidden={backupView !== "backup"}>
                    <section className="card form-card"><h2>Create a backup</h2><label>Source paths · one absolute path per line<textarea disabled={profile.readOnly} rows={5} placeholder={"/home/you/Documents\n/home/you/Pictures"} value={profile.sources} onChange={e => update("sources", e.target.value)} /></label><div className="form-grid"><label>Exclude patterns · one per line<textarea disabled={profile.readOnly} rows={4} placeholder={"*.tmp\n**/node_modules"} value={profile.excludes} onChange={e => update("excludes", e.target.value)} /></label><label>Tags · one per line<textarea disabled={profile.readOnly} rows={4} placeholder={"documents\nmanual"} value={profile.tags} onChange={e => update("tags", e.target.value)} /></label></div><label className="checkbox"><input disabled={profile.readOnly} type="checkbox" role="switch" checked={dryRun} onChange={e => setDryRun(e.target.checked)} /> Dry run · preview without creating a snapshot</label><div className="actions"><button className="primary" disabled={searching || profile.readOnly} onClick={() => void run("backup", { dryRun })}>{dryRun ? "Preview backup" : "Back up now"} ↑</button></div>{actionFeedback("backup")}<p>{profile.readOnly ? "Read-only mode is enabled. Backup settings are preserved and locked." : "Sources must exist on this computer. Snapshots reload automatically after a backup."}</p></section>
                </div>}
                {tab === "Maintenance" && <>
                    <div id="maintenance-panel-manual" role="tabpanel" aria-labelledby="maintenance-tab-manual" hidden={maintenanceView !== "manual"}>
                        <section className="card form-card maintenance-row">
                            <div><h2>Verify repository</h2>
                                <p>Check metadata or read all backup data for a slower, more thorough check.</p>
                            </div>
                            <CheckMenu {...repositoryChecks} />
                            {actionFeedback("check")}
                        </section>
                        <section className="card form-card">
                            <h2>Snapshot retention</h2>
                            <p>Choose how many snapshots to keep for each host and source path group.</p>
                            {retentionInputs(policy, next => {
                                setPolicy(next);
                                setPreview("");
                                setConfirmation("");
                                if (feedbackTarget?.action === "forget") setFeedbackTarget(undefined);
                            })}
                            <div className="actions">
                                <button disabled={searching || profile.readOnly} onClick={async () => {
                                    if (await run("forget", { dryRun: true })) setPreview(policyKey);
                                }}>Preview retention</button>
                                {preview === policyKey && <button onClick={() => {
                                    navigate("Logs");
                                    requestAnimationFrame(() => mainContent.current?.querySelector<HTMLElement>(".output-card pre")?.focus());
                                }}>Review in Logs</button>}
                            </div>
                            {actionFeedback("forget")}
                            {preview === policyKey && <>
                                <p className="result-warning">Applying retention removes snapshots outside this policy.</p>
                                <div className="actions">
                                    <label>Type FORGET to confirm<input disabled={profile.readOnly} value={confirmation}
                                        onChange={e => setConfirmation(e.target.value)} autoComplete="off" /></label>
                                    <button className="danger" disabled={searching || profile.readOnly || confirmation !== "FORGET"}
                                        onClick={async () => {
                                            if (await run("forget")) {
                                                setSnapshots([]); setSelected(""); setSnapshotView("history"); setConnected(false);
                                            }
                                        }}>Apply retention</button>
                                </div>
                            </>}
                        </section>
                        <section className="card form-card maintenance-row">
                            <div><h2>Reclaim unused storage</h2>
                                <p>Pruning permanently removes data that snapshots no longer reference.</p>
                            </div>
                            <button className="danger" disabled={searching || profile.readOnly} onClick={() => {
                                setPruneConfirmation(""); pruneDialog.current?.showModal();
                            }}>Prune repository</button>
                            {actionFeedback("prune")}
                        </section>
                    </div>
                    <div id="maintenance-panel-automatic" role="tabpanel" aria-labelledby="maintenance-tab-automatic" hidden={maintenanceView !== "automatic"}>
                        <section className="card form-card">
                            <h2>Automatic maintenance</h2>
                            <label className="checkbox"><input disabled={profile.readOnly} type="checkbox" role="switch"
                                checked={!!profile.maintenance} onChange={e => update("maintenance", e.target.checked ? { ...policy, readData: false } : undefined)} />
                                After each successful backup, check integrity, apply retention, then prune
                            </label>
                            <p>Applies to manual and scheduled backups. A failed step stops maintenance. Settings save automatically.</p>
                            {profile.maintenance && <>
                                <label className="checkbox"><input disabled={profile.readOnly} type="checkbox" role="switch"
                                    checked={profile.maintenance.readData} onChange={e => update("maintenance", { ...profile.maintenance!, readData: e.target.checked })} />
                                    Read all backup data during the integrity check
                                </label>
                                <p>Manual backups verify the new snapshot. Scheduled backups verify the full repository.</p>
                                {retentionInputs(profile.maintenance, next => update("maintenance", { ...profile.maintenance!, ...next }))}
                                <p className="result-warning">Automatic retention deletes snapshots outside this policy. Keep at least one count above zero.</p>
                            </>}
                        </section>
                    </div>
                    <div id="maintenance-panel-repair" role="tabpanel" aria-labelledby="maintenance-tab-repair" hidden={maintenanceView !== "repair"}>
                        {busy && actionFeedback("repair_index", "repair_index_all", "repair_packs", "repair_snapshots", "recover")}
                        <RepairPanel key={repositoryKey} disabled={searching || !!profile.readOnly}
                            feedback={(...actions) => busy ? null : actionFeedback(...actions)}
                            previewReady={preview === "repair"} run={run} />
                    </div>
                </>}
            </fieldset>
            {(tab === "Backup" || tab === "Logs") && <div
                id={tab === "Backup" ? "backup-panel-schedule" : undefined}
                role={tab === "Backup" ? "tabpanel" : undefined}
                aria-labelledby={tab === "Backup" ? "backup-tab-schedule" : undefined}
                hidden={tab === "Backup" && backupView !== "schedule"}>
                <SchedulePanel key={profile.id} profile={profile} busy={!!busy} beforeSave={flushConfiguration} showLogs={tab === "Logs"} openLogs={() => navigate("Logs")} />
            </div>}
            {tab === "Logs" && <>
                <section className="card" aria-labelledby="backup-history">
                    <h2 id="backup-history">Backup history</h2>
                    {currentHistory?.error && <p className="result-warning">Could not load backup history. {currentHistory.error}</p>}
                    {currentHistory?.value?.history.attempts.length === 0 && <p>No backup attempts recorded yet.</p>}
                    {currentHistory?.value?.history.attempts.map((attempt, index) => {
                        const { label, tone } = backupOutcomes[attempt.outcome];
                        return <div className="activity" key={`${attempt.started}-${attempt.finished}-${index}`}>
                            <span>{new Date(attempt.finished * 1000).toLocaleString()} · {attempt.scheduled ? "Scheduled" : "Manual"}</span>
                            <span className={`result-${tone}`}>{label}{attempt.maintenance ? ` · ${attempt.maintenance}` : ""}{attempt.code ? ` · Exit ${attempt.code}` : ""}{attempt.diagnostic && ` · ${attempt.diagnostic}`}</span>
                        </div>;
                    })}
                </section>
                <section className="card output-card"><h2>Operation output</h2>
                    <OperationOutput output={output} empty="Command output will appear here when an operation finishes." />
                </section>
                {activity.length > 0 && <section className="card"><h2>Recent operations</h2>
                    {activity.map((a, i) => <div className="activity" key={i}><span>{a.time} · {a.operation}</span><span className={`result-${a.tone}`}>{a.result}</span></div>)}
                </section>}
            </>}
            <section className="snapshot-workspace" hidden={tab !== "Snapshots"}>
                <div className="workspace-tabs" role="tablist" aria-label="Snapshot views">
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
                                <input aria-label="Filter snapshots" placeholder="Filter by host, path, tag or ID…" value={query} onChange={e => { setQuery(e.target.value); setSnapshotPage(0); }} />
                            </div>
                        </div>
                        {actionFeedback("delete snapshot", "restore")}
                        {noticeTone === "error" && actionFeedback("mount")}
                        {!filtered.length ? <div className="empty">{connected ? "No matching snapshots. Create a backup to get started." : "Connect to your repository to load its snapshots."}</div> :
                            <div className="table-scroll snapshot-history-list" role="region" aria-label="Snapshot history" tabIndex={0}>
                                <table>
                                    <thead><tr><th>ID</th><th>Created</th><th>Host</th><th>Sources</th><th>Tags</th><th>Actions</th></tr></thead>
                                    <tbody>{visibleSnapshots.map(snapshot => {
                                        const label = snapshot.short_id || snapshot.id.slice(0, 8);
                                        const sources = snapshot.paths.join(", ");
                                        const isMounted = mounted?.repository === profile.repository && mounted.snapshot === snapshot.id;
                                        const verificationTarget = feedbackTarget?.snapshot === snapshot.id;
                                        const verifying = verificationTarget && busy === "snapshot verification";
                                        return <tr key={snapshot.id} className={`snapshot-history-row${selected === snapshot.id ? " selected" : ""}`}
                                            onClick={event => {
                                                if (!busy && !listing && !mountBusy && !(event.target as Element).closest("button")) {
                                                    setSelected(snapshot.id);
                                                }
                                            }}>
                                            <td><button type="button" className="snapshot-id-link" aria-label={`Browse snapshot ${label}`}
                                                disabled={searching} onClick={() => openBrowser(snapshot.id)}><code>{label}</code></button></td>
                                            <td>{new Date(snapshot.time).toLocaleString()}</td>
                                            <td>{snapshot.hostname}</td>
                                            <td><span className="snapshot-sources" title={sources || undefined}>{sources || "—"}</span></td>
                                            <td>{snapshot.tags?.join(", ") || "—"}</td>
                                            <td><div className="snapshot-actions">
                                                <CheckMenu scope="snapshot" snapshotLabel={label} disabled={searching} checksDisabled={!connected}
                                                    onCheck={canVerifySnapshot ? readData => void run("check_snapshot", { snapshot: snapshot.id, readData }) : undefined}
                                                    actions={[
                                                        { label: "Browse / restore", onClick: () => openBrowser(snapshot.id) },
                                                        { label: isMounted ? "Snapshot mounted" : "Mount snapshot", disabled: !connected || isMounted, onClick: () => void mountAction("start", snapshot.id) },
                                                        { label: "Delete snapshot", danger: true, disabled: !!profile.readOnly || !connected || mounted?.repository === profile.repository,
                                                            onClick: () => { setSnapshotToDelete(snapshot); deleteDialog.current?.showModal(); } },
                                                    ]} />
                                            </div>
                                                {verificationTarget && (verifying || (!busy && notice)) && <div className="snapshot-verification-feedback">
                                                    <span role="status" className={`result-${verifying ? "progress" : noticeTone}`} title={verifying ? undefined : notice}>
                                                        {verifying ? "Verifying…" : noticeTone === "success" ? "Check passed" : noticeTone === "warning" ? "Cancelled" : "Check failed"}
                                                    </span>
                                                    {verifying && cancelLink()}
                                                    {verifying && cancelError && <span role="alert" className="result-error" title={cancelError}>Cancel failed</span>}
                                                </div>}
                                            </td>
                                        </tr>;
                                    })}</tbody>
                                </table>
                                {pageCount > 1 && <div className="snapshot-pagination" aria-label="Snapshot history pages">
                                    <span>Showing {snapshotPage * snapshotPageSize + 1}–{Math.min((snapshotPage + 1) * snapshotPageSize, filtered.length)} of {filtered.length}</span>
                                    <button type="button" disabled={snapshotPage === 0} onClick={() => setSnapshotPage(page => Math.max(0, page - 1))}>Previous</button>
                                    <button type="button" disabled={snapshotPage + 1 >= pageCount} onClick={() => setSnapshotPage(page => Math.min(pageCount - 1, page + 1))}>Next</button>
                                </div>}
                            </div>}
                    </fieldset>
                </div>
                <div id="snapshot-panel-browser" role="tabpanel" aria-labelledby="snapshot-tab-browser"
                    className="card snapshot-panel snapshot-panel-browser" hidden={snapshotView !== "browser"}>
                    {!chosen && <p className="empty">{connected ? "No snapshots to browse." : "Connect to a repository to browse snapshots."}</p>}
                    {browsing && chosen && <SnapshotBrowser
                        key={JSON.stringify([active, chosen.id, chosenMountPath])} snapshot={chosen}
                        snapshotPicker={<label className="dropdown">Snapshot<ThemedSelect ariaLabel="Snapshot" value={chosen.id} disabled={!!busy || listing || searching || mountBusy}
                            onChange={setSelected} options={browseSnapshots.map(item => ({ value: item.id,
                                label: `${item.short_id || item.id.slice(0, 8)} · ${item.hostname}${item.time ? ` · ${new Date(item.time).toLocaleString()}` : ""}` }))} /></label>}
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
        </div>
    </>;
}
export default App;
