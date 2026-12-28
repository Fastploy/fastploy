import type { StackSpec } from "@/shared/model/stack.model";

/** The first services found that wait for each other, ending with the one it starts with, such as web, api, web. */
export function dependencyCycle(dependencies: ReadonlyMap<string, readonly string[]>): string[] | undefined {
    const finished = new Set<string>();
    const follow = (name: string, waiting: string[]): string[] | undefined => {
        const start = waiting.indexOf(name);
        if (start >= 0) return [...waiting.slice(start), name];
        if (finished.has(name)) return undefined;
        for (const dependency of dependencies.get(name) ?? []) {
            const cycle = follow(dependency, [...waiting, name]);
            if (cycle) return cycle;
        }
        finished.add(name);
        return undefined;
    };
    for (const name of dependencies.keys()) {
        const cycle = follow(name, []);
        if (cycle) return cycle;
    }
    return undefined;
}

export function stackDependencyLayers(spec: StackSpec): string[][] {
    const remaining = new Map(spec.services.map((service) => [service.name, new Set(service.dependsOn)]));
    const layers: string[][] = [];
    const completed = new Set<string>();

    while (remaining.size) {
        const ready = [...remaining.entries()]
            .filter(([, dependencies]) => [...dependencies].every((dependency) => completed.has(dependency)))
            .map(([name]) => name);
        if (!ready.length) throw new Error("Compose dependency graph contains a cycle.");
        layers.push(ready);
        for (const name of ready) {
            remaining.delete(name);
            completed.add(name);
        }
    }

    return layers;
}
