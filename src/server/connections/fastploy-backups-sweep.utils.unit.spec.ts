import { isSweepable, parseRunObject, type SweepState } from "./fastploy-backups-sweep.utils";

const policy = "11111111-1111-4111-8111-111111111111";
const run = "22222222-2222-4222-8222-222222222222";
const now = new Date("2026-10-15T00:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 3600 * 1000);
const object = (lastModified = daysAgo(1)) =>
    parseRunObject(`organizations/org-1/backup-policies/${policy}/runs/${run}/artifact.data.parts`, lastModified);
const state = (overrides: Partial<SweepState> = {}): SweepState => ({
    organizations: new Set(["org-1"]),
    policies: new Map([[policy, { deletedAt: null }]]),
    runs: new Map([[run, { status: "COMPLETED", artifactDeleted: false }]]),
    ...overrides,
});
const sweepable = (overrides: Partial<SweepState>, lastModified?: Date) =>
    isSweepable(object(lastModified) as NonNullable<ReturnType<typeof object>>, state(overrides), now);

it("reads the Organization, schedule and run from a run's object, and nothing from other keys", () => {
    expect(object()).toMatchObject({ organizationId: "org-1", policyId: policy, runId: run });
    for (const key of [
        "organizations/org-1/notes.txt",
        `organizations/org-1/backup-policies/${policy}/runs/wal/000000010000000000000001`,
        `organizations/../backup-policies/${policy}/runs/${run}/x`,
        `other/org-1/backup-policies/${policy}/runs/${run}/x`,
    ])
        expect(parseRunObject(key, now)).toBeUndefined();
});

it("keeps the backups of live schedules, and of Organizations this control plane does not know", () => {
    expect(sweepable({})).toBe(false);
    expect(sweepable({ organizations: new Set() }, daysAgo(400))).toBe(false);
});

it("removes failed runs and backups retention deleted", () => {
    expect(sweepable({ runs: new Map([[run, { status: "FAILED", artifactDeleted: false }]]) })).toBe(true);
    expect(sweepable({ runs: new Map([[run, { status: "CANCELLED", artifactDeleted: false }]]) })).toBe(true);
    expect(sweepable({ runs: new Map([[run, { status: "COMPLETED", artifactDeleted: true }]]) })).toBe(true);
});

it("keeps a run of a live schedule the database does not know, as after restoring an older control-plane backup", () => {
    expect(sweepable({ runs: new Map() }, daysAgo(400))).toBe(false);
});

it("gives deleted schedules and databases a week before their backups go", () => {
    expect(sweepable({ policies: new Map([[policy, { deletedAt: daysAgo(6) }]]) }, daysAgo(300))).toBe(false);
    expect(sweepable({ policies: new Map([[policy, { deletedAt: daysAgo(8) }]]) }, daysAgo(300))).toBe(true);
    expect(sweepable({ policies: new Map() }, daysAgo(6))).toBe(false);
    expect(sweepable({ policies: new Map() }, daysAgo(8))).toBe(true);
});
