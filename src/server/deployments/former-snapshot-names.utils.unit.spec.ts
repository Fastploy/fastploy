import { withCurrentNames } from "./former-snapshot-names.utils";

const renamed = (snapshot: object) => JSON.parse(withCurrentNames(JSON.stringify(snapshot)));

describe("withCurrentNames", () => {
    it("gives a snapshot the current names, its dates as they were, and leaves a current one alone", () => {
        const createdAt = { $date: "2026-12-01T00:00:00.000Z" };
        expect(
            renamed({
                id: "app-a",
                routes: [{ hostname: "shop.example.com" }],
                appPortExposures: [{ port: 5432, externalPort: 30881 }],
                publicHostname: "db.acme.fastploy.app",
                createdAt,
            }),
        ).toEqual({
            id: "app-a",
            domains: [{ hostname: "shop.example.com" }],
            publicPorts: [{ port: 5432, publicPort: 30881 }],
            publicDomain: "db.acme.fastploy.app",
            createdAt,
        });
        const current = {
            id: "app-a",
            domains: [],
            publicPorts: [{ publicPort: 40000 }],
            startCommand: "x",
            createdAt,
        };
        expect(withCurrentNames(JSON.stringify(current))).toBe(JSON.stringify(current));
    });

    it.each([
        [
            { containerCommand: "node server.js", containerEntrypointJson: null, containerArgs: null },
            { entrypoint: "node server.js", startCommand: null },
        ],
        [
            { containerCommand: "redis-server", containerArgs: '["--requirepass","a b"]' },
            { entrypoint: "redis-server", startCommand: '--requirepass "a b"' },
        ],
        [
            { containerEntrypointJson: "[]", containerArgs: '["/app"]' },
            { entrypoint: "/app", startCommand: "" },
        ],
        [
            { containerEntrypointJson: "", containerArgs: "not json" },
            { entrypoint: null, startCommand: null },
        ],
    ])("turns the former command fields into an entrypoint and a start command: %j", (old, commands) => {
        expect(renamed({ id: "app-a", ...old })).toEqual({ id: "app-a", ...commands });
    });
});
