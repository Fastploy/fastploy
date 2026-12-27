import { computeResilience } from "./compute-resilience.utils";

const servers = (up: number, down = 0) => [
    ...Array.from({ length: up }, () => ({ connected: true })),
    ...Array.from({ length: down }, () => ({ connected: false })),
];

it.each([
    [servers(0), "No Servers yet", "neutral"],
    [servers(1), "Runs on one Server", "neutral"],
    [servers(2), "Survives losing 1 Server", "success"],
    [servers(4), "Survives losing 1 Server", "success"],
    [servers(2, 1), "1 of 3 Servers offline", "warning"],
    [servers(0, 2), "Every Server is offline", "danger"],
    [servers(0, 1), "The Server is offline", "danger"],
] as const)("answers %j with %s", (reported, title, tone) => {
    expect(computeResilience([...reported])).toMatchObject({ title, tone });
});

it("names the Apps without room, the first few of many, while every Server is up", () => {
    const shortestRoom = { server: "fsn-1", apps: ["api", "db", "shop", "web"] };
    expect(computeResilience(servers(2), shortestRoom)).toEqual({
        title: "No room to lose a Server",
        detail: "If fsn-1 is lost, api, db, and 2 more would not fit on the other Servers. Add a Server, or lower what your Apps reserve.",
        tone: "warning",
    });
    expect(computeResilience(servers(1), shortestRoom).title).toBe("Runs on one Server");
    expect(computeResilience(servers(1, 1), shortestRoom).title).toBe("1 of 2 Servers offline");
});
