import { describe, expect, it } from "vitest";
import {
    execArguments,
    initArguments,
    logicalVolume,
    loopsOn,
    main,
    nicArguments,
    parseCreate,
    parseExec,
    parseReap,
    reapSummary,
    reapVictims,
    suspectDevices,
} from "./guest.mjs";
import { UsageError } from "./host.mjs";

describe("guest.mjs create", () => {
    it("fills the defaults the footprint measured by SP0 allows", () => {
        expect(parseCreate(["h1-pub", "--bridge", "br-pub"])).toMatchObject({
            name: "h1-pub",
            bridge: { name: "br-pub", role: "public" },
            rootSize: "10GiB",
            rootFs: "ext4",
            cpus: "2",
            memory: "2GiB",
            device: undefined,
            job: "manual",
        });
    });

    it("builds the incus init arguments with the drill labels, limits and an XFS root", () => {
        const guest = parseCreate([
            "dr1-big",
            "--bridge",
            "br-nat-a",
            "--root-size",
            "500GiB",
            "--root-fs",
            "xfs",
            "--job",
            "run-7",
        ]);
        expect(initArguments(guest, new Date("2026-11-25T12:00:00Z"))).toEqual([
            "init",
            "images:ubuntu/26.04",
            "dr1-big",
            "--profile",
            "drill",
            "--config",
            "user.fastploy.drill=true",
            "--config",
            "user.fastploy.job=run-7",
            "--config",
            "user.fastploy.created=2026-11-25T12:00:00.000Z",
            "--config",
            "limits.cpu=2",
            "--config",
            "limits.memory=2GiB",
            "--device",
            "root,size=500GiB",
            "--device",
            "root,initial.block.filesystem=xfs",
        ]);
    });

    it("boots a virtual machine of another release from its image, with the drill-vm profile", () => {
        const guest = parseCreate(["vm-noble", "--bridge", "br-pub", "--image", "ubuntu/24.04", "--vm"]);
        expect(guest).toMatchObject({ image: "ubuntu/24.04", vm: true });
        expect(initArguments(guest, new Date("2026-12-15T12:00:00Z")).slice(0, 6)).toEqual([
            "init",
            "images:ubuntu/24.04",
            "vm-noble",
            "--vm",
            "--profile",
            "drill-vm",
        ]);
        expect(parseCreate(["h1", "--bridge", "br-pub"])).toMatchObject({ image: "ubuntu/26.04", vm: false });
    });

    it.each([
        [["--image", "debian/13"], "--image is one of"],
        [["--vm", "--root-fs", "xfs"], "--vm takes neither"],
        [["--vm", "--device", "20GiB"], "--vm takes neither"],
    ])("refuses %j", (extra, message) => {
        expect(() => parseCreate(["g1", "--bridge", "br-pub", ...extra])).toThrow(message);
    });

    it("attaches managed bridges by network and br-cgnat by parent at its MTU", () => {
        expect(nicArguments(parseCreate(["a1", "--bridge", "br-sym"]))).toEqual([
            "config",
            "device",
            "add",
            "a1",
            "eth0",
            "nic",
            "name=eth0",
            "network=br-sym",
        ]);
        expect(nicArguments(parseCreate(["a1", "--bridge", "br-cgnat"])).slice(-3)).toEqual([
            "nictype=bridged",
            "parent=br-cgnat",
            "mtu=1340",
        ]);
    });

    it.each([
        [["h1-pub"], /--bridge must be one of/],
        [["h1-pub", "--bridge", "eth0"], /--bridge must be one of/],
        [["--bridge", "br-pub"], /exactly one guest name/],
        [["a", "--bridge", "br-pub"], /Guest names/],
        [["Bad_Name", "--bridge", "br-pub"], /Guest names/],
        [["x1", "--bridge", "br-pub", "--root-size", "10G"], /--root-size/],
        [["x1", "--bridge", "br-pub", "--root-fs", "btrfs"], /--root-fs/],
        [["x1", "--bridge", "br-pub", "--cpus", "0"], /--cpus/],
        [["x1", "--bridge", "br-pub", "--memory", "lots"], /--memory/],
        [["x1", "--bridge", "br-pub", "--device", "-1GiB"], /--device/],
        [["x1", "--bridge", "br-pub", "--job", "a b"], /--job/],
    ])("refuses %j", (args, message) => {
        expect(() => parseCreate(args)).toThrow(message);
    });

    it("refuses an unknown option", () => {
        expect(() => parseCreate(["x1", "--bridge", "br-pub", "--privileged", "false"])).toThrow(/Unknown option/);
    });
});

