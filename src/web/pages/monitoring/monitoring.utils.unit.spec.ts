import {
    busiestFirst,
    busiestWords,
    diskTrend,
    grewText,
    rangeNote,
    rangeWords,
    roomText,
    scopeLine,
    serverRows,
    serverSize,
    serverStatusCell,
    serversToRead,
    shareOf,
    shareTone,
    statTiles,
    tableOrder,
    unreachableTitle,
    usagePast,
} from "./monitoring.utils";
import { testPoint, testServer } from "./monitoring-test.fixture";

const GB = 1024 ** 3;
const DAY = 24 * 60 * 60 * 1000;

describe("shares", () => {
    it("reads each share of the Server's own capacity, and no disk share without a disk", () => {
        const server = testServer("fsn-1");
        expect(shareOf(server, "cpu")).toBe(25);
        expect(shareOf(server, "memory")).toBe(25);
        expect(shareOf(server, "disk")).toBe(25);
        expect(shareOf(testServer("fsn-2", { diskUsageCapacity: undefined }), "disk")).toBeUndefined();
    });

    it("turns amber at the warn level and red at the critical one, disks on their own levels", () => {
        expect(shareTone(undefined, "cpu")).toBeUndefined();
        expect(shareTone(69, "cpu")).toBeUndefined();
        expect(shareTone(70, "cpu")).toBe("warn");
        expect(shareTone(90, "memory")).toBe("danger");
        expect(shareTone(75, "disk")).toBeUndefined();
        expect(shareTone(80, "disk")).toBe("warn");
    });

    it("orders the busiest first, the network by CPU, a Server without a disk last", () => {
        const idle = testServer("idle", { cpuUsage: 1, diskUsageCapacity: undefined });
        const busy = testServer("busy", { cpuUsage: 7 });
        expect(busiestFirst([idle, busy], "cpu").map(({ name }) => name)).toEqual(["busy", "idle"]);
        expect(busiestFirst([idle, busy], "network").map(({ name }) => name)).toEqual(["busy", "idle"]);
        expect(busiestFirst([idle, busy], "disk").map(({ name }) => name)).toEqual(["busy", "idle"]);
    });

    it("describes a Server's size with its disk only when it reports one", () => {
        expect(serverSize(testServer("a"))).toBe("8 CPU · 32 GB · 240 GB");
        expect(serverSize(testServer("b", { diskUsageCapacity: undefined }))).toBe("8 CPU · 32 GB");
    });
});

describe("statTiles", () => {
    it("leads each share with the worst Server and names it beside an average of everything", () => {
        const tiles = statTiles(
            [testServer("calm"), testServer("hot", { cpuUsage: 7.6 })],
            testPoint(0, { networkOutBytesPerSecond: 3 * 1024 ** 2 }),
        );
        expect(tiles[0]).toEqual({
            stat: "cpu",
            value: "95",
            unit: "%",
            who: "hot",
            context: "Average 60% · 16 CPU",
            tone: "danger",
        });
        expect(tiles[1].context).toBe("Average 25% · 16 of 64 GB");
        expect(tiles[2]).toEqual({
            stat: "network",
            value: "3",
            unit: "MB/s out",
            context: "1 MB/s in · all 2 Servers",
        });
        expect(tiles[3].context).toBe("Average 25% · 120 of 480 GB");
    });

    it("names no Server when there is one, and says so when nothing is measured", () => {
        const [cpu, , network, disk] = statTiles([testServer("only", { diskUsageCapacity: undefined })], undefined);
        expect(cpu.who).toBeUndefined();
        expect(cpu.context).toBe("8 CPU");
        expect(network).toEqual({ stat: "network", context: "No data" });
        expect(disk).toEqual({ stat: "disk", context: "No data" });
    });

    it("names the one Server whose network it shows", () => {
        expect(statTiles([testServer("a")], testPoint(0))[2].context).toBe("1 MB/s in · a");
    });
});

describe("serverStatusCell", () => {
    it("names the use furthest past its level for an online Server, and the state otherwise", () => {
        expect(serverStatusCell("online", testServer("calm"))).toEqual({ text: "Online", tone: "ok" });
        expect(serverStatusCell("online", testServer("hot", { cpuUsage: 7.6 }))).toEqual({
            text: "CPU 95%",
            tone: "danger",
        });
        expect(serverStatusCell("online")).toEqual({ text: "Online", tone: "ok" });
        expect(serverStatusCell("lost", testServer("hot", { cpuUsage: 7.6 }))).toEqual({
            text: "Lost",
            tone: "danger",
        });
    });
});

