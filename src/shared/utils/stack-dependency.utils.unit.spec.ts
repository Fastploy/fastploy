import { dependencyCycle, stackDependencyLayers } from "./stack-dependency.utils";

describe("stackDependencyLayers", () => {
    it("groups independent services and orders dependencies", () => {
        expect(
            stackDependencyLayers({
                name: "platform",
                namedVolumes: [],
                services: [
                    service("web", ["api"]),
                    service("database"),
                    service("cache"),
                    service("api", ["database", "cache"]),
                ],
            }),
        ).toEqual([["database", "cache"], ["api"], ["web"]]);
    });

    it("rejects cyclic dependency graphs", () => {
        expect(() =>
            stackDependencyLayers({
                name: "cycle",
                namedVolumes: [],
                services: [service("api", ["worker"]), service("worker", ["api"])],
            }),
        ).toThrow("Compose dependency graph contains a cycle.");
    });
});

describe("dependencyCycle", () => {
    const cycleOf = (dependencies: Record<string, string[]>) => dependencyCycle(new Map(Object.entries(dependencies)));

    it("names the services that wait for each other, without those that only wait for them", () => {
        expect(cycleOf({ web: ["api"], api: ["worker"], worker: ["api"] })).toEqual(["api", "worker", "api"]);
        expect(cycleOf({ web: ["web"] })).toEqual(["web", "web"]);
    });

    it("finds none where two services wait for the same one, or for one the file lacks", () => {
        expect(cycleOf({ web: ["api", "db"], api: ["db"], db: [], worker: ["gone"] })).toBeUndefined();
    });
});

function service(name: string, dependsOn: string[] = []) {
    return {
        name,
        image: `example/${name}:latest`,
        command: [],
        environment: {},
        environmentSources: {},
        dependsOn,
        ports: [],
        volumes: [],
        replicas: 1,
    };
}