describe("guest.mjs exec", () => {
    it("passes the command after -- through untouched", () => {
        const parsed = parseExec(["h1-pub", "--cwd", "/root", "--env", "A=1", "--", "sh", "-c", "echo --cwd $A"]);
        expect(parsed).toEqual({ name: "h1-pub", cwd: "/root", env: ["A=1"], command: ["sh", "-c", "echo --cwd $A"] });
        expect(execArguments(parsed)).toEqual([
            "exec",
            "h1-pub",
            "--cwd",
            "/root",
            "--env",
            "A=1",
            "--",
            "sh",
            "-c",
            "echo --cwd $A",
        ]);
    });

    it.each([
        [["h1-pub", "hostname"], /needs -- and a command/],
        [["h1-pub", "--"], /needs -- and a command/],
        [["--", "hostname"], /exactly one guest name/],
        [["h1-pub", "--env", "1A=b", "--", "true"], /--env is KEY=VALUE/],
        [["h1-pub", "--cwd", "relative", "--", "true"], /--cwd is an absolute path/],
    ])("refuses %j", (args, message) => {
        expect(() => parseExec(args)).toThrow(message);
    });
});

describe("guest.mjs volumes and loop devices", () => {
    it("names logical volumes the way Incus and LVM do", () => {
        expect(logicalVolume("container", "h1-nat-a")).toBe("drill/containers_h1--nat--a");
        expect(logicalVolume("custom", "h1-leak-dev", true)).toBe("drill/custom_default_h1--leak--dev.block");
        expect(logicalVolume("custom", "data")).toBe("drill/custom_default_data");
    });

    const loops = [
        { name: "/dev/loop0", "maj:min": "7:0", "back-maj:min": "8:1" },
        { name: "/dev/loop1", "maj:min": "7:1", "back-maj:min": "252:6" },
        { name: "/dev/loop2", "maj:min": "7:2", "back-maj:min": "7:1" },
        { name: "/dev/loop3", "maj:min": "7:3", "back-maj:min": "252:7" },
        { name: "/dev/loop4", "maj:min": "7:4", "back-maj:min": "7:2" },
        { name: "/dev/loop5", "maj:min": "7:5", "back-maj:min": "252:9" },
    ];

    it("detaches a guest's loops innermost first, and nothing on other devices", () => {
        const guest = new Set(["252:6", "252:7"]);
        expect(loopsOn(loops, (device) => guest.has(device))).toEqual([
            "/dev/loop4",
            "/dev/loop2",
            "/dev/loop1",
            "/dev/loop3",
        ]);
    });

    it("leaves a loop whose backing device it could not read", () => {
        expect(loopsOn([{ name: "/dev/loop0", "maj:min": "7:0", "back-maj:min": null }], () => true)).toEqual([]);
    });

    it("stops at a cycle instead of looping", () => {
        const cycle = [
            { name: "/dev/loop1", "maj:min": "7:1", "back-maj:min": "7:2" },
            { name: "/dev/loop2", "maj:min": "7:2", "back-maj:min": "7:1" },
        ];
        expect(loopsOn(cycle, () => true)).toEqual([]);
    });
});

