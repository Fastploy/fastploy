import {
    isRegistrySweepable,
    isSweepable,
    parseRegistryObject,
    parseRunObject,
    type SweepState,
} from "./fastploy-backups-sweep.utils";

const policy = "11111111-1111-4111-8111-111111111111";
const run = "22222222-2222-4222-8222-222222222222";
const compute = "33333333-3333-4333-8333-333333333333";
const now = new Date("2026-10-15T00:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 3600 * 1000);
const object = (lastModified = daysAgo(1)) =>
    parseRunObject(`organizations/org-1/backup-policies/${policy}/runs/${run}/artifact.data.parts`, lastModified);
const state = (overrides: Partial<SweepState> = {}): SweepState => ({
    organizations: new Set(["org-1"]),
    computes: new Set([compute]),
    policies: new Map([[policy, { deletedAt: null }]]),
    runs: new Map([[run, { status: "COMPLETED", artifactDeleted: false }]]),
    ...overrides,
});
const wal = (lastModified = daysAgo(1)) =>
    parseRunObject(`organizations/org-1/backup-policies/${policy}/runs/wal/1/000000010000000000000001`, lastModified);
const sweepable = (overrides: Partial<SweepState>, lastModified?: Date) =>
    isSweepable(object(lastModified) as NonNullable<ReturnType<typeof object>>, state(overrides), now);
const walSweepable = (overrides: Partial<SweepState>, lastModified?: Date) =>
    isSweepable(wal(lastModified) as NonNullable<ReturnType<typeof wal>>, state(overrides), now);

it("reads the Organization, schedule and run from a run's object, a WAL file without a run, and nothing from other keys", () => {
    expect(object()).toMatchObject({ organizationId: "org-1", policyId: policy, runId: run });
    expect(wal()).toMatchObject({ organizationId: "org-1", policyId: policy, runId: undefined });
    for (const key of [
        "organizations/org-1/notes.txt",
        `organizations/org-1/backup-policies/${policy}/runs/walnut/x`,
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

it("removes a deleted schedule's backups and WAL at once, and those of an unknown schedule a week after their last write", () => {
    const deleted = { policies: new Map([[policy, { deletedAt: now }]]) };
    expect(sweepable(deleted, now)).toBe(true);
    expect(walSweepable(deleted, now)).toBe(true);
    expect(sweepable({ policies: new Map() }, daysAgo(6))).toBe(false);
    expect(sweepable({ policies: new Map() }, daysAgo(8))).toBe(true);
    expect(walSweepable({ policies: new Map() }, daysAgo(6))).toBe(false);
    expect(walSweepable({ policies: new Map() }, daysAgo(8))).toBe(true);
});

it("leaves a live schedule's WAL to its retention, and a deleted schedule of an unknown Organization alone", () => {
    expect(walSweepable({}, daysAgo(400))).toBe(false);
    expect(walSweepable({ organizations: new Set(), policies: new Map([[policy, { deletedAt: now }]]) })).toBe(false);
});

it("removes a deleted Compute's registry a week after its last write, and keeps a live one's", () => {
    const image = (computeId: string, lastModified: Date) =>
        parseRegistryObject(
            `organizations/org-1/computes/${computeId}/registry/docker/registry/v2/blobs/x`,
            lastModified,
        );
    const gone = "44444444-4444-4444-8444-444444444444";
    expect(image(gone, daysAgo(1))).toMatchObject({ organizationId: "org-1", computeId: gone });
    expect(parseRegistryObject(`organizations/org-1/computes/${gone}/notes.txt`, now)).toBeUndefined();

    const sweepImage = (computeId: string, lastModified: Date, overrides: Partial<SweepState> = {}) =>
        isRegistrySweepable(
            image(computeId, lastModified) as NonNullable<ReturnType<typeof image>>,
            state(overrides),
            now,
        );
    expect(sweepImage(gone, daysAgo(8))).toBe(true);
    expect(sweepImage(gone, daysAgo(6))).toBe(false);
    expect(sweepImage(compute, daysAgo(400))).toBe(false);
    expect(sweepImage(gone, daysAgo(400), { organizations: new Set() })).toBe(false);
});
