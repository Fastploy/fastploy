// @vitest-environment jsdom

import { cancellable, entryState, isDeployShortcut, runProgress } from "./project-deploy-bar.utils";

const run = { startedAt: Date.parse("2026-09-13T12:00:00Z"), entries: [] };
const status = {
    appId: "app",
    appName: "API",
    projectId: "p",
    projectName: "Project",
    environmentId: "env-1",
    hasDeployment: true,
    deploymentId: "new",
    deploymentStartedAt: "2026-09-13T12:00:03Z",
} as const;

describe("Project deploy progress", () => {
    it("follows the deploy this run started, not the one already live", () => {
        const entry = { appId: "app", name: "API", deploymentId: "new" };
        expect(entryState(entry, run, { ...status, deploymentId: "old", deploymentStatus: "DEPLOYED" })).toBe("queued");
        expect(entryState(entry, run, { ...status, deploymentStatus: "BUILDING" })).toBe("active");
        expect(entryState(entry, run, { ...status, deploymentStatus: "DEPLOYED" })).toBe("live");
        expect(entryState(entry, run, { ...status, deploymentStatus: "ERROR" })).toBe("failed");
        expect(entryState(entry, run, { ...status, deploymentStatus: "CANCELLED" })).toBe("cancelled");
    });

    it("cancels only deploys that started with an id and have not ended", () => {
        const entries = [
            { appId: "a", name: "A", deploymentId: "1" },
            { appId: "b", name: "B", deploymentId: "2" },
            { appId: "c", name: "C" },
            { name: "Stack", error: "Compute is offline." },
        ];
        expect(cancellable({ ...run, entries }, ["active", "live", "queued", "failed"])).toEqual([entries[0]]);
    });

    it("matches Stack deploys without ids by start time, and reports refusals as failed", () => {
        const entry = { appId: "app", name: "API" };
        expect(
            entryState(entry, run, {
                ...status,
                deploymentStartedAt: "2026-09-13T11:00:00Z",
                deploymentStatus: "DEPLOYED",
            }),
        ).toBe("queued");
        expect(entryState(entry, run, { ...status, deploymentStatus: "DEPLOYED" })).toBe("live");
        expect(entryState({ ...entry, error: "Compute is offline." }, run)).toBe("failed");
    });
});

describe("Project deploy pill", () => {
    it("words a run by how far it has got", () => {
        expect(runProgress(["queued", "active", "live"])).toEqual({
            finished: false,
            allLive: false,
            failed: false,
            label: "Deploying 3 Apps · 1 of 3 running",
        });
        expect(runProgress(["live"])).toEqual({ finished: true, allLive: true, failed: false, label: "1 App running" });
        expect(runProgress(["failed", "live"]).label).toBe("1 failed · 1 running");
        expect(runProgress(["failed"]).label).toBe("1 failed");
        expect(runProgress(["cancelled", "live"])).toEqual({
            finished: true,
            allLive: false,
            failed: false,
            label: "1 cancelled · 1 running",
        });
    });

    it("deploys on Shift+Enter only outside fields and dialogs", () => {
        const key = (init: KeyboardEventInit, target: EventTarget = document.body) => {
            const event = new KeyboardEvent("keydown", { cancelable: true, ...init });
            Object.defineProperty(event, "target", { value: target });
            return event;
        };
        const input = document.createElement("input");
        expect(isDeployShortcut(key({ key: "Enter", shiftKey: true }))).toBe(true);
        expect(isDeployShortcut(key({ key: "Enter" }))).toBe(false);
        expect(isDeployShortcut(key({ key: "a", shiftKey: true }))).toBe(false);
        expect(isDeployShortcut(key({ key: "Enter", shiftKey: true }, input))).toBe(false);
        // Keys pressed with nothing focused target the document, which is not an element.
        expect(isDeployShortcut(key({ key: "Enter", shiftKey: true }, document))).toBe(true);
        const handled = key({ key: "Enter", shiftKey: true });
        handled.preventDefault();
        expect(isDeployShortcut(handled)).toBe(false);
    });
});
