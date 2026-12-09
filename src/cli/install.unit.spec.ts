import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    addToPath,
    binDir,
    installDir,
    installedCommand,
    oldCopies,
    onPath,
    removeOldCopies,
    runsFromInstallDir,
} from "./install";

const homepage = "https://app.fastploy.com";

/** A home with Node versions as fnm and nvm keep them, and the Node running the CLI elsewhere. */
function computer() {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "fastploy-install-")));
    const fnm = (version: string) =>
        path.join(home, ".local", "share", "fnm", "node-versions", version, "installation");
    const nvm = (version: string) => path.join(home, ".nvm", "versions", "node", version);
    const running = path.join(home, "node");
    for (const prefix of [fnm("v26.9.0"), fnm("v24.21.0"), nvm("v22.12.0"), running])
        mkdirSync(path.join(prefix, "bin"), { recursive: true });
    const place = { home, env: {}, platform: "linux" as const, execPath: path.join(running, "bin", "node") };
    return { home, fnm, nvm, running, place };
}

/** A package npm installed globally at a prefix, with its command linked as npm links it. */
function globalCopy(prefix: string, manifest: object) {
    const dir = path.join(prefix, "lib", "node_modules", "fastploy");
    mkdirSync(dir, { recursive: true });
    mkdirSync(path.join(prefix, "bin"), { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fastploy", ...manifest }));
    symlinkSync("../lib/node_modules/fastploy/fastploy.mjs", path.join(prefix, "bin", "fastploy"));
    return dir;
}

describe("the CLI's own directory", () => {
    it("is ~/.fastploy, or FASTPLOY_HOME, with commands in bin except on Windows", () => {
        const place = { home: "/home/ada", env: {}, platform: "linux" as const };
        expect(installDir(place)).toBe("/home/ada/.fastploy");
        expect(installedCommand(place)).toBe("/home/ada/.fastploy/bin/fastploy");
        expect(installDir({ ...place, env: { FASTPLOY_HOME: "/opt/fp" } })).toBe("/opt/fp");
        const windows = { home: "C:\\Users\\ada", env: { FASTPLOY_HOME: "C:\\fp" }, platform: "win32" as const };
        expect(binDir(windows)).toBe("C:\\fp");
        expect(installedCommand(windows)).toBe(path.join("C:\\fp", "fastploy.cmd"));
    });

    it("tells the copy in it from one in a Node version's global folder", () => {
        const { place, home, fnm } = computer();
        const own = path.join(home, ".fastploy", "lib", "node_modules", "fastploy");
        mkdirSync(own, { recursive: true });
        expect(runsFromInstallDir(place, own)).toBe(true);
        expect(runsFromInstallDir(place, globalCopy(fnm("v26.9.0"), { version: "0.32.2", homepage }))).toBe(false);
        // A sibling directory whose name starts the same is not inside it.
        expect(runsFromInstallDir(place, path.join(home, ".fastploy-old", "fastploy"))).toBe(false);
    });

    it("finds and removes the older copies every Node version kept, and nothing that is not Fastploy's", async () => {
        const { place, fnm, nvm, running } = computer();
        const fnmCopy = globalCopy(fnm("v26.9.0"), { version: "0.32.2", homepage });
        const nvmCopy = globalCopy(nvm("v22.12.0"), { version: "0.21.4", homepage });
        const runningCopy = globalCopy(running, { version: "0.36.1", homepage });
        const someoneElse = globalCopy(fnm("v24.21.0"), { version: "1.0.0", homepage: "https://example.com" });

        expect((await oldCopies(place)).map(({ version }) => version).sort()).toEqual(["0.21.4", "0.32.2", "0.36.1"]);
        const { removed, failed } = await removeOldCopies(place);
        expect(removed.map(({ dir }) => dir).sort()).toEqual([fnmCopy, nvmCopy, runningCopy].sort());
        expect(failed).toEqual([]);
        for (const dir of [fnmCopy, nvmCopy, runningCopy]) expect(existsSync(dir)).toBe(false);
        expect(existsSync(path.join(fnm("v26.9.0"), "bin", "fastploy"))).toBe(false);
        expect(existsSync(someoneElse)).toBe(true);
        expect(await oldCopies(place)).toEqual([]);
    });

    it("leaves a command of the same name that does not launch Fastploy, and the CLI's own directory", async () => {
        const { place, home, fnm } = computer();
        const prefix = fnm("v26.9.0");
        const dir = path.join(prefix, "lib", "node_modules", "fastploy");
        mkdirSync(dir, { recursive: true });
        writeFileSync(
            path.join(dir, "package.json"),
            JSON.stringify({ name: "fastploy", version: "0.30.0", homepage }),
        );
        writeFileSync(path.join(prefix, "bin", "fastploy"), "#!/bin/sh\necho mine\n");
        // The CLI's own directory, at the npm prefix of the Node that runs it, is never an old copy.
        const own = path.join(home, ".fastploy");
        globalCopy(own, { version: "0.36.2", homepage });
        const fromOwn = { ...place, execPath: path.join(own, "bin", "node") };

        await removeOldCopies(fromOwn);
        expect(existsSync(dir)).toBe(false);
        expect(readFileSync(path.join(prefix, "bin", "fastploy"), "utf8")).toContain("echo mine");
        expect(existsSync(path.join(own, "lib", "node_modules", "fastploy"))).toBe(true);
    });

    // Root may delete anything, so only another user sees the refusal.
    it.skipIf(process.getuid?.() === 0)("reports a copy it may not delete", async () => {
        const { place, fnm } = computer();
        const dir = globalCopy(fnm("v26.9.0"), { version: "0.32.2", homepage });
        const modules = path.dirname(dir);
        chmodSync(modules, 0o555);
        try {
            const { removed, failed } = await removeOldCopies(place);
            expect(removed).toEqual([]);
            expect(failed.map((copy) => copy.dir)).toEqual([dir]);
        } finally {
            chmodSync(modules, 0o755);
        }
    });
});

describe("PATH", () => {
    it("adds the CLI's commands to the shell's startup file once, after what version managers add", async () => {
        const { home } = computer();
        const zshrc = path.join(home, ".zshrc");
        writeFileSync(zshrc, 'eval "$(fnm env --use-on-cd)"');
        const place = { home, env: { SHELL: "/bin/zsh", PATH: "/usr/bin" }, platform: "linux" as const };
        expect(await addToPath(place)).toEqual({
            onPath: false,
            file: zshrc,
            line: 'export PATH="$HOME/.fastploy/bin:$PATH"',
        });
        await addToPath(place);
        expect(readFileSync(zshrc, "utf8")).toBe(
            'eval "$(fnm env --use-on-cd)"\n\n# Fastploy CLI\nexport PATH="$HOME/.fastploy/bin:$PATH"\n',
        );

        const bin = path.join(home, ".fastploy", "bin");
        mkdirSync(bin, { recursive: true });
        const found = { ...place, env: { ...place.env, PATH: `/usr/bin:${bin}` } };
        expect(onPath(found)).toBe(true);
        expect(await addToPath(found)).toEqual({ onPath: true });
    });

    it("uses fish's own way, ~/.profile for other shells, and changes nothing when asked not to or on Windows", async () => {
        const { home } = computer();
        const fish = await addToPath({ home, env: { SHELL: "/usr/bin/fish" }, platform: "linux" });
        expect(fish).toMatchObject({ file: path.join(home, ".config", "fish", "conf.d", "fastploy.fish") });
        expect(readFileSync(path.join(home, ".config", "fish", "conf.d", "fastploy.fish"), "utf8")).toContain(
            "fish_add_path $HOME/.fastploy/bin",
        );
        expect(await addToPath({ home, env: { SHELL: "/bin/dash" }, platform: "linux" })).toMatchObject({
            file: path.join(home, ".profile"),
        });
        const elsewhere = {
            home,
            env: { FASTPLOY_HOME: "/opt/fp", FASTPLOY_NO_MODIFY_PATH: "1" },
            platform: "linux" as const,
        };
        expect(await addToPath(elsewhere)).toEqual({ onPath: false, line: 'export PATH="/opt/fp/bin:$PATH"' });
        expect(await addToPath({ home, env: {}, platform: "win32" })).toMatchObject({ onPath: false });
        expect(existsSync(path.join(home, ".bashrc"))).toBe(false);
    });
});
