import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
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

test("desktop preview, backup, and selected-file restore with real Restic", async t => {
    assert.equal(process.platform, "linux", "This smoke test uses the Linux WebKitWebDriver.");
    const application = resolve(process.env.RBACKUP_TEST_APP ?? "src-tauri/target/debug/rbackup");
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
    restic("init");
    const port = await freePort();
    let nativePort = await freePort();
    while (nativePort === port) nativePort = await freePort();
    const driver = spawn("tauri-driver", ["--port", String(port), "--native-port", String(nativePort)], { env, stdio: "inherit" });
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
            capabilities: { alwaysMatch: { "tauri:options": { application } } },
        });
        session = result.sessionId;
        await command("/window/rect", "POST", { width: 1100, height: 760 });
        await waitFor("workspace", () => execute('return !!document.querySelector("header .header-repository select")'));
        await execute(`localStorage.setItem("restic-profiles", JSON.stringify([arguments[0]]));`, {
            id: "desktop-smoke", name: "Desktop smoke", repository, passwordFile, sources: source, excludes: "", tags: "",
        });
        await command("/refresh", "POST", {});
        await waitFor("repository reconnect", () => execute('return document.querySelector(".profile-connection")?.textContent.trim() === "Connected"'));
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
        await command("/refresh", "POST", {});
        await nav("Logs");
        await waitFor("persisted backup history after reload", async () => (await historyRows()).length === 1);


        await rm(selectedFile);
        await rm(otherFile);
        await nav("Snapshots");
        const filter = await command("/element", "POST", { using: "css selector", value: 'input[aria-label="Filter snapshots"]' });
        await command(`/element/${filter[elementKey]}/value`, "POST", { text: source });
        await browseSnapshot();
        await waitFor("Browse workspace", () => execute(`
            return document.querySelector(".breadcrumb").textContent.replace(/\\s+/g, " ").trim() === "Workspace / Snapshots / Browse"
                && !!document.querySelector(".main-content .snapshot-browser-page")
                && document.activeElement === document.querySelector("#snapshot-tab-browser");
        `));
        await click("css selector", ".breadcrumb button");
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
        await click("css selector", ".breadcrumb button");
        await nav("Repository");
        await fill("Repository password", "wrong password");
        await connectRepository();
        await status("could not be opened with this password");
        assert.equal(await execute('return JSON.parse(localStorage.getItem("restic-profiles"))[0].passwordFile'), passwordFile);
        await fill("Repository password", "disposable test password");
        await connectRepository();
        await status("Repository connected.");
        const verified = await execute('return JSON.parse(localStorage.getItem("restic-profiles"))[0]');
        assert.equal(verified.managedPassword, true);
        assert.notEqual(verified.passwordFile, passwordFile);
        assert.equal(await readFile(verified.passwordFile, "utf8"), "disposable test password");

        await button("+ New repository");
        const emptyRepository = join(fixture, "passwordless");
        await fill("Repository location", emptyRepository);
        await connectRepository();
        await dialogButton("Cancel");
        await assert.rejects(readFile(join(emptyRepository, "config")), { code: "ENOENT" });
        await connectRepository();
        await dialogButton("Create without a password");
        await status("Repository created and connected.");
        assert.equal(await execute('return JSON.parse(localStorage.getItem("restic-profiles")).at(-1).noPassword'), true);
        await command("/refresh", "POST", {});
        await waitFor("repository reconnect", () => execute('return document.querySelector(".profile-connection")?.textContent.trim() === "Connected"'));

        await button("+ New repository");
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
        await waitFor("repository reconnect", () => execute('return document.querySelector(".profile-connection")?.textContent.trim() === "Connected"'));
    } finally {
        if (session) await command("", "DELETE").catch(() => {});
        driver.kill();
        await driverExit;
    }
});
