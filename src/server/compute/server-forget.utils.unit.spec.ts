import { forgetRefusal, holdingRefusal } from "./server-forget.utils";

const nothing = { jobs: 0, databases: 0, apps: [] };
const stuck = { movable: false, restorable: false };

describe("holdingRefusal", () => {
    it("lets a Server that holds nothing go", () => {
        expect(holdingRefusal("node-1", nothing, stuck)).toBeUndefined();
    });

    it("waits for the lease rule only when the Server is lost and another can take over", () => {
        expect(holdingRefusal("node-1", { ...nothing, jobs: 2 }, { movable: true, restorable: false })).toBe(
            "node-1 still owns 2 Cron jobs. Fastploy starts them on another Server only once its other Servers confirm node-1 stopped them, a few minutes after it was lost; forget it after that, or delete them first.",
        );
    });

    it("names only deleting when nothing will move, as on a Compute's only Server", () => {
        expect(holdingRefusal("node-1", { ...nothing, jobs: 1, databases: 1 }, stuck)).toBe(
            "node-1 still owns a Cron job and a database. Delete them first, then forget node-1.",
        );
        expect(holdingRefusal("node-1", { ...nothing, databases: 1 }, stuck)).toBe(
            "node-1 still owns a database. Delete it first, then forget node-1.",
        );
    });

    it("names the Apps whose Volumes it keeps, and offers Restore on another Server only when it applies", () => {
        expect(holdingRefusal("node-1", { ...nothing, apps: ["api", "web"] }, stuck)).toBe(
            "The Volumes of api and web are on node-1. Delete those Apps or their Volumes first, then forget node-1.",
        );
        expect(holdingRefusal("node-1", { ...nothing, apps: ["web"] }, { movable: true, restorable: true })).toBe(
            "The Volumes of web are on node-1. Restore it on another Server from its page, or delete that App or its Volumes first.",
        );
        expect(
            holdingRefusal("node-1", { ...nothing, apps: ["api", "web"] }, { movable: true, restorable: true }),
        ).toBe(
            "The Volumes of api and web are on node-1. Restore each on another Server from the App's page, or delete those Apps or their Volumes first.",
        );
    });

    it("says both when it owns work and keeps Volumes", () => {
        expect(holdingRefusal("node-1", { jobs: 1, databases: 0, apps: ["web"] }, stuck)).toBe(
            "node-1 still owns a Cron job. Delete it first, then forget node-1. The Volumes of web are on node-1. Delete that App or its Volumes first, then forget node-1.",
        );
    });
});

describe("forgetRefusal", () => {
    it("says why each Server that cannot be forgotten is kept", () => {
        expect(forgetRefusal("node-1", "ENROLLING", false)).toBe(
            "node-1 has not joined this Compute yet; remove it instead.",
        );
        expect(forgetRefusal("node-1", "CLEANED", false)).toBe("node-1 was already removed.");
        expect(forgetRefusal("node-1", "ACTIVE", true)).toBe(
            "Every Server of this Compute is offline at once, which points to an outage rather than a lost Server. Forget one once the others are back.",
        );
        expect(forgetRefusal("node-1", "ACTIVE", false)).toBe(
            "Fastploy heard from node-1 in the last 5 minutes. Forget a Server only once it is offline, lost, or its removal failed; remove one that is still here.",
        );
    });
});
