import type { DeploymentInfoModel } from "@/shared/model/deployment-info.model";
import {
    cancelPrompt,
    deploymentOrigin,
    deploymentSourceId,
    deploymentTiming,
    deploymentTitle,
    findQuietBuild,
    getDeploySteps,
    isStoppableBuild,
    rollbackPrompt,
    rollbackUnavailable,
    shortActor,
    withLinkedDeployment,
    withLiveStatus,
} from "./deployments.utils";

const deployment = (patch: Partial<DeploymentInfoModel>): DeploymentInfoModel => ({
    deploymentId: "d1",
    status: "PENDING",
    createdAt: new Date(0),
    ...patch,
});
const states = (item: DeploymentInfoModel, withBuild = true, elapsed?: number) =>
    getDeploySteps(item, withBuild, elapsed).map(({ id, state, detail, passed }) => [id, state, detail, passed]);

describe("getDeploySteps", () => {
    it("shows a queued deploy waiting at its first step", () => {
        expect(states(deployment({ status: "PENDING" }), true, 5)).toEqual([
            ["queued", "current", "0:05", false],
            ["build", "todo", undefined, false],
            ["deploy", "todo", undefined, false],
            ["live", "todo", undefined, false],
        ]);
        expect(states(deployment({ status: "UNKNOWN" }), false)).toEqual([
            ["queued", "current", undefined, false],
            ["deploy", "todo", undefined, false],
            ["live", "todo", undefined, false],
        ]);
    });

    it("names the first step for the image copy a database's Deployment waits for", () => {
        const steps = getDeploySteps(deployment({ status: "PENDING", imageCopy: "COPYING" }), false, 95);
        expect(steps.map(({ label, state, detail }) => [label, state, detail])).toEqual([
            ["Copying image", "current", "1:35"],
            ["Deploy", "todo", undefined],
            ["Live", "todo", undefined],
        ]);
        const waiting = getDeploySteps(deployment({ status: "PENDING", imageCopy: "WAITING_FOR_STORAGE" }), false);
        expect(waiting[0]?.label).toBe("Waiting for image storage");
    });

    it("says what the current Deploy step still does, and nowhere else", () => {
        const note = "Every Replica is ready.";
        const notes = (item: DeploymentInfoModel) => getDeploySteps(item, true, 5, note).map((step) => step.note);
        expect(notes(deployment({ status: "DEPLOYING" }))).toEqual([undefined, undefined, note, undefined]);
        expect(notes(deployment({ status: "DEPLOYED" }))).toEqual([undefined, undefined, undefined, undefined]);
        expect(notes(deployment({ status: "BUILDING" }))).toEqual([undefined, undefined, undefined, undefined]);
    });

    it("marks earlier steps done and times the current one from when it started", () => {
        expect(states(deployment({ status: "DEPLOYING", buildSeconds: 80 }), true, 125)).toEqual([
            ["queued", "done", undefined, true],
            ["build", "done", "1m 20s", true],
            ["deploy", "current", "0:45", false],
            ["live", "todo", undefined, false],
        ]);
        // Once its rollout opens, the deploy is timed from the rollout itself.
        expect(states(deployment({ status: "DEPLOYING", buildSeconds: 80, rolloutId: "rs-1" }), true, 12)[2]).toEqual([
            "deploy",
            "current",
            "0:12",
            false,
        ]);
    });

    it("names the step a deploy that reused an earlier build's image passed Reuse image, never Build", () => {
        const steps = getDeploySteps(deployment({ status: "DEPLOYED", reusedImage: true }), true);
        expect(steps.map(({ label, state }) => [label, state])).toEqual([
            ["Queued", "done"],
            ["Reuse image", "done"],
            ["Deploy", "done"],
            ["Live", "done"],
        ]);
        // Without a build of its own, a failure is the rollout's.
        const failed = getDeploySteps(deployment({ status: "ERROR", reusedImage: true }), true);
        expect(failed.map(({ id, state }) => [id, state])).toEqual([
            ["queued", "done"],
            ["build", "done"],
            ["deploy", "failed"],
            ["live", "todo"],
        ]);
    });

    it.each(["DEPLOYED", "SHUTDOWN", "SHUTTING_DOWN"] as const)("finishes every step when %s", (status) => {
        expect(states(deployment({ status }), false).map(([, state, , passed]) => [state, passed])).toEqual([
            ["done", true],
            ["done", true],
            ["done", true],
        ]);
    });

    it.each([
        ["DEPLOYED", "Live"],
        ["SHUTTING_DOWN", "Stopping"],
        ["SHUTDOWN", "Stopped"],
    ] as const)("ends a %s deploy at %s: a stopped App never reads Live", (status, label) => {
        expect(getDeploySteps(deployment({ status }), false).at(-1)?.label).toBe(label);
    });

    it("fails at the Build when it never finished, otherwise at the rollout", () => {
        expect(states(deployment({ status: "ERROR" }))[1]).toEqual(["build", "failed", "Failed", false]);
        expect(states(deployment({ status: "ERROR", buildSeconds: 3 }))[2]).toEqual([
            "deploy",
            "failed",
            "Failed",
            false,
        ]);
        expect(states(deployment({ status: "ERROR" }), false)[1]).toEqual(["deploy", "failed", "Failed", false]);
    });
});

