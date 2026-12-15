#!/usr/bin/env node
// Drill guests: privileged Incus system containers with nesting, or virtual machines that boot their release's own
// kernel (--vm, where the test bed has /dev/kvm), from an Ubuntu image (26.04 unless --image says another), created
// and destroyed per job on the test bed that tools/drills/test-bed.sh sets up. Containers, kernel WireGuard, nftables
// with NFLOG, loop devices, XFS reflink, FIFREEZE and FICLONE all work inside them.
//
//   guest.mjs create <name> --bridge <bridge> [--image ubuntu/26.04] [--vm] [--root-size 10GiB] [--root-fs ext4|xfs]
//                    [--cpus 2] [--memory 2GiB] [--device <size>] [--job <id>]
//   guest.mjs exec <name> [--cwd <dir>] [--env KEY=VALUE]... -- <command> [args...]
//   guest.mjs exec-test <name> <binary> [args...]   for go test -exec: runs a test binary as root in the guest
//   guest.mjs push <name> <directory> <guest directory>
//   guest.mjs destroy <name>...
//   guest.mjs reap [--keep-job <id>] [--older-than <minutes>] [--only-jobs <prefix,...>]
//                                                    every drill guest but the job's (only matching jobs' guests older
//                                                    than that, when given), then leaked loops and volumes
//   guest.mjs list
//
// Loop devices are global to the kernel: a loop a guest attached outlives the guest, and its root volume cannot be
// deleted while the loop holds a file on it. destroy and reap therefore detach, deepest first, every loop device whose
// backing file lives on the guest's volumes, then delete the guest and its storage volumes.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { incusQuery, run, runInteractive, runMain, UsageError, waitFor } from "./host.mjs";
import { bridges } from "./net.mjs";

const usage = `Usage:
  guest.mjs create <name> --bridge <${bridges.map((bridge) => bridge.name).join("|")}> [--image ubuntu/26.04] [--vm]
                   [--root-size 10GiB] [--root-fs ext4|xfs] [--cpus 2] [--memory 2GiB] [--device <size>] [--job <id>]
  guest.mjs exec <name> [--cwd <dir>] [--env KEY=VALUE]... -- <command> [args...]
  guest.mjs exec-test <name> <binary> [args...]
  guest.mjs push <name> <directory> <guest directory>
  guest.mjs destroy <name>...
  guest.mjs reap [--keep-job <id>]
  guest.mjs list`;

/** The releases a guest may run: the supported ones, and 22.04 to prove the preflight refuses it. */
export const images = ["ubuntu/22.04", "ubuntu/24.04", "ubuntu/26.04"];
// The storage pool and its LVM volume group share the name; test-bed.sh creates both.
const pool = "drill";
const deviceInGuest = "/dev/disk/by-id/fastploy-drill-dev";

const namePattern = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/;
const sizePattern = /^[1-9]\d{0,5}(MiB|GiB)$/;
const jobPattern = /^[A-Za-z0-9._-]{1,64}$/;

function guestName(name) {
    if (!namePattern.test(name ?? "")) {
        throw new UsageError(
            `Guest names are 2 to 40 lowercase letters, digits and dashes: ${name ?? "(none)"}.`,
            usage,
        );
    }
    return name;
}

function option(value, pattern, message) {
    if (!pattern.test(value)) throw new UsageError(message, usage);
    return value;
}

/** `option` for a value that may be left out. */
const optional = (value, pattern, message) => (value === undefined ? undefined : option(value, pattern, message));

/** Parses and checks `create`'s arguments; every value is validated before Incus sees it. */
export function parseCreate(args) {
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
            bridge: { type: "string" },
            image: { type: "string", default: "ubuntu/26.04" },
            vm: { type: "boolean", default: false },
            "root-size": { type: "string", default: "10GiB" },
            "root-fs": { type: "string", default: "ext4" },
            cpus: { type: "string", default: "2" },
            memory: { type: "string", default: "2GiB" },
            device: { type: "string" },
            job: { type: "string", default: "manual" },
        },
    });
    if (positionals.length !== 1) throw new UsageError("create takes exactly one guest name.", usage);
    const bridge = bridges.find((entry) => entry.name === values.bridge);
    if (!bridge)
        throw new UsageError(`--bridge must be one of the drill bridges, not ${values.bridge ?? "(none)"}.`, usage);
    if (!["ext4", "xfs"].includes(values["root-fs"])) throw new UsageError("--root-fs is ext4 or xfs.", usage);
    if (!images.includes(values.image)) throw new UsageError(`--image is one of ${images.join(", ")}.`, usage);
    // A virtual machine's root is its image's own disk, and a named device would need a path of its own.
    if (values.vm && (values["root-fs"] !== "ext4" || values.device))
        throw new UsageError("--vm takes neither --root-fs nor --device.", usage);
    return {
        name: guestName(positionals[0]),
        bridge,
        image: values.image,
        vm: values.vm,
        rootSize: option(values["root-size"], sizePattern, "--root-size is a size like 10GiB."),
        rootFs: values["root-fs"],
        cpus: option(values.cpus, /^([1-9]|1[0-6])$/, "--cpus is 1 to 16."),
        memory: option(values.memory, sizePattern, "--memory is a size like 2GiB."),
        device: optional(values.device, sizePattern, "--device is a size."),
        job: option(values.job, jobPattern, "--job is up to 64 letters, digits, dots, dashes and underscores."),
    };
}