describe("guest.mjs commands", () => {
    it.each([
        [[]],
        [["launch"]],
        [["destroy"]],
        [["reap", "h1-pub"]],
        [["push", "h1-pub", "agent", "relative"]],
        [["exec-test", "h1-pub"]],
    ])("refuses %j with its usage", async (args) => {
        const error = await main(args).catch((caught) => caught);
        expect(error).toBeInstanceOf(UsageError);
        expect(error.usage).toContain("guest.mjs create <name>");
    });
});

describe("reapVictims", () => {
    const now = new Date("2026-12-02T08:00:00Z");
    const guest = (name, job, minutesAgo) => ({
        name,
        config: {
            "user.fastploy.job": job,
            ...(minutesAgo === undefined
                ? {}
                : { "user.fastploy.created": new Date(now.getTime() - minutesAgo * 60_000).toISOString() }),
        },
    });
    const names = (guests, options) => reapVictims(guests, { now, ...options }).map(({ name }) => name);

    it("takes every guest but the job's when given no limits, as by hand", () => {
        expect(names([guest("a", "gi-1-1", 5), guest("b", "dr4-x", 5)], { keepJob: "gi-1-1" })).toEqual(["b"]);
    });

    it("leaves another user's live drill: a CI job reaps only CI jobs' guests older than any CI job runs", () => {
        const guests = [
            guest("own", "gi-9-1", 1),
            guest("left-by-ci", "gi-8-1", 90),
            guest("ci-running", "drill-7-1", 10),
            guest("agent-drill", "dr4-725aea", 120),
            guest("unknown-age", "gi-6-1"),
        ];
        expect(names(guests, { keepJob: "gi-9-1", olderThanMinutes: 60, onlyJobs: ["gi-", "drill-"] })).toEqual([
            "left-by-ci",
            "unknown-age",
        ]);
    });
});

describe("guest.mjs reap", () => {
    it("reaps every guest but the job's, at any age, when given no limits", () => {
        expect(parseReap([])).toEqual({ keepJob: undefined, olderThanMinutes: undefined, onlyJobs: undefined });
        expect(parseReap(["--keep-job", "gi-9-1", "--older-than", "60", "--only-jobs", "gi-,drill-"])).toEqual({
            keepJob: "gi-9-1",
            olderThanMinutes: 60,
            onlyJobs: ["gi-", "drill-"],
        });
    });

    it.each([
        [["--keep-job", "a b"], "--keep-job is a job id."],
        [["--older-than", "0"], "--older-than is a number of minutes."],
        [["--older-than", "1h"], "--older-than is a number of minutes."],
        [["--only-jobs", "gi-,"], "--only-jobs is a comma-separated list of job id prefixes."],
        [["h1-pub"], "reap takes no guest names."],
    ])("refuses %j", (args, message) => {
        expect(() => parseReap(args)).toThrow(UsageError);
        expect(() => parseReap(args)).toThrow(message);
    });

    it("suspects each backing device of a loop once, unless a kept guest's volume is that device", () => {
        const loops = [
            { name: "/dev/loop1", "back-maj:min": "252:3" },
            { name: "/dev/loop2", "back-maj:min": "252:3" },
            { name: "/dev/loop3", "back-maj:min": "252:4" },
            { name: "/dev/loop4", "back-maj:min": "0:0 " },
            { name: "/dev/loop5" },
        ];
        expect([...suspectDevices(loops, new Set(["252:4"]))]).toEqual(["252:3"]);
    });

    it("says which guests it reaped with what, and the leaks it removed", () => {
        expect(reapSummary([{ name: "a" }, { name: "b" }], { loops: 2, volumes: 3 }, { loops: 1, volumes: 0 })).toBe(
            "reaped 2 guests (a, b) with 2 loop devices and 3 volumes; 1 leaked loop devices and 0 volumes without a guest",
        );
        expect(reapSummary([], { loops: 0, volumes: 0 }, { loops: 0, volumes: 1 })).toBe(
            "reaped 0 guests with 0 loop devices and 0 volumes; 0 leaked loop devices and 1 volumes without a guest",
        );
    });
});
