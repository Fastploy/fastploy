import { addOutcome, failover, rollup, type ServerView, serverStatus } from "./compute-view.utils";

const LEVELS = { cpu: 90, memory: 90, disk: 85 };

const view = (name: string, overrides: Partial<ServerView> = {}): ServerView => ({
    name,
    state: "online",
    cpu: 20,
    memory: 40,
    disk: 40,
    roles: ["general"],
    forgettable: false,
    ...overrides,
});

describe("serverStatus", () => {
    it("names the measure furthest past its level, else Online, Offline or Lost", () => {
        expect(serverStatus(view("a"), LEVELS)).toEqual({ tone: "ok", text: "Online" });
        expect(serverStatus(view("a", { disk: 86, memory: 91 }), LEVELS).text).toBe("Disk 86%");
        expect(serverStatus(view("a", { disk: 86, memory: 99 }), LEVELS).text).toBe("Memory 99%");
        expect(serverStatus(view("a", { state: "offline" }), LEVELS)).toEqual({ tone: "warn", text: "Offline" });
        expect(serverStatus(view("a", { state: "lost" }), LEVELS)).toEqual({ tone: "danger", text: "Lost" });
    });
});

describe("rollup", () => {
    it("lets the worst state win, with the next worst alongside", () => {
        expect(rollup([view("a"), view("b")], LEVELS).text).toBe("All online");
        expect(rollup([view("a")], LEVELS).text).toBe("Online");
        expect(rollup([view("a"), view("fsn-3", { disk: 86 })], LEVELS).text).toBe("fsn-3 disk 86%");
        expect(rollup([view("a", { disk: 90 }), view("b", { disk: 88 })], LEVELS).text).toBe("2 disks over 85%");
        expect(rollup([view("a", { disk: 90 }), view("b", { cpu: 95 })], LEVELS).text).toBe(
            "2 Servers over a usage level",
        );
        const down = rollup([view("fsn-2", { state: "lost" }), view("fsn-3", { disk: 86 })], LEVELS);
        expect(down).toMatchObject({ tone: "danger", text: "fsn-2 lost", also: "fsn-3 disk 86%" });
        expect(rollup([view("a", { state: "lost" }), view("b", { state: "lost" })], LEVELS).text).toBe(
            "2 Servers lost",
        );
    });
});

describe("failover", () => {
    const up = (name: string, connected = true) => ({ name, connected });
    it("says what losing a Server would do", () => {
        expect(failover([up("rack-01")]).text).toBe("No failover: 1 Server");
        expect(failover([up("a"), up("b"), up("c")]).text).toBe("Survives losing 1 Server");
        expect(failover([up("a"), up("b"), up("c"), up("d")]).text).toBe("Survives losing 2 Servers");
        expect(failover([up("a"), up("fsn-2", false), up("c")])).toMatchObject({
            tone: "warn",
            text: "Failover used up until fsn-2 is back",
        });
    });
});

describe("addOutcome", () => {
    it("says what one more Server does to a Compute", () => {
        expect(addOutcome(0)).toBe("No Servers → 1 · no failover until a second Server");
        expect(addOutcome(1)).toBe("1 Server → 2 · gains failover");
        expect(addOutcome(2)).toBe("2 Servers → 3 · still survives losing 1 Server");
        expect(addOutcome(3)).toBe("3 Servers → 4 · survives losing 2 Servers");
    });
});
