import {
    agentPrompt,
    compareWithUpstream,
    imageVersion,
    mentionsSecurity,
    newestTag,
    PLAIN_VERSION,
    releasesUpTo,
    versionNumbers,
} from "./upstream-release.utils";

const BUILD = /^v(\d+\.\d+\.\d+)\+build(\d+)$/;
const PGBOUNCER = /^(?:pgbouncer_)?(\d+[._]\d+[._]\d+)$/;
const release = (tag: string, notes = "") => ({
    tag,
    publishedAt: "2026-10-01T10:00:00Z",
    url: `https://x/${tag}`,
    notes,
});

describe("versionNumbers", () => {
    it.each([
        ["v1.37.1+build2", BUILD, [1, 37, 1, 2]],
        ["pgbouncer_1_26_0", PGBOUNCER, [1, 26, 0]],
        ["1.25.2", PGBOUNCER, [1, 25, 2]],
        ["v1.13.0", PLAIN_VERSION, [1, 13, 0]],
        ["18.6", PLAIN_VERSION, [18, 6]],
    ])("reads %s", (value, pattern, numbers) => {
        expect(versionNumbers(value, pattern)).toEqual(numbers);
    });

    it("refuses a tag of another kind", () => {
        expect(versionNumbers("dockerfile/1.28.0", PLAIN_VERSION)).toBeUndefined();
        expect(versionNumbers("v1.38.0-rc1+build1", BUILD)).toBeUndefined();
    });
});

describe("imageVersion", () => {
    it.each([
        ["moby/buildkit:v0.33.0-rootless@sha256:abc", "v0.33.0"],
        ["redis:8.10.1-alpine@sha256:abc", "8.10.1"],
        ["ghcr.io/fastploy/postgres:18.6@sha256:abc", "18.6"],
        ["registry:3.1.1", "3.1.1"],
        ["alpine/git:latest@sha256:abc", "latest"],
    ])("reads the version of %s", (image, version) => {
        expect(imageVersion(image)).toBe(version);
    });
});

describe("compareWithUpstream", () => {
    const releases = [
        release("v1.36.6+build1"),
        release("v1.37.1+build2"),
        release("v1.38.0+build1"),
        release("v1.37.2+build1"),
        release("v1.37.1+build1"),
        release("v1.39.0-rc1+build1"),
    ];

    it("lists newer releases newest first, with the newest of the pinned line", () => {
        const result = compareWithUpstream("v1.37.1+build1", releases, BUILD);
        expect(result.newer.map(({ tag }) => tag)).toEqual(["v1.38.0+build1", "v1.37.2+build1", "v1.37.1+build2"]);
        expect(result.newestInLine?.tag).toBe("v1.37.2+build1");
        expect(result.update).toBe("MINOR");
    });

    it.each([
        ["v1.38.0+build1", "CURRENT", undefined],
        ["v1.37.2+build1", "MINOR", undefined],
        ["v0.9.0+build1", "MAJOR", undefined],
    ])("from %s the step is %s", (current, update) => {
        expect(compareWithUpstream(current, releases, BUILD).update).toBe(update);
    });

    it("calls a newer release of the same line a patch", () => {
        expect(compareWithUpstream("1.25.1", [release("pgbouncer_1_25_2")], PGBOUNCER).update).toBe("PATCH");
    });

    it("fails on a pin it cannot read", () => {
        expect(() => compareWithUpstream("latest", releases, PLAIN_VERSION)).toThrow(
            "The pinned version latest cannot be read.",
        );
    });
});

describe("long-term support lines", () => {
    it("names the newest of the tags sharing the lts digest", () => {
        expect(newestTag(["9", "9.7", "9.7.2", "lts", "lts-oracle"], PLAIN_VERSION)).toBe("9.7.2");
        expect(newestTag(["lts"], PLAIN_VERSION)).toBeUndefined();
    });

    it("keeps only the releases up to the line's newest", () => {
        const kept = releasesUpTo([release("26.7.0"), release("9.7.3"), release("9.7.2")], "9.7.3", PLAIN_VERSION);
        expect(kept.map(({ tag }) => tag)).toEqual(["9.7.3", "9.7.2"]);
    });

    it("fails on a ceiling it cannot read", () => {
        expect(() => releasesUpTo([], "lts", PLAIN_VERSION)).toThrow(
            "The long-term support release lts cannot be read.",
        );
    });
});

describe("mentionsSecurity", () => {
    it.each([
        ["Fixes CVE-2026-12345 in the parser.", true],
        ["This release includes security fixes.", true],
        ["Faster builds.", false],
        [undefined, false],
    ])("%s", (notes, expected) => {
        expect(mentionsSecurity({ ...release("v1.0.0"), notes })).toBe(expected);
    });
});

describe("agentPrompt", () => {
    it("names the step, the pin, the newest of the line and every release note", () => {
        const prompt = agentPrompt({
            name: "containerd",
            current: "v1.37.1+build1",
            pinnedIn: "setup/fastploy-os.json",
            newer: [release("v1.38.0+build1"), release("v1.37.2+build1")],
            newestInLine: release("v1.37.2+build1"),
        });
        expect(prompt).toContain("Update containerd in Fastploy from v1.37.1+build1 to v1.38.0+build1.");
        expect(prompt).toContain("The newest release of the pinned line is v1.37.2+build1.");
        expect(prompt).toContain("It is pinned in setup/fastploy-os.json.");
        expect(prompt).toContain("- v1.37.2+build1 (2026-10-01): https://x/v1.37.2+build1");
    });

    it("leaves out the line when its newest is the newest overall", () => {
        const newest = release("v1.37.2+build1");
        const prompt = agentPrompt({
            name: "containerd",
            current: "v1.37.1+build1",
            pinnedIn: "setup/fastploy-os.json",
            newer: [newest],
            newestInLine: newest,
        });
        expect(prompt).not.toContain("pinned line");
    });
});
