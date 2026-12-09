import type { StackSpec } from "@/shared/model/stack.model";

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
