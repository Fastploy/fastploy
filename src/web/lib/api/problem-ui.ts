import { ApiProblem } from "@/shared/api/problem";

/** What a person may need to report an unexpected failure: the status, the problem's code and the request's ID. */
export type ProblemTechnical = { status: number; code: string | undefined; requestId: string | undefined };

/**
 * How the dashboard shows a problem the API answered:
 * - `fields`: messages under the form's fields, with `summary` above the submit button;
 * - `inline`: an `ErrorBlock`, or a toast for a one-click action;
 * - `signIn`: the Connection prompt, which keeps the page and its staged changes;
 * - `noAccess`: no access, and `/me` asked again so the controls that led here go;
 * - `notFound`: a not-found block in place of the object.
 */
export type ProblemPresentation =
    | {
          kind: "fields";
          tone: "error";
          summary: string;
          fieldErrors: Readonly<Record<string, string[]>>;
          technical: ProblemTechnical;
      }
    | { kind: "inline"; tone: "error" | "warning"; summary: string; fix?: string; technical?: ProblemTechnical }
    | { kind: "signIn" | "notFound"; tone: "error"; summary: string; technical: ProblemTechnical }
    | { kind: "noAccess"; tone: "error"; summary: string; refetchMe: true; technical: ProblemTechnical };

const UNEXPECTED = "Something failed on our side. Try again.";

/** The problem's own sentence without the fix it ends with, so the fix shows apart. */
function withoutFix(detail: string | undefined, fix: string | undefined) {
    if (!detail) return UNEXPECTED;
    return fix && detail.endsWith(fix) ? detail.slice(0, -fix.length).trim() : detail;
}

function technicalOf(problem: ApiProblem): ProblemTechnical {
    return { status: problem.status, code: problem.code, requestId: problem.requestId };
}

/**
 * The one presentation of a problem, by its status and code. `thing` names what a 404 did not find, as in "Deployment
 * not found."
 */
export function presentProblem(problem: ApiProblem, { thing }: { thing?: string } = {}): ProblemPresentation {
    const technical = technicalOf(problem);
    if (problem.status === 422 && problem.errors && Object.keys(problem.errors).length)
        return {
            kind: "fields",
            tone: "error",
            summary: problem.detail ?? "Check the highlighted fields.",
            fieldErrors: problem.errors,
            technical,
        };
    if (problem.status === 401)
        return {
            kind: "signIn",
            tone: "error",
            summary: "Your session ended. Sign in again to continue where you were.",
            technical,
        };
    if (problem.status === 403)
        return {
            kind: "noAccess",
            tone: "error",
            summary: "You don't have access to this.",
            refetchMe: true,
            technical,
        };
    if (problem.status === 404)
        return { kind: "notFound", tone: "error", summary: thing ? `${thing} not found.` : "Not found.", technical };
    if (problem.status === 429)
        return { kind: "inline", tone: "error", summary: "Too many attempts. Try again in a minute.", technical };
    if (problem.code === "compute_offline")
        return {
            kind: "inline",
            tone: "warning",
            summary: withoutFix(problem.detail, problem.fix),
            fix: problem.fix,
            technical,
        };
    // A 5xx's own text may be a proxy's page or name internals; the request ID finds it in the log.
    if (problem.status >= 500) return { kind: "inline", tone: "error", summary: UNEXPECTED, technical };
    return {
        kind: "inline",
        tone: "error",
        summary: withoutFix(problem.detail ?? problem.title, problem.fix),
        ...(problem.fix ? { fix: problem.fix } : {}),
        technical,
    };
}

type SetError = (name: string, error: { type: string; message: string }) => void;

/**
 * Puts a `fields` presentation's messages on a form, each field's first one, through react-hook-form's `setError`.
 * Says whether it did, so the caller shows anything else as a block instead.
 */
export function showFieldErrors(presentation: ProblemPresentation, setError: SetError) {
    if (presentation.kind !== "fields") return false;
    for (const [field, [message]] of Object.entries(presentation.fieldErrors))
        if (message) setError(field, { type: "server", message });
    return true;
}

/** Any failure as a presentation: a problem's own, or the unexpected one for an error that is no problem. */
export function presentFailure(error: unknown, options?: { thing?: string }): ProblemPresentation {
    return presentProblem(error instanceof ApiProblem ? error : new ApiProblem(500, { detail: UNEXPECTED }), options);
}

/** A failure the page words itself, such as one that did not come from Fastploy's API. */
export function plainFailure(
    summary: string,
    { tone = "error", fix }: { tone?: "error" | "warning"; fix?: string } = {},
): ProblemPresentation {
    return { kind: "inline", tone, summary, fix };
}
