import type { DeploymentInfoModel } from "@/shared/model/deployment-info.model";
import type { DeployStep } from "@/web/pages/project/app/$appId/overview/deployments.utils";
import {
    buildMethodFact,
    deploymentState,
    failureSummary,
    headActions,
    headButtons,
    logText,
    pageSteps,
    relatedDeployments,
    replicasLine,
    searchLog,
    tookSeconds,
} from "./deployment-page.utils";

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 11, 22, 39, seconds));
const times = {
    requestedAt: at(8),
    buildStartedAt: at(10),
    buildFinishedAt: at(81),
    rolloutStartedAt: at(81),
    liveAt: at(116),
    rolloutEndedAt: at(116),
};
const step = (id: string, state: DeployStep["state"], detail?: string): DeployStep => ({
    id,
    label: id,
    state,
    detail,
    passed: false,
});
const timeOfDay = (date: Date) => date.toISOString().slice(11, 16);
const rolling = [
    { server: "fsn-1", replicas: 2, ready: 2 },
    { server: "fsn-2", replicas: 1, ready: 0 },
];
const other = { deploymentId: "d-1", createdAt: at(0) };

describe("replicasLine", () => {
    it("counts ready Replicas on every Server, and says nothing before the rollout started one", () => {
        expect(replicasLine(rolling)).toBe("2 of 3 Replicas");
        expect(replicasLine([])).toBeUndefined();
    });
});

describe("pageSteps", () => {
    it("times each finished step and gives the time of day it went live", () => {
        const steps = [
            step("queued", "done"),
            step("build", "done", "1m 11s"),
            step("deploy", "done"),
            step("live", "done"),
        ];
        expect(pageSteps(steps, { times, replicas: [], ended: true, timeOfDay }).map(({ sub }) => sub)).toEqual([
            "2s",
            "1m 11s",
            "35s",
            "22:40",
        ]);
    });

    it("counts the rollout's Replicas while it deploys, and says what the rest wait for", () => {
        const steps = [step("queued", "done"), step("deploy", "current", "0:12"), step("live", "todo")];
        const running = { ...times, liveAt: null };
        expect(
            pageSteps(steps, { times: running, replicas: rolling, ended: false, timeOfDay }).map(({ sub }) => sub),
        ).toEqual(["2s", "2 of 3 Replicas", "Waiting"]);
    });

    it("says where it failed and that the steps after never ran", () => {
        const steps = [step("queued", "done"), step("build", "failed", "Failed"), step("deploy", "todo")];
        const failed = { ...times, buildStartedAt: null, rolloutStartedAt: null, liveAt: null };
        expect(pageSteps(steps, { times: failed, replicas: [], ended: true, timeOfDay }).map(({ sub }) => sub)).toEqual(
            ["", "Failed", "Not run"],
        );
    });
});

describe("deploymentState", () => {
    it("says where one under way is, with its Replicas and clock", () => {
        expect(
            deploymentState({ status: "DEPLOYING" }, { steps: [], replicas: rolling, elapsed: 42, label: "Deploying" }),
        ).toEqual({ tone: "warn", text: "Deploying · 2 of 3 Replicas · 0:42" });
    });

    it("names the step a failed one stopped at, and says Live for the one serving", () => {
        const steps = [step("queued", "done"), { ...step("build", "failed"), label: "Build" }];
        expect(deploymentState({ status: "ERROR" }, { steps, replicas: [], label: "Failed" })).toEqual({
            tone: "danger",
            text: "Failed in Build",
        });
        expect(deploymentState({ status: "DEPLOYED" }, { steps: [], replicas: [], label: "Running" }).text).toBe(
            "Live",
        );
        expect(deploymentState({ status: "SHUTDOWN" }, { steps: [], replicas: [], label: "Stopped" })).toEqual({
            tone: "muted",
            text: "Stopped",
        });
    });
});

describe("tookSeconds", () => {
    it("is the time from the request until it went live, or nothing for one that never did", () => {
        expect(tookSeconds(times)).toBe(108);
        expect(tookSeconds({ ...times, liveAt: null })).toBeUndefined();
    });
});

describe("failureSummary", () => {
    it("gives the reason in one line, whether an earlier one still serves, and what the Compute said", () => {
        expect(
            failureSummary({ status: "ERROR", errorMessage: "The image couldn't be pulled.\nerr: 404" }, true),
        ).toEqual({
            what: "The image couldn't be pulled · still serving the previous Deployment",
            technical: "err: 404",
        });
        expect(failureSummary({ status: "ERROR" }, false)?.what).toBe("It failed");
        expect(failureSummary({ status: "DEPLOYED" }, true)).toBeUndefined();
    });
});

