import { stackDependencyLayers } from "./stack-dependency.utils";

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
