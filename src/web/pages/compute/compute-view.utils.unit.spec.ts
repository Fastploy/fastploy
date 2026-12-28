import { addOutcome, downLine, failover, rollup, type ServerView, serverStatus } from "./compute-view.utils";

const LEVELS = { cpu: 90, memory: 90, disk: 85 };

const view = (name: string, overrides: Partial<ServerView> = {}): ServerView => ({
    name,
    state: "online",
    cpu: 20,
    memory: 40,
    disk: 40,
    roles: ["general"],
    forgettable: false,
    problems: [],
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

    it("names what a connected Server's Agent says is wrong before any usage", () => {
        expect(serverStatus(view("a", { problems: ["Firewall not working"], disk: 90 }), LEVELS)).toEqual({
            tone: "warn",
            text: "Firewall not working",
        });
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
        expect(down).toMatchObject({ tone: "danger", text: "fsn-2 lost", also: { text: "fsn-3 disk 86%" } });
        expect(rollup([view("a", { state: "lost" }), view("b", { state: "lost" })], LEVELS).text).toBe(
            "2 Servers lost",
        );
        expect(rollup([view("a"), view("fsn-3", { problems: ["Low disk"] })], LEVELS).text).toBe("fsn-3: Low disk");
    });

    it("links each line to its own Servers", () => {
        const state = rollup(
            [view("a", { state: "lost" }), view("b", { state: "offline" }), view("c", { disk: 90 })],
            LEVELS,
        );
        expect(state.servers.map(({ name }) => name)).toEqual(["a"]);
        expect(state.also?.text).toBe("b offline");
        expect(state.also?.servers.map(({ name }) => name)).toEqual(["b"]);
    });
});

describe("downLine", () => {
    it("says which Apps of a lost Server run elsewhere, and that an offline one may still come back", () => {
        expect(downLine("lost", true)).toBe(
            "Its Apps without a Volume run on the other Servers. Those with one, and databases, wait for it or come back from a Backup.",
        );
        expect(downLine("lost", false)).toMatch(/^Its Apps are down/);
        expect(downLine("offline", true)).not.toMatch(/minutes/);
    });
});

describe("failover", () => {
    const up = (name: string, connected = true) => ({ name, connected });
    it("says what losing a Server would do", () => {
        expect(failover([up("rack-01")]).text).toBe("No failover: 1 Server");
        expect(failover([up("a"), up("b"), up("c")]).text).toBe("Survives losing 1 Server");
        expect(failover([up("a"), up("b")], { server: "a", apps: ["shop", "db"] })).toEqual({
            tone: "warn",
            text: "No room to lose a Server",
            detail: "If a is lost, shop and db would not fit on the other Servers. Add a Server, or lower what your Apps reserve.",
        });
        expect(failover([up("a"), up("fsn-2", false), up("c")])).toMatchObject({
            tone: "warn",
            text: "Failover used up until fsn-2 is back",
        });
    });

    it("says the Apps are down, first, when no Server is up", () => {
        expect(failover([up("rack-01", false)])).toMatchObject({ tone: "danger", text: "Down until rack-01 is back" });
        expect(failover([up("a", false), up("b", false)])).toMatchObject({
            tone: "danger",
            text: "Every Server is down",
        });
    });
});

describe("addOutcome", () => {
    it("says what one more Server does to a Compute", () => {
        expect(addOutcome(0)).toBe("No Servers → 1 · no failover until a second Server");
        expect(addOutcome(1)).toBe("1 Server → 2 · gains failover");
        expect(addOutcome(2)).toBe("2 Servers → 3 · more room when a Server is lost");
    });
});
