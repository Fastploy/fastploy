/**
 * The installer's preflight (agent/internal/preflight) is the one rule for what a Server needs. Every place a customer
 * reads the requirements says what it checks: its Ubuntu releases, its CPUs, and loop mode's free disk, and none
 * asks for Docker or names a system the preflight refuses.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (file) => readFileSync(path.join(ROOT, file), "utf8");

const checks = read("agent/internal/preflight/checks.go");
const plan = read("agent/internal/volumes/plan.go");
/** The releases the preflight accepts, oldest first: ["24.04", "26.04"]. */
const ubuntu = checks.match(/var ubuntuVersions = \[\]string\{([^}]*)\}/)?.[1].match(/\d\d\.04/g) ?? [];
const cpus = checks.match(/minCPUs = (\d+)/)?.[1];
/** "4 GB": the preflight counts a little under 4 GiB, as a 4 GB machine reports. */
const memoryGB = Math.ceil((Number(checks.match(/minMemoryKiB = ([\d_]+)/)?.[1].replaceAll("_", "")) * 1024) / 1e9);
const volumeGiB = Number(plan.match(/MinBytes = (\d+) \* GiB/)?.[1]);
const reserveGiB = Number(plan.match(/reserve := min\(max\(rootBytes\/10, (\d+)\*GiB\), \d+\*GiB\)/)?.[1]);
const buildsReserveGiB = reserveGiB * Number(plan.match(/return (\d+) \* reserve/)?.[1]);

/** Where a customer, or someone connecting a test Server, reads what a Server needs. */
const PLACES = [
    "README.md",
    "CONTRIBUTING.md",
    "public/docs/quickstart.md",
    "public/docs/concepts.md",
    "docs/development-environment.md",
    "docs/drills/00-prerequisites.md",
    "src/web/pages/compute/add/requirements.tsx",
];

describe("Server requirements", () => {
    it("reads the rule from the preflight", () => {
        expect(ubuntu.length).toBeGreaterThan(0);
        expect(cpus).toMatch(/^\d+$/);
        expect(volumeGiB).toBeGreaterThan(0);
        expect(reserveGiB).toBeGreaterThan(0);
        expect(buildsReserveGiB).toBeGreaterThan(reserveGiB);
        expect(memoryGB).toBe(4);
    });

    it("gives a Builds Server the larger free disk its reserve needs, as a minimum", () => {
        const dialog = read("src/web/pages/compute/add/requirements.tsx");
        expect(dialog).toContain(`${volumeGiB + buildsReserveGiB} GiB free`);
        expect(dialog).toMatch(/at least \{/);
        expect(dialog).toContain("more on a larger disk");
    });

    it("sums the requirements up for someone without a Server", () => {
        const summary = `${cpus} CPUs, ${memoryGB} GB memory, ${volumeGiB + reserveGiB} GiB free disk`;
        expect(read("src/web/pages/compute/compute-overview.tsx")).toContain(summary);
    });

    it.each(PLACES)("%s names only the Ubuntu releases the preflight accepts", (file) => {
        // Markdown wraps a sentence anywhere, so line breaks count as spaces.
        const text = read(file).replaceAll(/\s+/g, " ");
        expect(text).toContain(`Ubuntu ${ubuntu.join(" or ")}`);
        expect(text).not.toMatch(/Debian/);
        const named = [...text.matchAll(/Ubuntu \d\d\.04(?: or \d\d\.04)*/g)].flatMap(([list]) =>
            list.match(/\d\d\.04/g),
        );
        expect(named.filter((version) => !ubuntu.includes(version))).toEqual([]);
    });

    it.each(PLACES.filter((file) => file !== "CONTRIBUTING.md" && file !== "public/docs/concepts.md"))(
        "%s asks for the CPUs, memory and free disk the preflight checks, and for no Docker",
        (file) => {
            const text = read(file);
            expect(text).toMatch(new RegExp(`${cpus} (v)?CPUs?`));
            expect(text).toContain(`${memoryGB} GB`);
            expect(text).toContain(`${volumeGiB + reserveGiB} GiB free`);
            expect(text).toMatch(/[Nn]o Docker/);
            expect(text).not.toMatch(/Docker may stay/);
        },
    );
});