/** The `incus init` arguments of a guest: the drill profile, its labels, limits and root volume. */
export function initArguments(guest, now = new Date()) {
    return [
        "init",
        `images:${guest.image}`,
        guest.name,
        ...(guest.vm ? ["--vm", "--profile", "drill-vm"] : ["--profile", "drill"]),
        "--config",
        "user.fastploy.drill=true",
        "--config",
        `user.fastploy.job=${guest.job}`,
        "--config",
        `user.fastploy.created=${now.toISOString()}`,
        "--config",
        `limits.cpu=${guest.cpus}`,
        "--config",
        `limits.memory=${guest.memory}`,
        "--device",
        `root,size=${guest.rootSize}`,
        ...(guest.rootFs === "ext4" ? [] : ["--device", `root,initial.block.filesystem=${guest.rootFs}`]),
    ];
}

/** The guest's network card: a managed bridge by name, br-cgnat (not managed by Incus) by parent, at its MTU. */
export function nicArguments(guest) {
    const nic =
        guest.bridge.role === "cgnat"
            ? ["nictype=bridged", `parent=${guest.bridge.name}`, `mtu=${guest.bridge.mtu}`]
            : [`network=${guest.bridge.name}`];
    return ["config", "device", "add", guest.name, "eth0", "nic", "name=eth0", ...nic];
}

/** LVM doubles a dash inside a logical volume's name; Incus names volumes by their kind and project. */
export function logicalVolume(kind, name, block = false) {
    const prefix = kind === "container" ? "containers_" : "custom_default_";
    return `${pool}/${prefix}${name.replaceAll("-", "--")}${block ? ".block" : ""}`;
}

async function create(args) {
    const guest = parseCreate(args);
    const start = Date.now();
    await run("incus", initArguments(guest));
    await run("incus", nicArguments(guest));
    if (guest.device) await attachDevice(guest);
    await run("incus", ["start", guest.name]);
    // A virtual machine boots its kernel and starts its Incus agent first, slower again under nested virtualization.
    const timeoutMs = guest.vm ? 600_000 : 120_000;
    const address = await waitFor(`${guest.name}'s address`, () => guestAddress(guest.name), { timeoutMs });
    // A virtual machine's address can come from its DHCP lease before its Incus agent runs exec.
    if (guest.vm)
        await waitFor(
            `${guest.name}'s Incus agent`,
            () =>
                run("incus", ["exec", guest.name, "--", "true"]).then(
                    () => true,
                    () => undefined,
                ),
            { timeoutMs },
        );
    console.log(
        JSON.stringify({ name: guest.name, bridge: guest.bridge.name, address, seconds: (Date.now() - start) / 1000 }),
    );
    return 0;
}

// A container cannot take a custom block volume, so the volume's logical volume is activated and passed through as a
// device node at a /dev/disk/by-id path, the form the Agent requires for a named volume device.
async function attachDevice(guest) {
    const volume = `${guest.name}-dev`;
    await run("incus", [
        "storage",
        "volume",
        "create",
        pool,
        volume,
        "--type=block",
        `size=${guest.device}`,
        `user.fastploy.guest=${guest.name}`,
    ]);
    const lv = logicalVolume("custom", volume, true);
    await run("lvchange", ["--activate", "y", "--ignoreactivationskip", lv], { root: true });
    await run("incus", [
        "config",
        "device",
        "add",
        guest.name,
        "fastploy-dev",
        "unix-block",
        `source=/dev/${lv}`,
        `path=${deviceInGuest}`,
    ]);
}

