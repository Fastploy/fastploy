import type { Task } from "@prisma/client";
import type { AppJobRunFailureReason, AppJobRunStatus } from "@/shared/model/app-job.model";

type TaskFailure = { reason: AppJobRunFailureReason; message: string };

type EndedTask = Pick<Task, "exitCode" | "oomKilled" | "timedOut" | "cancelled" | "error" | "timeoutSeconds"> &
    Partial<Pick<Task, "fenced" | "cancelRequestedAt">> & {
        /** It may have run, and its Server cannot say how it ended. */
        lost?: boolean;
    };

type RunEnd = { status: AppJobRunStatus; failureReason: AppJobRunFailureReason | null; failure: string | null };

export const LOST_RUN: TaskFailure = {
    reason: "UNKNOWN",
    message:
        "its Server restarted or lost it before Fastploy saw how it ended. It may have done part of its work, so Fastploy does not run it again by itself.",
};

function notRun(error: string | null): TaskFailure {
    const why = error ?? "Its Server did not say why.";
    if (/could not be pulled/i.test(why))
        return { reason: "IMAGE_PULL", message: `its image could not be downloaded. ${why}` };
    return { reason: "COULD_NOT_START", message: `it could not start. ${why}` };
}

/**
 * Worded to follow "failed because". The kernel killing it for memory or its time limit come before the exit code they
 * cause; any other task without an exit code never ran its command.
 */
export function taskFailure(task: EndedTask): TaskFailure {
    if (task.lost) return LOST_RUN;
    if (task.fenced) return { reason: "UNKNOWN", message: fencedMessage(task.error) };
    if (task.oomKilled)
        return { reason: "OUT_OF_MEMORY", message: "it ran out of memory. Raise the App's memory limit." };
    if (task.timedOut)
        return { reason: "TIMED_OUT", message: `it ran longer than ${Math.round(task.timeoutSeconds / 60)} minutes.` };
    if (task.cancelled) return { reason: "UNKNOWN", message: "it was cancelled." };
    if (task.exitCode !== null)
        return { reason: "EXIT_CODE", message: `the command exited with code ${task.exitCode}.` };
    return notRun(task.error);
}

/**
 * For a run that did not succeed. Its Server says what stopped it; one that never ran, or that its Server fenced or lost,
 * after someone asked to cancel it is cancelled too. A command that ended on its own first keeps its end.
 */
export function unsuccessfulEnd(end: EndedTask): RunEnd {
    const cutShort = end.lost || end.fenced || (end.exitCode === null && !end.timedOut && !end.oomKilled);
    if (end.cancelled || (end.cancelRequestedAt && cutShort))
        return { status: "CANCELLED", failureReason: null, failure: null };
    const { reason, message } = taskFailure(end);
    return { status: "FAILED", failureReason: reason, failure: message };
}

/** A run its Server's lease stopped, with the Agent's reason ("This Server stopped it: …"). */
function fencedMessage(error: string | null) {
    const why = error?.replace(/^This Server stopped it: /, "").replace(/\.$/, "");
    return `its Server stopped it so that it never runs on two Servers at once${why ? `: ${why}` : ""}.`;
}
