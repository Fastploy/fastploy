import { isIP } from "node:net";

/** A complete file has about 700,000 ranges in about 250 countries; far fewer means a changed or cut-off file. */
const MIN_RANGES = 300_000;
const MIN_COUNTRIES = 200;

/**
 * Every line must parse, so a change of format is refused rather than half read. "ZZ" marks unassigned and private
 * ranges.
 */
export function parseDbIpCountryCsv(csv: string): Map<string, string> {
    const countries = new Map<string, string[]>();
    let ranges = 0;
    for (const [index, line] of csv.split("\n").entries()) {
        if (line === "") continue;
        const [start = "", end = "", country = "", extra] = line.split(",");
        const family = isIP(start);
        if (extra !== undefined || family === 0 || isIP(end) !== family || !/^[A-Z]{2}$/.test(country)) {
            throw new Error(`DB-IP country data has an unexpected line ${index + 1}: ${line.slice(0, 80)}`);
        }
        ranges++;
        if (country === "ZZ") continue;
        const list = countries.get(country) ?? [];
        list.push(start === end ? start : `${start}-${end}`);
        countries.set(country, list);
    }
    if (ranges < MIN_RANGES || countries.size < MIN_COUNTRIES) {
        throw new Error(`DB-IP country data has only ${ranges} ranges in ${countries.size} countries.`);
    }
    return new Map([...countries].map(([country, list]) => [country, list.join("\n")]));
}

/** DB-IP publishes a month's file during its first days. */
export function candidateMonths(now: Date) {
    const month = (offset: number) =>
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1)).toISOString().slice(0, 7);
    return [month(0), month(1)];
}