describe("the Servers table", () => {
    const known = (name: string, state: "online" | "offline" | "lost", computeName = "Falkenstein") =>
        [`compute-1:${name}`, { name, computeId: "compute-1", computeName, state, size: "4 CPU · 8 GB" }] as const;
    const names = (rows: { name: string }[]) => rows.map(({ name }) => name);

    it("adds each Server the Compute pages list that reports no usage, and none that is online", () => {
        const rows = serverRows(
            [testServer("a")],
            new Map([known("a", "online"), known("gone", "lost"), known("quiet", "offline"), known("new", "online")]),
        );
        expect(names(rows)).toEqual(["a", "gone", "quiet"]);
        expect(rows[0].facts).toEqual({ state: "online", size: "4 CPU · 8 GB" });
        expect(rows[1].usage).toBeUndefined();
        expect(rows[1].facts).toEqual({ state: "lost", size: "4 CPU · 8 GB" });
    });

    it("keeps a short table by Compute and name, a Server without usage last", () => {
        const rows = serverRows(
            [testServer("b", { cpuUsage: 7 }), testServer("a"), testServer("c", { computeName: "Ashburn" })],
            new Map([known("lost", "lost", "Ashburn")]),
        );
        expect(names(tableOrder(rows, "cpu"))).toEqual(["c", "a", "b", "lost"]);
    });

    it("puts the busiest first once the table folds, and says so", () => {
        const usage = Array.from({ length: 10 }, (_, index) => testServer(`s${index}`, { cpuUsage: index }));
        const rows = serverRows(usage, new Map([known("lost", "lost")]));
        expect(names(tableOrder(rows, "cpu")).slice(0, 2)).toEqual(["s9", "s8"]);
        expect(names(tableOrder(rows, "cpu")).at(-1)).toBe("lost");
        expect(busiestWords("memory")).toBe("busiest memory first");
    });

    it("reads a history for the rows on screen and the lines picked, or every Server once open", () => {
        const usage = Array.from({ length: 12 }, (_, index) => testServer(`s${index}`, { cpuUsage: index / 2 }));
        expect(serversToRead(usage, "cpu", false, ["compute-1:s0"])).toHaveLength(9);
        expect(serversToRead(usage, "cpu", true)).toHaveLength(12);
        expect(serversToRead(usage.slice(0, 9), "cpu", false)).toHaveLength(9);
    });
});

describe("the line under the title", () => {
    it("counts the Servers and their Compute, or one Compute's Servers", () => {
        const servers = [testServer("a"), testServer("b", { computeId: "compute-2" })];
        expect(scopeLine(servers, false)).toBe("2 Servers on 2 Compute");
        expect(scopeLine(servers.slice(0, 1), true)).toBe("1 Server");
    });

    it("lists the Servers past a level, red before amber, the furthest first", () => {
        const past = usagePast([
            testServer("warm", { cpuUsage: 6 }),
            testServer("full", { diskUsageAbsolut: 230 * GB }),
            testServer("calm"),
        ]);
        expect(past.map(({ text, tone }) => [text, tone])).toEqual([
            ["full disk 96%", "danger"],
            ["warm CPU 75%", "warn"],
        ]);
    });
});

describe("ranges", () => {
    it("names how each range's points were kept and the span in words", () => {
        expect(rangeNote("live")).toBe("Every 10 seconds");
        expect(rangeNote("1h")).toBe("1-minute averages");
        expect(rangeNote("7d")).toBe("Hourly averages");
        expect(rangeNote("30d")).toBe("6-hour averages");
        expect(rangeWords("live")).toBe("last 15 minutes");
        expect(rangeWords("24h")).toBe("last 24 hours");
    });
});

describe("diskTrend", () => {
    it("reads only growth over less than a day, with no rate to project", () => {
        const points = [testPoint(0), testPoint(60_000, { diskUsedBytes: 61 * GB })];
        expect(diskTrend(points)).toEqual({ grewBytes: GB });
        expect(diskTrend(points.slice(0, 1))).toBeUndefined();
    });

    it("projects a day's rate to when the disk is full over a longer range", () => {
        const trend = diskTrend([testPoint(0), testPoint(2 * DAY, { diskUsedBytes: 80 * GB })]);
        expect(trend).toEqual({ grewBytes: 20 * GB, perDay: 10 * GB, daysLeft: 16 });
    });

    it("counts a disk that shrank as not growing", () => {
        const trend = diskTrend([testPoint(0), testPoint(2 * DAY, { diskUsedBytes: 50 * GB })]);
        expect(trend).toEqual({ grewBytes: 0, perDay: 0, daysLeft: undefined });
    });

    it("words the growth and the room left", () => {
        expect(grewText(10 * 1024 ** 2)).toBe("No change");
        expect(grewText(1.5 * GB)).toBe("+1.5 GB");
        expect(roomText(1)).toBe("full in about a day");
        expect(roomText(16)).toBe("full in about 16 days");
        expect(roomText(120)).toBe("about 4 months of room");
        expect(roomText(500)).toBe("over a year of room");
    });
});

describe("unreachableTitle", () => {
    const computes = [
        { id: "a", name: "One", status: "READY" },
        { id: "b", name: "Two", status: "ERROR" },
        { id: "c", name: "Three", status: "ERROR" },
    ];

    it("names one Compute it can't reach, or counts several", () => {
        expect(unreachableTitle(computes, "b")).toBe("Can't reach Two");
        expect(unreachableTitle(computes)).toBe("Can't reach 2 Compute");
        expect(unreachableTitle(computes, "a")).toBeUndefined();
    });
});