/** A container's eth0 address; a virtual machine names its card itself, and reports it once its Incus agent runs. */
async function guestAddress(name) {
    const state = await incusQuery(`/1.0/instances/${name}/state`);
    const cards = Object.entries(state.network ?? {})
        .filter(([card]) => card !== "lo")
        .sort(([a], [b]) => (a === "eth0" ? -1 : b === "eth0" ? 1 : 0));
    for (const [, card] of cards) {
        const found = card.addresses?.find((entry) => entry.family === "inet" && entry.scope === "global");
        if (found) return found.address;
    }
    return undefined;
}

/** Parses `exec`'s arguments: options, then `--`, then the command as given. */
export function parseExec(args) {
    const separator = args.indexOf("--");
    if (separator < 0 || separator === args.length - 1) throw new UsageError("exec needs -- and a command.", usage);
    const { values, positionals } = parseArgs({
        args: args.slice(0, separator),
        allowPositionals: true,
        options: { cwd: { type: "string" }, env: { type: "string", multiple: true, default: [] } },
    });
    if (positionals.length !== 1) throw new UsageError("exec takes exactly one guest name.", usage);
    for (const entry of values.env) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(entry)) throw new UsageError(`--env is KEY=VALUE, not ${entry}.`, usage);
    }
    if (values.cwd !== undefined && !path.isAbsolute(values.cwd))
        throw new UsageError("--cwd is an absolute path.", usage);
    return { name: guestName(positionals[0]), cwd: values.cwd, env: values.env, command: args.slice(separator + 1) };
}

/** The `incus exec` arguments for a command in a guest. */
export function execArguments({ name, cwd, env, command }) {
    return [
        "exec",
        name,
        ...(cwd ? ["--cwd", cwd] : []),
        ...env.flatMap((entry) => ["--env", entry]),
        "--",
        ...command,
    ];
}

function exec(args) {
    return runInteractive("incus", execArguments(parseExec(args)));
}

// go test -exec runs `<this> <binary> <test flags>` from the package's directory; the job pushed the source tree to
// the same path in the guest, so the binary finds its testdata.
async function execTest([name, binary, ...testArgs]) {
    guestName(name);
    if (!binary) throw new UsageError("exec-test needs a test binary.", usage);
    // go test runs packages in parallel, and two packages can share a name.
    const target = `/tmp/fastploy-test/${randomUUID()}-${path.basename(binary)}`;
    await run("incus", ["file", "push", "--create-dirs", "--mode", "0755", binary, `${name}${target}`]);
    return runInteractive(
        "incus",
        execArguments({ name, cwd: process.cwd(), env: [], command: [target, ...testArgs] }),
    );
}

async function push([name, source, target, ...extra]) {
    guestName(name);
    if (!source || !target || extra.length > 0)
        throw new UsageError("push takes a guest, a directory and a target.", usage);
    if (!path.isAbsolute(target)) throw new UsageError("The guest directory is an absolute path.", usage);
    const tar = spawn("tar", ["-C", source, "-cf", "-", "."], { stdio: ["ignore", "pipe", "inherit"] });
    const unpack = spawn(
        "incus",
        ["exec", name, "--", "sh", "-c", 'mkdir -p "$1" && tar -xf - -C "$1"', "sh", target],
        {
            stdio: [tar.stdout, "inherit", "inherit"],
        },
    );
    const codes = await Promise.all([tar, unpack].map((child) => new Promise((resolve) => child.on("close", resolve))));
    return codes.find((code) => code !== 0) ?? 0;
}

/**
 * The loop devices to detach for a set of backing devices, deepest first: every loop whose backing file is on one of
 * them, and every loop whose backing file is on such a loop. `loops` is `losetup --json --list` with the columns
 * NAME, MAJ:MIN and BACK-MAJ:MIN; `isRoot` tells whether a device (major:minor) is one whose loops go.
 */
export function loopsOn(loops, isRoot) {
    const byDevice = new Map(loops.map((loop) => [loop["maj:min"], loop]));
    const depthOf = (loop, seen = new Set()) => {
        if (seen.has(loop)) return undefined;
        seen.add(loop);
        const parent = byDevice.get(loop["back-maj:min"]);
        if (!parent) return loop["back-maj:min"] && isRoot(loop["back-maj:min"]) ? 0 : undefined;
        const depth = depthOf(parent, seen);
        return depth === undefined ? undefined : depth + 1;
    };
    return loops
        .map((loop) => ({ name: loop.name, depth: depthOf(loop) }))
        .filter((entry) => entry.depth !== undefined)
        .sort((a, b) => b.depth - a.depth || a.name.localeCompare(b.name))
        .map((entry) => entry.name);
}