describe("searchLog and logText", () => {
    const lines = [
        { message: "npm ci", rawTimestamp: "2026-12-11T22:39:11Z" },
        { message: "Next build", rawTimestamp: null },
    ];

    it("keeps the lines that hold a search in any case, and every line without one", () => {
        expect(searchLog(lines, " next ")).toEqual([lines[1]]);
        expect(searchLog(lines, "")).toBe(lines);
    });

    it("writes each line with the timestamp the Compute gave it", () => {
        expect(logText(lines)).toBe("2026-12-11T22:39:11Z npm ci\nNext build");
    });
});

describe("headActions", () => {
    it("cancels one under way, retries a failed or cancelled one, rolls back the live one, brings back a replaced one", () => {
        expect(["PENDING", "BUILDING", "DEPLOYING"].map((status) => headActions(status as "PENDING"))).toEqual([
            "cancel",
            "cancel",
            "cancel",
        ]);
        expect(headActions("ERROR")).toBe("retry");
        expect(headActions("CANCELLED")).toBe("retry");
        expect(headActions("DEPLOYED")).toBe("live");
        expect(headActions("SHUTDOWN")).toBe("replaced");
        expect(headActions("UNKNOWN")).toBe("none");
    });
});

describe("relatedDeployments", () => {
    const serving = { deploymentId: "d-2", createdAt: at(1) };

    it("names what one under way replaces: what serves now, else the one before it", () => {
        expect(relatedDeployments("DEPLOYING", { previous: other, serving })).toEqual({
            replaces: { word: "Replaces", deployment: serving },
        });
        expect(relatedDeployments("BUILDING", { previous: other, serving: null }).replaces?.deployment).toBe(other);
    });

    it("names what the live one replaced, and what serves instead of a failed or replaced one", () => {
        expect(relatedDeployments("DEPLOYED", { previous: other, serving: null })).toEqual({
            replaces: { word: "Replaced", deployment: other },
            serving: undefined,
        });
        expect(relatedDeployments("ERROR", { previous: other, serving })).toEqual({ replaces: undefined, serving });
        expect(relatedDeployments("SHUTDOWN", { previous: other, serving })).toEqual({
            replaces: { word: "Replaced", deployment: other },
            serving,
        });
    });
});

describe("buildMethodFact", () => {
    it("names how an App that builds built its image, and nothing for one that runs an image", () => {
        expect(buildMethodFact({ buildMethod: "RAILPACK" }, true)).toBe("Automatic");
        expect(buildMethodFact({ buildMethod: "DOCKERFILE" }, true)).toBe("Dockerfile");
        expect(buildMethodFact({ buildMethod: "DOCKERFILE", reusedImage: true }, true)).toBe("Reused an earlier image");
        expect(buildMethodFact({ buildMethod: "AUTOMATIC" }, false)).toBeUndefined();
    });
});

describe("headButtons", () => {
    const item = (deploymentId: string, status: DeploymentInfoModel["status"]): DeploymentInfoModel => ({
        deploymentId,
        status,
        createdAt: at(0),
        gitCommit: `${deploymentId}0000000`,
    });
    const live = item("d-2", "DEPLOYED");
    const replaced = item("d-1", "SHUTDOWN");
    const history = [live, replaced];
    const given = { canWrite: true, canRedeploy: true, serving: null, previous: null, history };

    it("rolls the live one back to the one before it, and redeploys it as the latest", () => {
        const buttons = headButtons(live, { ...given, previous: { deploymentId: "d-1", createdAt: at(0) } });
        expect(buttons).toMatchObject({ cancel: false, view: undefined, redeploy: "outline" });
        expect(buttons.rollBack).toMatchObject({ to: replaced, label: "Roll back", before: true });
    });

    it("links a replaced one to what serves now and rolls back to it", () => {
        const serving = { deploymentId: "d-2", createdAt: at(1) };
        const buttons = headButtons(replaced, { ...given, serving });
        expect(buttons.view).toEqual({ label: "View live", to: serving });
        expect(buttons.redeploy).toBeUndefined();
        expect(buttons.rollBack).toMatchObject({ to: replaced, label: "Roll back to this", before: false });
    });

    it("offers a failed latest one a filled Redeploy and what still serves, and cancels one under way", () => {
        const failed = item("d-3", "ERROR");
        const serving = { deploymentId: "d-2", createdAt: at(1) };
        const buttons = headButtons(failed, { ...given, serving, history: [failed, ...history] });
        expect(buttons).toMatchObject({ view: { label: "View previous" }, redeploy: "default", rollBack: undefined });
        expect(headButtons(item("d-4", "DEPLOYING"), given).cancel).toBe(true);
    });

    it("leaves Cancel and Roll back out for someone who may only read", () => {
        const reader = { ...given, canWrite: false, canRedeploy: false };
        expect(headButtons(replaced, reader).rollBack).toBeUndefined();
        expect(headButtons(item("d-4", "DEPLOYING"), reader).cancel).toBe(false);
    });
});
