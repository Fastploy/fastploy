import { isLogKept, KEPT_LOG_DEPLOYMENTS, type LogRetentionFacts } from "./deployment-log-retention.utils";

const now = new Date("2026-12-10T12:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
/** Past every reason to keep its log. */
const expired: LogRetentionFacts = {
    newer: KEPT_LOG_DEPLOYMENTS,
    createdAt: daysAgo(31),
    status: "SUPERSEDED",
    rollbackable: false,
};

describe("isLogKept", () => {
    it("deletes the log of a Deployment older than 30 days behind the App's latest 30", () => {
        expect(KEPT_LOG_DEPLOYMENTS).toBe(30);
        expect(isLogKept(expired, now)).toBe(false);
        expect(isLogKept({ ...expired, status: "ERROR" }, now)).toBe(false);
        expect(isLogKept({ ...expired, status: "CANCELLED" }, now)).toBe(false);
    });

    it("keeps the log of one of the App's latest 30 Deployments, however old", () => {
        expect(isLogKept({ ...expired, newer: 0, createdAt: daysAgo(400) }, now)).toBe(true);
        expect(isLogKept({ ...expired, newer: 29 }, now)).toBe(true);
    });

    it("keeps the log of any Deployment from the last 30 days", () => {
        expect(isLogKept({ ...expired, createdAt: daysAgo(29.9) }, now)).toBe(true);
        expect(isLogKept({ ...expired, createdAt: daysAgo(30) }, now)).toBe(false);
    });

    it("keeps the log of an open Deployment, however old, and not of one that ran until a later one replaced it", () => {
        expect(isLogKept({ ...expired, status: "APPLIED" }, now)).toBe(false);
        for (const status of ["PENDING", "BUILDING", "DEPLOYING"])
            expect(isLogKept({ ...expired, status }, now)).toBe(true);
    });

    it("keeps the log of a Deployment that keeps its settings, which Roll back reaches or the App runs", () => {
        expect(isLogKept({ ...expired, rollbackable: true }, now)).toBe(true);
    });
});
