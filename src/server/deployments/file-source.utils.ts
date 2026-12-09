import { isMap, isScalar, LineCounter, parseDocument } from "yaml";

/** The line is 1-based. Undefined when the file has no such service. */
export function serviceBlock(sourceYaml: string, service: string) {
    const lineCounter = new LineCounter();
    const services = parseDocument(sourceYaml, { lineCounter }).get("services", true);
    if (!isMap(services)) return undefined;
    const entry = services.items.find(({ key }) => isScalar(key) && key.value === service);
    if (!entry || !isScalar(entry.key) || !entry.key.range) return undefined;
    const keys = isMap(entry.value)
        ? entry.value.items.flatMap(({ key }) => (isScalar(key) ? [String(key.value)] : []))
        : [];
    return { line: lineCounter.linePos(entry.key.range[0]).line, keys };
}
