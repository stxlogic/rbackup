import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const elementKey = "element-6066-11e4-a52e-4f735466cecf";

async function freePort() {
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

async function waitFor(description, read) {
    const deadline = Date.now() + 25_000;
    do {
        const value = await read();
        if (value) return value;
        await delay(100);
    } while (Date.now() < deadline);
    assert.fail(`Timed out waiting for ${description}`);
}

const appImage = process.env.RBACKUP_APPIMAGE === "1";
const startupOnly = process.env.RBACKUP_STARTUP_ONLY === "1";
test(startupOnly ? "desktop startup and sidebar interaction" : "desktop preview, backup, and selected-file restore with real Restic", async t => {
    assert.equal(process.platform, "linux", "This smoke test uses the Linux WebKitWebDriver.");
    const application = resolve(appImage
        ? `src-tauri/target/release/bundle/appimage/rbackup_${process.env.npm_package_version}_amd64.AppImage`
        : process.env.RBACKUP_TEST_APP ?? "src-tauri/target/debug/rbackup");
    const fixture = await realpath(await mkdtemp(join(tmpdir(), "rbackup-desktop-")));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    const source = join(fixture, "source");
    const repository = join(fixture, "repository");
    const passwordFile = join(fixture, "password");
    const destination = join(fixture, "restore");
    await mkdir(source);
    const selectedFile = join(source, "selected.txt");
    const otherFile = join(source, "other.txt");
    await writeFile(selectedFile, "desktop smoke test bytes\n");
    await writeFile(otherFile, "do not restore me\n");
    await writeFile(passwordFile, "disposable test password", { mode: 0o600 });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("RESTIC_")));
    Object.assign(env, {
        HOME: fixture, XDG_CONFIG_HOME: join(fixture, "config"), XDG_DATA_HOME: join(fixture, "data"),
        XDG_CACHE_HOME: join(fixture, "cache"), XDG_STATE_HOME: join(fixture, "state"),
    });
    const restic = (...args) => execFileSync("restic", ["--repo", repository, "--password-file", passwordFile, "--json", ...args], { env, encoding: "utf8", timeout: 25_000 });
    if (appImage) {
        delete env.WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS;
        Object.assign(env, { WEBKIT_FORCE_SANDBOX: "1", GDK_BACKEND: "x11", WEBKIT_DISABLE_DMABUF_RENDERER: "1" });
    }
    if (!startupOnly) restic("init");
    const port = await freePort();
    let nativePort = await freePort();
    while (nativePort === port) nativePort = await freePort();
    const webkit = process.env.RBACKUP_WEBKIT_DRIVER ?? (appImage ? "WebKitWebDriver" : undefined);
    if (webkit) env.TAURI_WEBVIEW_AUTOMATION = "true";
    const driver = spawn(webkit || "tauri-driver", webkit ? [`--port=${port}`] : ["--port", String(port), "--native-port", String(nativePort)], { env, stdio: "inherit", detached: appImage });
    const driverExit = new Promise(resolve => {
        driver.once("error", resolve);
        driver.once("exit", (code, signal) => resolve(new Error(`tauri-driver exited (${code ?? signal})`)));
    });
    let session;
    const call = async (path, method = "GET", body) => {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
            method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
        });
        const { value } = await response.json();
        if (!response.ok) throw new Error(value.message, { cause: value.error });
        return value;
    };
    const command = (path, method, body) => call(`/session/${session}${path}`, method, body);
    const execute = (script, ...args) => command("/execute/sync", "POST", { script, args });
    const click = async (using, value) => {
        const elements = await waitFor(value, async () => {
            const found = await command("/elements", "POST", { using, value });
            return found.length ? found : null;
        });
        await command(`/element/${elements[0][elementKey]}/click`, "POST", {});
    };
    const button = name => click("xpath", `//main//button[starts-with(normalize-space(.), "${name}") and not(@disabled)]`);
    const browseSnapshot = async () => {
        await click("css selector", '.snapshot-history-row button[title="Snapshot actions"]');
        await button("Browse / restore");
    };
    const fill = async (label, text) => {
        const input = await command("/element", "POST", { using: "xpath", value: `//label[starts-with(normalize-space(.), "${label}")]/input` });
        await command(`/element/${input[elementKey]}/clear`, "POST", {});
        await command(`/element/${input[elementKey]}/value`, "POST", { text });
    };
    const connectRepository = () => click("xpath", '//section//button[normalize-space(.)="Connect repository" and not(@disabled)]');
    const dialogButton = name => click("xpath", `//dialog[@open]//button[normalize-space(.)="${name}"]`);
    const nav = name => click("xpath", `//aside[contains(@class,"desktop-sidebar")]//button[contains(normalize-space(.), "${name}")]`);
    const status = text => waitFor(text, () => execute('return Array.from(document.querySelectorAll("main .action-feedback")).some(el => el.textContent.includes(arguments[0]))', text));

    try {
        await Promise.race([
            waitFor("WebDriver server", () => call("/status").then(result => result.ready).catch(() => false)),
            driverExit.then(error => { throw error; }),
        ]);
        const result = await call("/session", "POST", {
            capabilities: { alwaysMatch: webkit ? { "webkitgtk:browserOptions": { binary: application } } : { "tauri:options": { application } } },
        });
        session = result.sessionId;
        await command("/window/rect", "POST", { width: 1100, height: 760 });
        await waitFor("workspace", () => execute('return !!document.querySelector(".window-titlebar .repository-select button")'));
        for (const width of [640, 721, 900, 1280, 1100]) {
            await command("/window/rect", "POST", { width, height: 760 });
            await waitFor("window resize", () => execute("return innerWidth === arguments[0]", width));
            const header = width <= 720 ? ".workspace-header" : ".window-titlebar";
            assert.ok(await execute(`
                const bar = document.querySelector(arguments[0]);
                const selector = bar.querySelector(".themed-select-trigger").getBoundingClientRect();
                return selector.width >= 90 && bar.scrollWidth <= bar.clientWidth + 1
                    && [...document.querySelectorAll(".window-titlebar [data-tauri-drag-region]")].some(el => el.offsetWidth >= 28);
            `, header), `titlebar at ${width}px`);
        }
        for (const compact of [true, false]) {
            await click("css selector", ".desktop-sidebar .sidebar-toggle");
            await waitFor("sidebar alignment", () => execute(`
                const left = selector => document.querySelector(selector).getBoundingClientRect().left;
                return document.querySelector(".app-shell").classList.contains("compact-sidebar") === arguments[0]
                    && Math.abs(left(".window-titlebar .repository-select") - left("main h1")) < 1;
            `, compact));
        }
        if (startupOnly) return;
        for (const theme of ["Light", "Dark", "Slate"]) {
            await click("css selector", ".window-titlebar .theme-trigger");
            await click("xpath", `//div[contains(@class,"window-titlebar")]//button[normalize-space(.)="${theme}"]`);
            await click("css selector", ".window-titlebar .theme-trigger");
            assert.ok(await execute(`
                const menu = document.querySelector(".theme-menu:popover-open");
                const item = menu.querySelector("button");
                item.focus();
                item.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowDown", bubbles:true}));
                return getComputedStyle(item).color === getComputedStyle(document.documentElement).color
                    && document.activeElement === item.nextElementSibling;
            `), theme);
            await click("css selector", ".window-titlebar .theme-trigger");
        }
        // Simulate a pre-upgrade installation in the disposable WebDriver home.
        const config = join(fixture, "config", "rbackup");
        const repositories = async () => JSON.parse(await readFile(join(config, "repositories.json"), "utf8")).repositories;
        assert.deepEqual((await readdir(config)).sort(), ["profiles.json", "repositories.json", "window-geometry.json"]);
        await fill("Repository location", join(fixture, "unfinished"));
        await delay(600);
        assert.deepEqual(await repositories(), []);
        await rename(join(config, "profiles.json"), join(fixture, "fresh-profiles.json"));
        await rename(join(config, "repositories.json"), join(fixture, "fresh-repositories.json"));
        await rename(join(fixture, "data", "com.michael.backup-manager", "settings"), join(fixture, "fresh-settings"));
        await execute(`localStorage.setItem("restic-profiles", JSON.stringify([arguments[0]]));`, {
            id: "desktop-smoke", name: "Desktop smoke", repository, passwordFile, sources: source, excludes: "", tags: "",
        });
        await command("/refresh", "POST", {});
        await waitFor("repository reconnect", () => execute('return document.querySelector(".profile-connection")?.textContent.trim() === "Repository Connected"'));
        await writeFile(passwordFile, "rejected password");
        await command("/refresh", "POST", {});
        await status("could not be opened with this password");
        await waitFor("password recovery focus", () => execute('return document.activeElement.matches(".repository-password:enabled")'));
        await click("xpath", '//section//button[normalize-space(.)="Cancel"]');
        await writeFile(passwordFile, "disposable test password");
        await rename(repository, repository + "-offline");
        await command("/refresh", "POST", {});
        await status("No repository found");
        await button("Edit");
        await fill("Repository name", "Offline rename");
        await button("Save");
        await waitFor("rename without reconnect", async () => (await repositories())[0].name === "Offline rename");
        await rename(repository + "-offline", repository);
        await nav("Overview");
        await click("css selector", ".window-titlebar .titlebar-connect");
        await waitFor("retry in place", () => execute('return document.querySelector(".profile-connection")?.textContent.trim() === "Repository Connected"'));
        assert.equal(await execute('return document.querySelector("main h1").textContent'), "Backup overview");
        await nav("Repository");
        await button("Edit");
        await fill("Repository location", join(fixture, "discard"));
        assert.equal(await execute('return document.querySelector(".repository-password").placeholder'), "");
        await click("xpath", '//section//button[normalize-space(.)="Cancel"]');
        assert.equal(await execute('return document.querySelector(".repository-location input:disabled").value'), repository);
        const toggleReadOnly = async enabled => {
            await button("Edit");
            await click("css selector", 'main input[role="switch"]');
            assert.equal(!!(await repositories())[0].readOnly, !enabled);
            await button("Save");
            await waitFor("read-only setting", async () => (await repositories())[0].readOnly === enabled);
        };
        await toggleReadOnly(true);
        await nav("Backup");
        assert.equal(await execute('return document.querySelectorAll("#backup-panel-backup textarea:disabled").length'), 3);
        await nav("Maintenance");
        const maintenanceTab = view => click("css selector", "#maintenance-tab-" + view);
        const activeMaintenance = () => execute('return document.querySelector("[id^=maintenance-tab-][aria-selected=true]")?.id');
        assert.equal(await activeMaintenance(), "maintenance-tab-manual");
        await maintenanceTab("manual");
        for (const [key, view] of [["ArrowRight", "automatic"], ["Home", "manual"], ["End", "repair"]]) {
            assert.equal(await execute(`
                document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: arguments[0], bubbles: true }));
                return document.activeElement.id;
            `, key), "maintenance-tab-" + view);
            assert.equal(await activeMaintenance(), "maintenance-tab-" + view);
        }
        const repair = "#maintenance-panel-repair";
        assert.equal(await execute('return document.querySelectorAll("#maintenance-panel-repair details:not([open])").length'), 4);
        assert.ok(await execute('return document.querySelector("#maintenance-panel-repair textarea").matches(":disabled")'));
        await maintenanceTab("automatic");
        assert.ok(await execute('return document.querySelector("#maintenance-panel-automatic input").matches(":disabled")'));
        await nav("Repository");
        await toggleReadOnly(false);
        await nav("Backup");
        await button("Preview backup");
        await status("No snapshot was created.");
        assert.deepEqual(JSON.parse(restic("snapshots")) ?? [], []);

        await click("css selector", 'main .form-card input[role="switch"]');
        await button("Back up now");
        await status("Backup completed.");
        assert.equal(JSON.parse(restic("snapshots")).length, 1);
        await nav("Logs");
        await waitFor("backup summary in Logs", () => execute('return !!document.querySelector(".output-card pre")?.textContent.includes("Summary")'));
        const historyRows = () => execute(`return Array.from(
            document.querySelectorAll('[aria-labelledby="backup-history"] .activity'),
            row => row.textContent
        )`);
        await waitFor("manual backup history", async () => (await historyRows()).length);
        assert.match((await historyRows()).join("\n"), /Manual.*Backup completed/);
        assert.equal((await historyRows()).length, 1, "dry runs do not enter backup history");
        const longHost = "backup-" + "workstation".repeat(6) + "-east";
        restic("backup", "--host", longHost, source);
        await command("/refresh", "POST", {});
        await nav("Logs");
        await waitFor("persisted backup history after reload", async () => (await historyRows()).length === 1);


        await rm(selectedFile);
        await rm(otherFile);
        await nav("Snapshots");
        await waitFor("snapshot list", () => execute('return !!document.querySelector(".snapshot-history-row") && document.querySelector(".snapshot-filter input").matches(":enabled")'));
        const filter = await command("/element", "POST", { using: "css selector", value: 'input[aria-label="Filter snapshots"]' });
        await command(`/element/${filter[elementKey]}/value`, "POST", { text: source });
        await browseSnapshot();
        await waitFor("Browse workspace", () => execute(`
            return document.querySelector("#snapshot-tab-browser").getAttribute("aria-selected") === "true"
                && !!document.querySelector(".main-content .snapshot-browser-page")
                && document.activeElement === document.querySelector("#snapshot-tab-browser");
        `));
        for (const view of ["browser", "find"]) {
            if (view === "find") await click("css selector", "#snapshot-tab-find");
            const picker = `#snapshot-panel-${view} button[aria-label="Snapshot"]`;
            for (const width of [1100, 760, 640, 1280]) {
                await command("/window/rect", "POST", { width, height: 760 });
                await waitFor("snapshot picker ready", () => execute(
                    'return innerWidth === arguments[0] && document.querySelector(arguments[1]).matches(":enabled")', width, picker));
                await click("css selector", picker);
                await waitFor("snapshot menu", () => execute('return !!document.querySelector(".option-menu:popover-open")'));
                const clipped = await execute(`
                    const trigger = document.querySelector(arguments[0]);
                    const menu = document.getElementById(trigger.getAttribute("aria-controls"));
                    const options = [...menu.querySelectorAll("button")];
                    const option = options.find(item => item.textContent.includes(arguments[1]));
                    if (!option || options.length !== 2) return ["missing snapshot"];
                    const overflow = el => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
                    const failures = [];
                    if (menu.scrollWidth > menu.clientWidth + 1 || options.some(overflow)) failures.push("options");
                    if (overflow(trigger) || overflow(trigger.querySelector("span"))) failures.push("selection");
                    option.click();
                    return failures;
                `, picker, longHost);
                assert.deepEqual(clipped, [], `${view} at ${width}px clipped ${clipped}`);
                await waitFor("full selected snapshot", () => execute(`
                    const span = document.querySelector(arguments[0] + " span");
                    return span.textContent.includes(arguments[1]) && span.scrollWidth <= span.clientWidth + 1;
                `, picker, longHost));
            }
        }
        await command("/window/rect", "POST", { width: 1100, height: 760 });
        await click("css selector", "#snapshot-tab-history");
        assert.equal(await execute('return document.querySelector(".snapshot-filter input").value'), source);
        await browseSnapshot();
        await waitFor("collapsed snapshot root", () => execute(`
            return !!document.querySelector('[data-tree-path="/"][aria-expanded="false"]')
                && document.querySelectorAll(".browser-files [role=treeitem]").length === 1;
        `));
        await click("css selector", '[data-tree-path="/"][aria-expanded="false"] > .tree-row .tree-toggle');
        for (const path of source.slice(1).split("/").map((_, i, parts) => "/" + parts.slice(0, i + 1).join("/"))) {
            await click("css selector", `[data-tree-path="${path}"][aria-expanded="false"] > .tree-row .tree-toggle`);
        }
        await click("css selector", `[data-tree-path="${selectedFile}"] > .tree-row input[type="checkbox"]`);
        const input = await command("/element", "POST", { using: "css selector", value: ".browser-restore input" });
        await command(`/element/${input[elementKey]}/value`, "POST", { text: destination });
        await button("Restore selected");
        await waitFor("verified restore", () => execute('return !!document.querySelector(".browser-restore .status-success")'));
        assert.equal(await readFile(join(destination, selectedFile.slice(1)), "utf8"), "desktop smoke test bytes\n");
        await assert.rejects(readFile(join(destination, otherFile.slice(1))), { code: "ENOENT" });
        await click("css selector", "#snapshot-tab-history");
        await nav("Maintenance");
        const snapshotIds = () => JSON.parse(restic("snapshots")).map(snapshot => snapshot.id).sort();
        const beforeMaintenance = snapshotIds();
        await maintenanceTab("repair");
        await click("css selector", repair + " details:nth-of-type(2) summary");
        const packIds = await command("/element", "POST", { using: "css selector", value: repair + " textarea" });
        await command(`/element/${packIds[elementKey]}/value`, "POST", { text: "a".repeat(64) });
        await fill("Type REPAIR PACKS", "REPAIR PACKS");
        await click("css selector", repair + " details:nth-of-type(4) summary");
        assert.equal(await execute('return document.querySelector("#maintenance-panel-repair details:last-of-type input").value'), "");
        await maintenanceTab("manual");
        const hasConfirmation = () => execute('return !!document.querySelector("#maintenance-panel-manual .actions input")');
        assert.equal(await hasConfirmation(), false);
        await button("Preview retention");
        await waitFor("retention confirmation", hasConfirmation);
        await status("No snapshots would be removed.");
        await button("Review in Logs");
        await nav("Maintenance");
        assert.equal(await hasConfirmation(), true);
        await fill("Keep last", "2");
        assert.equal(await hasConfirmation(), false);
        await button("Prune repository");
        await dialogButton("Cancel");
        assert.deepEqual(snapshotIds(), beforeMaintenance);
        await nav("Repository");
        await button("Edit");
        await fill("Repository location", join(fixture, "missing"));
        await connectRepository();
        await dialogButton("Cancel");
        assert.equal(await execute('return document.querySelector(".profile-connection").textContent.trim()'), "Repository Connected");
        assert.equal((await repositories())[0].location, repository);
        await fill("Repository location", repository);
        await fill("Repository password", "wrong password");
        await connectRepository();
        await status("could not be opened with this password");
        assert.equal((await repositories())[0].passwordFile, passwordFile);
        assert.equal(await execute('return document.querySelector(".profile-connection").textContent.trim()'), "Repository Connected");
        await fill("Repository password", "disposable test password");
        await connectRepository();
        await status("Repository connected.");
        const verified = (await repositories())[0];
        assert.equal(verified.managedPassword, true);
        assert.equal(await execute('return JSON.parse(localStorage.getItem("restic-profiles"))[0].passwordFile'), passwordFile);
        await execute('localStorage.clear()');
        assert.notEqual(verified.passwordFile, passwordFile);
        assert.equal(await readFile(verified.passwordFile, "utf8"), "disposable test password");

        await click("css selector", ".window-titlebar .header-repository > button");
        await waitFor("new profile draft", () => execute('return document.querySelector(".repository-location input:enabled")?.value === ""'));
        await click("xpath", '//section//button[normalize-space(.)="Cancel"]');
        assert.equal((await repositories()).length, 1);
        await click("css selector", ".window-titlebar .header-repository > button");
        const emptyRepository = join(fixture, "passwordless");
        await fill("Repository location", emptyRepository);
        await connectRepository();
        await dialogButton("Cancel");
        await assert.rejects(readFile(join(emptyRepository, "config")), { code: "ENOENT" });
        await connectRepository();
        await dialogButton("Create without a password");
        await status("Repository created and connected.");
        assert.equal((await repositories()).at(-1).noPassword, true);
        await command("/refresh", "POST", {});
        await waitFor("repository reconnect", () => execute('return document.querySelector(".profile-connection")?.textContent.trim() === "Repository Connected"'));

        await click("css selector", ".window-titlebar .header-repository > button");
        await waitFor("new profile draft", () => execute('return document.querySelector(".repository-location input:enabled")?.value === ""'));
        const protectedRepository = join(fixture, "protected");
        await fill("Repository location", protectedRepository);
        await fill("Repository password", "  keep surrounding spaces  ");
        const managedDirectory = join(fixture, ".local", "share", "tauri-backup-manager", "passwords");
        const movedDirectory = `${managedDirectory}-saved`;
        await rename(managedDirectory, movedDirectory);
        try {
            await writeFile(managedDirectory, "block credential storage");
            await connectRepository();
            await dialogButton("Create repository");
            await status("Could not create password directory");
            await assert.rejects(readFile(join(protectedRepository, "config")), { code: "ENOENT" });
        } finally {
            await rm(managedDirectory);
            await rename(movedDirectory, managedDirectory);
        }
        await connectRepository();
        await dialogButton("Create repository");
        await status("Repository created and connected.");
        await command("/refresh", "POST", {});
        await waitFor("repository reconnect", () => execute('return document.querySelector(".profile-connection")?.textContent.trim() === "Repository Connected"'));
        const profilePath = join(config, "profiles.json");
        const persisted = JSON.parse(await readFile(profilePath, "utf8"));
        assert.equal(persisted.profiles.length, 3);
        assert.equal(persisted.profiles[0].id, "desktop-smoke");
        assert.deepEqual(persisted.profiles[0].sourceFiles, [source]);
        assert.deepEqual(persisted.profiles.map(p => p.repositoryIds), (await repositories()).map(r => [r.id]));
        await nav("Repository");
        await button("Edit");
        await fill("Repository name", "Unsaved draft");
        persisted.profiles[0].name = "External rename";
        await writeFile(profilePath, JSON.stringify(persisted));
        await button("Save");
        await waitFor("external edit detected", () => execute('return document.body.innerText.includes("Configuration changed on disk")'));
        assert.deepEqual(JSON.parse(await readFile(profilePath, "utf8")), persisted);
        assert.equal(await execute('return document.querySelector(".form-card > label input").value'), "Unsaved draft");
        persisted.profiles[0].repositoryIds.push(persisted.profiles[1].repositoryIds[0]);
        const unsupported = JSON.stringify(persisted);
        await writeFile(profilePath, unsupported);
        await command("/refresh", "POST", {});
        await waitFor("unsupported assignments blocked", () => execute('return document.body.innerText.includes("Cannot load configuration")'));
        assert.equal(await readFile(profilePath, "utf8"), unsupported);
    } finally {
        if (session) await command("", "DELETE").catch(() => {});
        // The AppImage launcher can exit before its WebKit application.
        if (appImage && driver.pid) {
            try { process.kill(-driver.pid, "SIGTERM"); } catch (error) {
                if (error.code !== "ESRCH") throw error;
            }
        } else driver.kill();
        await driverExit;
    }
});