describe("deployment line", () => {
    it("titles a deploy by its commit, image or source", () => {
        const git = { sourceType: "GIT", containerImageSource: null };
        expect(deploymentTitle(deployment({ gitCommitMessage: "Add search\n\nDetails" }), git)).toBe("Add search");
        expect(deploymentTitle(deployment({ gitCommitMessage: "" }), git)).toBe("Deploy");
        expect(deploymentTitle(deployment({}), { sourceType: "CONTAINER", containerImageSource: "nginx:1" })).toBe(
            "nginx:1",
        );
        const pinned = { sourceType: "CONTAINER", containerImageSource: "docmost/docmost:0.96.0@sha256:b56947fcfd08" };
        expect(deploymentTitle(deployment({}), pinned)).toBe("docmost:0.96.0");
        expect(deploymentTitle(deployment({}), { sourceType: "CONTAINER", containerImageSource: null })).toBe(
            "Container image",
        );
        // Each deploy shows the image it ran, not the one the App runs now, short like the App's header.
        const current = { sourceType: "CONTAINER", containerImageSource: "ghcr.io/acme/web:v2" };
        expect(deploymentTitle(deployment({ image: "ghcr.io/acme/web:v1" }), current)).toBe("web:v1");
        const sha = "be5b342cef62213ac22c93af6aa87e4de3ae70a4";
        expect(deploymentTitle(deployment({ image: `ghcr.io/zeeli-dev/web:main-${sha}` }), current)).toBe(
            "web:main-be5b342",
        );
        // An image service of a Stack carries the Stack's commit, which says nothing about the image.
        const stackImage = deployment({ image: "ghcr.io/acme/web:0c0ffee", gitCommitMessage: "Bump api" });
        expect(deploymentTitle(stackImage, current)).toBe("web:0c0ffee");
    });

    it("tells deploys apart by the digest an image ran, or the commit a build used", () => {
        const digest = `sha256:${"3f2a".repeat(16)}`;
        expect(
            deploymentSourceId(
                deployment({ image: "ghcr.io/acme/web:latest", imageDigest: digest, gitCommit: "e4bb774aaaa" }),
            ),
        ).toBe("3f2a3f2a3f2a");
        expect(
            deploymentSourceId(deployment({ image: "ghcr.io/acme/web:latest", gitCommit: "e4bb774aaaa" })),
        ).toBeUndefined();
        expect(deploymentSourceId(deployment({ gitCommit: "e4bb774aaaa" }))).toBe("e4bb774");
    });

    it("says which Deployment a rollback returns to, and its image or commit", () => {
        const when = "Dec 12, 21:04";
        expect(rollbackPrompt(deployment({ image: "ghcr.io/acme/web:v1", gitCommit: "abcdef1234" }), when).title).toBe(
            "Roll back to ghcr.io/acme/web:v1?",
        );
        expect(rollbackPrompt(deployment({ gitCommit: "abcdef1234" }), when).title).toBe("Roll back to abcdef1?");
        expect(rollbackPrompt(deployment({}), when)).toEqual({
            title: "Roll back to the Deployment of Dec 12, 21:04?",
            description: "It deploys it again with the settings and variables it ran with.",
        });
        expect(
            rollbackPrompt(deployment({ gitCommit: "abcdef1234", gitCommitMessage: "Add search\n\nLong body" }), when)
                .description,
        ).toBe(
            "It deploys the Deployment of Dec 12, 21:04 again: commit abcdef1 (Add search) with the settings and variables it ran with, rebuilding only if its image is gone.",
        );
        const vault = { version: 7, projectName: "shop", environmentName: "production" };
        expect(rollbackPrompt(deployment({ image: "ghcr.io/acme/web:v1", vault }), when).description).toBe(
            "It deploys the Deployment of Dec 12, 21:04 again: this image with the settings and variables it ran with and Zeeli Vault version 7.",
        );
        expect(rollbackPrompt(deployment({ gitCommit: "abcdef1234" }), when, true).description).toMatch(
            /rebuilding only if its image is gone\. It replaces the Deployment in progress, which stops\.$/,
        );
    });

    it("shows the clock while active, else the Build time", () => {
        expect(deploymentTiming(deployment({ buildSeconds: 80 }), true, 65)).toBe("1:05");
        // An open deploy's steps carry its clock, so its row says nothing.
        expect(deploymentTiming(deployment({ buildSeconds: 80 }), true)).toBe("");
        expect(deploymentTiming(deployment({ buildSeconds: 80 }), false, 65)).toBe("1m 20s");
        expect(deploymentTiming(deployment({}), false)).toBe("");
    });

    it("finds Builds that run longer than ten minutes", () => {
        const now = new Date(0).getTime() + 11 * 60_000;
        const quiet = deployment({ deploymentId: "quiet", status: "BUILDING", buildJobName: "build-1" });
        expect(findQuietBuild(undefined, now)).toBeUndefined();
        expect(findQuietBuild([deployment({ status: "BUILDING" }), quiet], now)).toBe(quiet);
        expect(findQuietBuild([quiet], now - 2 * 60_000)).toBeUndefined();
    });

    it("stops only Builds with a job", () => {
        expect(isStoppableBuild(deployment({ status: "BUILDING", buildJobName: "build-1" }))).toBe(true);
        expect(isStoppableBuild(deployment({ status: "BUILDING" }))).toBe(false);
        expect(isStoppableBuild(deployment({ status: "DEPLOYING", buildJobName: "build-1" }))).toBe(false);
    });

    it("rolls back only to an earlier Deployment that ran, and says why not otherwise", () => {
        const latest = deployment({ deploymentId: "d4", status: "ERROR" });
        const serving = deployment({ deploymentId: "d3", status: "DEPLOYED" });
        // An image App has no commit, and still rolls back to its earlier image and configuration.
        const replaced = deployment({ deploymentId: "d2", status: "SHUTDOWN" });
        const failed = deployment({ deploymentId: "d1", status: "ERROR" });
        const history = [latest, serving, replaced, failed];
        // A failed latest is not what the App runs: the one serving before it is.
        expect(rollbackUnavailable(latest, history)).toBe("It never ran, so it has no image to go back to.");
        expect(rollbackUnavailable(serving, history)).toBeUndefined();
        expect(rollbackUnavailable(replaced, history)).toBeUndefined();
        expect(rollbackUnavailable(failed, history)).toBe("It never ran, so it has no image to go back to.");
        expect(rollbackUnavailable(serving, [serving, replaced])).toBe("This is the App's current Deployment.");
        for (const status of ["PENDING", "BUILDING", "DEPLOYING"] as const) {
            const building = deployment({ deploymentId: "d5", status });
            expect(rollbackUnavailable(building, [building, serving])).toBe(
                "It is still deploying, so it has no image to go back to yet.",
            );
        }
    });

    it("shows a linked deploy as pending until the history lists it", () => {
        const linkedAt = new Date(5);
        const listed = [deployment({ deploymentId: "d1", status: "DEPLOYED" })];
        expect(withLinkedDeployment(undefined, "d2", linkedAt)).toBeUndefined();
        expect(withLinkedDeployment(listed, null, linkedAt)).toBe(listed);
        expect(withLinkedDeployment(listed, "d1", linkedAt)).toBe(listed);
        expect(withLinkedDeployment(listed, "d2", linkedAt)).toEqual([
            { deploymentId: "d2", createdAt: linkedAt, status: "PENDING" },
            ...listed,
        ]);
    });

    it("takes the live status for the deploy it names", () => {
        const listed = [deployment({ deploymentId: "d2", status: "DEPLOYING" }), deployment({ status: "SHUTDOWN" })];
        expect(withLiveStatus(listed, { deploymentId: "d2", deploymentStatus: "ERROR" })).toEqual([
            deployment({ deploymentId: "d2", status: "ERROR" }),
            deployment({ status: "SHUTDOWN" }),
        ]);
        expect(withLiveStatus(listed, { deploymentId: "d2", deploymentStatus: "UNKNOWN" })).toBe(listed);
        expect(withLiveStatus(listed, undefined)).toBe(listed);
        expect(withLiveStatus(undefined, { deploymentId: "d2", deploymentStatus: "ERROR" })).toBeUndefined();
    });
});