// Only root reads a loop device's backing device. The storage pool's own loop (its file under /var/lib/incus/disks)
// is never a candidate, whatever its backing device.
async function listLoops() {
    const output = await run("losetup", ["--json", "--list", "--output", "NAME,MAJ:MIN,BACK-MAJ:MIN,BACK-FILE"], {
        root: true,
    });
    const loops = output.trim() ? JSON.parse(output).loopdevices : [];
    return loops.filter((loop) => !loop["back-file"]?.startsWith("/var/lib/incus/disks/"));
}

/** The major:minor of a logical volume, or undefined when it is not active. */
async function deviceNumber(lv) {
    const node = await realpath(`/dev/${lv}`).catch(() => undefined);
    if (!node) return undefined;
    return (await readFile(`/sys/class/block/${path.basename(node)}/dev`, "utf8")).trim();
}

async function drillVolumes() {
    const volumes = await incusQuery(`/1.0/storage-pools/${pool}/volumes/custom?recursion=1`);
    return volumes.filter((volume) => volume.config?.["user.fastploy.guest"]);
}

/** The devices a guest's loops can live on: its root volume and its custom volumes. */
async function guestDevices(name, volumes) {
    const lvs = [
        logicalVolume("container", name),
        ...volumes
            .filter((volume) => volume.config["user.fastploy.guest"] === name)
            .map((volume) => logicalVolume("custom", volume.name, volume.content_type === "block")),
    ];
    return (await Promise.all(lvs.map(deviceNumber))).filter(Boolean);
}

// A loop listed a moment ago can be gone by its detach (an autoclear loop detaches itself once its last user lets go):
// losetup then says "No such device or address", and the loop is as wanted.
async function detachLoops(isRoot) {
    const names = loopsOn(await listLoops(), isRoot);
    for (const name of names) {
        await run("losetup", ["--detach", name], { root: true }).catch((error) =>
            /No such device or address/i.test(error.message) ? undefined : Promise.reject(error),
        );
    }
    return names;
}

const ignoreMissing = (promise) =>
    promise.catch((error) => (/not found|doesn't exist/i.test(error.message) ? undefined : Promise.reject(error)));

async function destroyOne(name, volumes) {
    await run("incus", ["stop", "--force", name]).catch(() => undefined);
    const devices = new Set(await guestDevices(name, volumes));
    const loops = await detachLoops((device) => devices.has(device));
    await ignoreMissing(run("incus", ["delete", "--force", name]));
    const own = volumes.filter((volume) => volume.config["user.fastploy.guest"] === name);
    for (const volume of own) await ignoreMissing(run("incus", ["storage", "volume", "delete", pool, volume.name]));
    return { loops: loops.length, volumes: own.length };
}

async function destroy(names) {
    if (names.length === 0) throw new UsageError("destroy takes one or more guest names.", usage);
    names.forEach(guestName);
    const volumes = await drillVolumes();
    for (const name of names) {
        const { loops, volumes: deleted } = await destroyOne(name, volumes);
        console.log(`destroyed ${name}: ${loops} loop devices detached, ${deleted} volumes deleted`);
    }
    return 0;
}

async function drillGuests() {
    const instances = await incusQuery("/1.0/instances?recursion=1");
    return instances.filter((instance) => instance.config?.["user.fastploy.drill"] === "true");
}

/**
 * The backing devices (major:minor) of `loops` whose loops may be leaked: every one that no kept guest's volume is,
 * leaving out the loops whose backing device losetup does not name.
 */
export function suspectDevices(loops, keptDevices) {
    return new Set(
        loops
            .map((loop) => loop["back-maj:min"] ?? "")
            .filter((device) => /^\d+:\d+$/.test(device) && !keptDevices.has(device)),
    );
}

/** Whether a suspect device's loops are leaked: it is one of the pool's volumes, or it is gone. */
async function leakedDevice(device) {
    const dm = await readFile(`/sys/dev/block/${device}/dm/name`, "utf8").catch((error) =>
        error.code === "ENOENT" ? null : "",
    );
    if (dm !== null) return dm.startsWith(`${pool}-`);
    return readFile(`/sys/dev/block/${device}/dev`, "utf8").then(
        () => false,
        () => true,
    );
}

/**
 * The drill guests to reap: every one but `keepJob`'s. A CI job narrows it to the guests CI jobs made (`onlyJobs`, job
 * id prefixes) that are older than any CI job runs (`olderThanMinutes`), so it never takes a drill someone is running
 * by hand on the same runner, or another job's live guest. A guest without a creation time counts as old.
 */
export function reapVictims(guests, { keepJob, olderThanMinutes, onlyJobs, now = new Date() }) {
    return guests.filter((guest) => {
        const job = guest.config["user.fastploy.job"];
        if (job === keepJob) return false;
        if (onlyJobs && !onlyJobs.some((prefix) => job?.startsWith(prefix))) return false;
        if (olderThanMinutes === undefined) return true;
        const created = Date.parse(guest.config["user.fastploy.created"] ?? "");
        return Number.isNaN(created) || now.getTime() - created >= olderThanMinutes * 60_000;
    });
}

/** Parses and checks `reap`'s options into `reapVictims`' limits. */
export function parseReap(args) {
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
            "keep-job": { type: "string" },
            "older-than": { type: "string" },
            "only-jobs": { type: "string" },
        },
    });
    if (positionals.length > 0) throw new UsageError("reap takes no guest names.", usage);
    const olderThan = optional(values["older-than"], /^[1-9][0-9]{0,4}$/, "--older-than is a number of minutes.");
    return {
        keepJob: optional(values["keep-job"], jobPattern, "--keep-job is a job id."),
        olderThanMinutes: olderThan === undefined ? undefined : Number(olderThan),
        onlyJobs: values["only-jobs"]
            ?.split(",")
            .map((prefix) =>
                option(prefix, /^[A-Za-z0-9._-]{1,32}$/, "--only-jobs is a comma-separated list of job id prefixes."),
            ),
    };
}

