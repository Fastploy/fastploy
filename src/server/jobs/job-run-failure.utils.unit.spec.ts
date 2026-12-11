import { taskFailure, unsuccessfulEnd } from "./job-run-failure.utils";

const ended = (patch = {}) => ({
    exitCode: null,
    oomKilled: false,
    timedOut: false,
    cancelled: false,
    error: null,
    timeoutSeconds: 3600,
    ...patch,
});

describe("taskFailure", () => {
    it.each([
        [{ exitCode: 3 }, { reason: "EXIT_CODE", message: "the command exited with code 3." }],
        [
            { exitCode: 137, oomKilled: true },
            { reason: "OUT_OF_MEMORY", message: "it ran out of memory. Raise the App's memory limit." },
        ],
        [
            { exitCode: 143, timedOut: true },
            { reason: "TIMED_OUT", message: "it ran longer than 60 minutes." },
        ],
        [
            { exitCode: 143, cancelled: true },
            { reason: "UNKNOWN", message: "it was cancelled." },
        ],
        [
            {
                exitCode: 137,
                fenced: true,
                error: "This Server stopped it: the lease expired and no member of the takeover set answered within 10s.",
            },
            {
                reason: "UNKNOWN",
                message:
                    "its Server stopped it so that it never runs on two Servers at once: the lease expired and no member of the takeover set answered within 10s.",
            },
        ],
        [
            { lost: true },
            {
                reason: "UNKNOWN",
                message:
                    "its Server restarted or lost it before Fastploy saw how it ended. It may have done part of its work, so Fastploy does not run it again by itself.",
            },
        ],
        [
            { error: "The image ghcr.io/acme/app@sha256:aa could not be pulled: not found." },
            {
                reason: "IMAGE_PULL",
                message:
                    "its image could not be downloaded. The image ghcr.io/acme/app@sha256:aa could not be pulled: not found.",
            },
        ],
        [
            { error: "The item's deadline passed before the Agent could start it." },
            {
                reason: "COULD_NOT_START",
                message: "it could not start. The item's deadline passed before the Agent could start it.",
            },
        ],
        [{}, { reason: "COULD_NOT_START", message: "it could not start. Its Server did not say why." }],
    ])("words %o as what ended it", (task, failure) => {
        expect(taskFailure(ended(task))).toEqual(failure);
    });
});

describe("unsuccessfulEnd", () => {
    const cancelRequestedAt = new Date("2026-12-07T10:00:00Z");
    const CANCELLED = { status: "CANCELLED", failureReason: null, failure: null };

    it.each([
        ["its Server cancelled", { exitCode: 143, cancelled: true }],
        ["that never ran", { cancelRequestedAt, error: "The item's deadline passed before the Agent could start it." }],
        ["its Server lost meanwhile", { cancelRequestedAt, lost: true }],
        ["the lease stopped first", { cancelRequestedAt, fenced: true, exitCode: 143 }],
    ])("calls a run %s cancelled, not failed", (_, task) => {
        expect(unsuccessfulEnd(ended(task))).toEqual(CANCELLED);
    });

    it.each([
        ["EXIT_CODE", { exitCode: 3 }],
        ["TIMED_OUT", { exitCode: 143, timedOut: true }],
        ["OUT_OF_MEMORY", { exitCode: 137, oomKilled: true }],
    ])("keeps the end %s of a run that came before its cancellation did", (failureReason, task) => {
        expect(unsuccessfulEnd(ended({ ...task, cancelRequestedAt }))).toMatchObject({
            status: "FAILED",
            failureReason,
        });
    });

    it("calls a run no one cancelled failed", () => {
        expect(unsuccessfulEnd(ended({ lost: true }))).toMatchObject({ status: "FAILED", failureReason: "UNKNOWN" });
    });
});