describe("cancelled Deployments", () => {
    it("stops the steps where it was cancelled: before its rollout, or during it", () => {
        expect(states(deployment({ status: "CANCELLED" }))).toEqual([
            ["queued", "cancelled", "Cancelled", false],
            ["build", "todo", undefined, false],
            ["deploy", "todo", undefined, false],
            ["live", "todo", undefined, false],
        ]);
        expect(states(deployment({ status: "CANCELLED", rolloutId: "rs-1", buildSeconds: 30 }))).toEqual([
            ["queued", "done", undefined, true],
            ["build", "done", "30s", true],
            ["deploy", "cancelled", "Cancelled", false],
            ["live", "todo", undefined, false],
        ]);
    });

    it("says what cancelling does at each stage", () => {
        expect(cancelPrompt("DEPLOYING")).toMatchObject({
            description: "Its deployment stops and the previous version runs again.",
            okButton: "Cancel deployment",
            cancelButton: "Keep deploying",
            destructive: true,
        });
        expect(cancelPrompt("BUILDING").description).toBe(
            "It stops before it deploys. The previous version keeps running.",
        );
    });
});

describe("shortActor", () => {
    it("keeps an email's name part and a name as it is", () => {
        expect(shortActor("owner@acme.example.com")).toBe("owner");
        expect(shortActor("Alex")).toBe("Alex");
        expect(shortActor("Sam @ Ops")).toBe("Sam @ Ops");
        expect(shortActor(undefined)).toBeUndefined();
    });
});

describe("deploymentOrigin", () => {
    it("names what started a Deployment and who", () => {
        // Nouns, so a Deployment still running never reads as done.
        expect(deploymentOrigin({ trigger: "deploy", triggeredBy: "Alex" })).toBe("Deploy by Alex");
        expect(deploymentOrigin({ trigger: "redeploy", triggeredBy: "Alex" })).toBe("Redeploy by Alex");
        expect(deploymentOrigin({ trigger: "push", triggeredBy: "alex" }, "main")).toBe("Push to main by alex");
        expect(deploymentOrigin({ trigger: "push" })).toBe("Push");
        expect(deploymentOrigin({ trigger: "file" }, "main")).toBe("fastploy.yaml apply");
        expect(deploymentOrigin({ trigger: "rollback", triggeredBy: "Ana" })).toBe("Rollback by Ana");
        expect(deploymentOrigin({ trigger: "cancel", triggeredBy: "Ana" })).toBe("Rollback after cancel by Ana");
        expect(deploymentOrigin({ trigger: "cli", triggeredBy: "Ana" })).toBe("CLI deploy by Ana");
        expect(deploymentOrigin({ trigger: "api" })).toBe("API deploy");
        expect(deploymentOrigin({})).toBeUndefined();
    });
});
