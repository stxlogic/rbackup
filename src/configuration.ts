import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { loadProfiles, type Profile } from "./profiles";

import type { Schedule } from "./scheduler";

type Preferences = Record<string, string>;
type Configuration = { profiles: Profile[] | null; settings: Preferences | null; revision: string; migrateOnly: boolean };
const desktop = isTauri() && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
let preferences: Preferences = {};
let revision = "";
let pending = Promise.resolve();
let failure = "";
let report = (_message: string) => {};
let warn = (_message: string) => {};
let draft: Profile[] | undefined;
let timer: number | undefined;

export function onStorageError(listener: (message: string) => void, warning: (message: string) => void) {
    report = listener;
    warn = warning;
    report(failure);
    return () => { report = warn = () => {}; };
}

// Keep the existing browser preview independent of the desktop configuration.
export const settings = {
    getItem(key: string) { return desktop ? preferences[key] ?? null : localStorage.getItem(key); },
    setItem(key: string, value: string) {
        if (!desktop) return localStorage.setItem(key, value);
        if (preferences[key] === value && !failure) return;
        preferences[key] = value;
        return enqueue({ settings: { ...preferences } });
    },
    removeItem(key: string) {
        if (!desktop) return localStorage.removeItem(key);
        if (!(key in preferences)) return;
        delete preferences[key];
        return enqueue({ settings: { ...preferences } });
    },
};

function enqueue(change: { profiles?: Profile[]; removed?: string; settings?: Preferences; schedule?: [string, Schedule] }) {
    const write = pending.then(async () => {
        const [next, warning] = await invoke<[string, string | null]>("save_configuration", { revision, ...change });
        revision = next;
        if (warning || change.schedule) warn(warning ?? "");
    });
    pending = write.catch(error => {
        // The schedule editor reports installation errors and reloads the saved schedule.
        if (change.schedule) return;
        failure = String(error);
        report(failure);
    });
    return write;
}

function saveDraft() {
    window.clearTimeout(timer);
    if (!draft) return;
    const profiles = draft;
    draft = undefined;
    void persistProfiles(profiles);
}

export function autosave(profiles: Profile[]) {
    if (!desktop) {
        void persistProfiles(profiles);
        return;
    }
    draft = profiles;
    window.clearTimeout(timer);
    timer = window.setTimeout(saveDraft, 500);
}

export async function flushConfiguration() {
    saveDraft();
    await pending;
    if (failure) throw new Error(failure);
}

export function persistProfiles(profiles: Profile[], removed?: string) {
    if (desktop) return enqueue({ profiles, removed });
    localStorage.setItem("restic-profiles", JSON.stringify(profiles));
    return Promise.resolve();
}

export async function retryConfiguration(profiles: Profile[]) {
    draft = undefined;
    await enqueue({ profiles, settings: { ...preferences } });
    failure = "";
    report("");
}

export function recordSchedule(id: string, schedule: Schedule) {
    return enqueue({ schedule: [id, schedule] });
}

export async function startup(): Promise<Profile[] | null> {
    if (!desktop) {
        try { return loadProfiles(localStorage); } catch { return []; }
    }
    let data = await invoke<Configuration>("load_configuration");
    if (!data.profiles || !data.settings) {
        const profiles = data.profiles ?? loadProfiles(localStorage);
        if (data.migrateOnly && !data.profiles && !profiles.length) throw new Error("No profiles found for migration.");
        const keys = ["restic-active-profile", "restic-theme", "restic-compact-sidebar",
            ...profiles.flatMap(p => [`restic-repository-id:${p.id}`, `restic-pending-password:${p.id}`])];
        const legacySettings: Preferences = {};
        if (!data.settings) for (const key of keys) {
            const value = localStorage.getItem(key);
            if (value !== null) legacySettings[key] = value;
        }
        data = await invoke<Configuration>("load_configuration", { legacy: profiles, settings: legacySettings });
    }
    if (!data.profiles || !data.settings) throw new Error("Configuration could not be initialized.");
    revision = data.revision;
    preferences = data.settings;
    const window = getCurrentWindow();
    if (data.migrateOnly) {
        await window.close();
        return null;
    }
    await window.onCloseRequested(async event => {
        try { await flushConfiguration(); }
        catch { event.preventDefault(); }
    });
    return data.profiles;
}