async function reap(args) {
    const limits = parseReap(args);
    const guests = await drillGuests();
    const victims = reapVictims(guests, limits);
    const destroyed = { loops: 0, volumes: 0 };
    let volumes = await drillVolumes();
    for (const guest of victims) {
        const result = await destroyOne(guest.name, volumes);
        destroyed.loops += result.loops;
        destroyed.volumes += result.volumes;
    }
    const kept = guests.filter((guest) => !victims.includes(guest)).map((guest) => guest.name);
    volumes = await drillVolumes();
    const leaks = await removeLeaks(kept, volumes);
    console.log(reapSummary(victims, destroyed, leaks));
    return 0;
}

/** Detaches the loops no kept guest owns whose device is leaked, and deletes the volumes no kept guest owns. */
async function removeLeaks(kept, volumes) {
    const keptDevices = new Set((await Promise.all(kept.map((name) => guestDevices(name, volumes)))).flat());
    const leaked = new Set();
    for (const device of suspectDevices(await listLoops(), keptDevices)) {
        if (await leakedDevice(device)) leaked.add(device);
    }
    const loops = await detachLoops((device) => leaked.has(device));
    const orphanVolumes = volumes.filter((volume) => !kept.includes(volume.config["user.fastploy.guest"]));
    for (const volume of orphanVolumes)
        await ignoreMissing(run("incus", ["storage", "volume", "delete", pool, volume.name]));
    return { loops: loops.length, volumes: orphanVolumes.length };
}

/** What `reap` prints: the guests it destroyed with their loops and volumes, then the leaks it removed. */
export function reapSummary(victims, destroyed, leaks) {
    const names = victims.length > 0 ? ` (${victims.map((guest) => guest.name).join(", ")})` : "";
    return (
        `reaped ${victims.length} guests${names} with ${destroyed.loops} loop devices and ${destroyed.volumes} volumes; ` +
        `${leaks.loops} leaked loop devices and ${leaks.volumes} volumes without a guest`
    );
}

async function list() {
    for (const guest of await drillGuests()) {
        const address = guest.status === "Running" ? ((await guestAddress(guest.name)) ?? "") : "";
        console.log(
            [
                guest.name,
                guest.status,
                address,
                guest.config["user.fastploy.job"],
                guest.config["user.fastploy.created"],
            ].join("\t"),
        );
    }
    return 0;
}

const commands = { create, exec, "exec-test": execTest, push, destroy, reap, list };

export async function main([command, ...rest]) {
    if (!Object.hasOwn(commands, command)) throw new UsageError(`Unknown command ${command ?? "(none)"}.`, usage);
    return commands[command](rest);
}

if (import.meta.main) runMain(main);
