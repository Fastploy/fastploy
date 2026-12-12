import { describeStatus, isDeleting, latestDeploymentObject, STATUS_REGISTRY, type StatusObject } from "./registry";
import { FAILING_STATUSES, isInProgress, statusTone } from "./tone";

const objects = Object.keys(STATUS_REGISTRY) as StatusObject[];
const everyEntry = objects.flatMap((object) =>
    Object.entries(STATUS_REGISTRY[object]).map(([status, entry]) => ({ object, status, ...entry })),
);

describe("the status registry", () => {
    it("never gives a failing status the success tone", () => {
        const failing = everyEntry.filter(({ status }) => FAILING_STATUSES.has(status));
        expect(failing.length).toBeGreaterThan(0);
        expect(failing.filter(({ tone }) => tone === "success")).toEqual([]);
        // Nor does any status whose word says it failed.
        expect(everyEntry.filter(({ label, tone }) => /fail/i.test(label) && tone === "success")).toEqual([]);
    });

    it("gives every status a word and a meaning", () => {
        expect(everyEntry.filter(({ label, description }) => !label || !description)).toEqual([]);
    });

    it("marks work in flight busy only in the in-progress tone or a waiting one", () => {
        expect(
            everyEntry.filter(({ busy, tone }) => busy && tone !== "info" && tone !== "warning" && tone !== "neutral"),
        ).toEqual([]);
    });

    it("keeps the generic tone's colours for the statuses it knows, unless the object says otherwise on purpose", () => {
        const different = everyEntry.filter(
            ({ status, tone }) => statusTone(status) !== "neutral" && statusTone(status) !== tone,
        );
        expect(different.map(({ object, status }) => `${object}.${status}`).sort()).toEqual([
            // A run or build that is Running is still under way, unlike an App that is Running.
            "backupRun.RUNNING",
            "build.RUNNING",
            // A Compute in setup or being removed waits on its Servers, which someone may have to look at.
            "compute.CONNECTING",
            "compute.DECOMMISSIONING",
            "operator.RUNNING",
            // A Replica that ran to completion is done, not running.
            "replica.SUCCEEDED",
            "restoreRun.RUNNING",
            "verification.RUNNING",
        ]);
    });
});

describe("describeStatus", () => {
    it("reads a listed status in any case", () => {
        expect(describeStatus("deployment", "applied")).toMatchObject({ label: "Deployed", tone: "success" });
        expect(describeStatus("app", "DEPLOYED")).toMatchObject({ label: "Running", tone: "success" });
        expect(describeStatus("compute", "UNREACHABLE")).toMatchObject({
            label: "Needs attention",
            tone: "destructive",
        });
        expect(describeStatus("appDomain", "ISSUING_CERTIFICATE")).toMatchObject({ label: "Securing", tone: "info" });
    });

    it("reads a status the object doesn't list as its own word in its generic tone", () => {
        expect(describeStatus("operator", "CANCELLED")).toEqual({
            label: "Cancelled",
            tone: "neutral",
            description: "",
        });
        expect(describeStatus("operator", "DEPLOYING")).toEqual({
            label: "Deploying",
            tone: "info",
            description: "",
            busy: true,
        });
        expect(isInProgress("DEPLOYING")).toBe(true);
    });

    it("gives a Deployment one word whether it comes stored or in its App's words, as the history and the CLI read it", () => {
        const label = (status: string) => describeStatus("deployment", status).label;
        expect(["PENDING", "BUILDING", "DEPLOYING", "ERROR", "CANCELLED", "UNKNOWN"].map(label)).toEqual([
            "Queued",
            "Building",
            "Deploying",
            "Failed",
            "Cancelled",
            "Unknown",
        ]);
        expect([label("APPLIED"), label("DEPLOYED")]).toEqual(["Deployed", "Deployed"]);
        expect([label("SUPERSEDED"), label("SHUTDOWN"), label("SHUTTING_DOWN")]).toEqual([
            "Replaced",
            "Replaced",
            "Replaced",
        ]);
        expect(describeStatus("deployment", "DEPLOYED").tone).toBe("success");
        // The App itself keeps its own words: the Deployment it runs is Deployed, the App Running.
        expect(describeStatus("app", "DEPLOYED").label).toBe("Running");
    });

    it("reads a stopped App's latest Deployment as the App does, and any other as a Deployment", () => {
        expect(latestDeploymentObject("SHUTDOWN")).toBe("app");
        expect(latestDeploymentObject("SHUTTING_DOWN")).toBe("app");
        expect(describeStatus(latestDeploymentObject("SHUTDOWN"), "SHUTDOWN").label).toBe("Stopped");
        expect(describeStatus(latestDeploymentObject("DEPLOYED"), "DEPLOYED").label).toBe("Deployed");
        expect(latestDeploymentObject("ERROR")).toBe("deployment");
        expect(latestDeploymentObject(undefined)).toBe("deployment");
    });

    it("reads a missing status as unknown", () => {
        expect(describeStatus("app", undefined)).toMatchObject({ label: "Unknown", tone: "neutral" });
        expect(describeStatus("app", null).label).toBe("Unknown");
    });
});

describe("isDeleting", () => {
    it("holds while an App's deletion is queued or running, not once it failed", () => {
        expect(isDeleting({ deletionStatus: "PENDING" })).toBe(true);
        expect(isDeleting({ deletionStatus: "RUNNING" })).toBe(true);
        expect(isDeleting({ deletionStatus: "FAILED" })).toBe(false);
        expect(isDeleting({})).toBe(false);
    });
});
