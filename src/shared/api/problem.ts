import * as z from "zod";

/** New codes may come; a client treats one it does not know by its status. */
export type ProblemCode = "validation" | "conflict" | "rate_limited" | "compute_offline" | "step_up_required";

/** As `application/problem+json` (RFC 9457). */
export const problemResponseSchema = z.object({
    type: z.string(),
    title: z.string(),
    status: z.number(),
    detail: z.string().optional(),
    code: z.string().optional(),
    errors: z.record(z.string(), z.array(z.string())).optional(),
    /** Where Fastploy knows. */
    fix: z.string().optional(),
    /** Names the request in Fastploy's log, for a report of an unexpected failure. */
    requestId: z.string().optional(),
});

export type FormZodErrorValidationCallback<T> = { [K in keyof T]?: string[] | undefined };

/** Anything else the server sends, such as `code` or `minimum`, is kept in `members`. */
const problemMembers = problemResponseSchema
    .pick({ type: true, title: true, status: true, detail: true })
    .partial()
    .loose();

/** Such as a proxy's HTML page. */
const MAX_TEXT_DETAIL = 500;

export class ApiProblem extends Error {
    readonly type: string;
    /** None when it sent no problem JSON, so a caller can say the status its own way. */
    readonly title: string | undefined;
    readonly detail: string | undefined;
    readonly members: Readonly<Record<string, unknown>>;
    readonly code: string | undefined;
    readonly errors: Readonly<Record<string, string[]>> | undefined;
    readonly fix: string | undefined;
    readonly requestId: string | undefined;

    constructor(
        readonly status: number,
        problem: { type?: string; title?: string; detail?: string; [member: string]: unknown },
        fallback = `HTTP ${status}`,
    ) {
        const { type, title, status: _status, detail, ...members } = problem;
        super(detail ?? title ?? fallback);
        this.name = ApiProblem.name;
        this.type = type ?? "about:blank";
        this.title = title;
        this.detail = detail;
        this.members = members;
        // Each member on its own, so one of the wrong shape does not hide the others.
        const member = <K extends "code" | "errors" | "fix" | "requestId">(key: K) => {
            const read = problemResponseSchema.shape[key].safeParse(members[key]);
            return read.success ? (read.data as z.infer<typeof problemResponseSchema>[K]) : undefined;
        };
        this.code = member("code");
        this.errors = member("errors");
        this.fix = member("fix");
        this.requestId = member("requestId");
    }

    /** When the body is not problem JSON, its start is the detail. */
    static async from(response: Response): Promise<ApiProblem> {
        const text = await response.text();
        const parsed = problemMembers.safeParse(parseJson(text));
        if (parsed.success) return new ApiProblem(response.status, parsed.data);
        return new ApiProblem(
            response.status,
            { detail: text.slice(0, MAX_TEXT_DETAIL) || undefined },
            response.statusText || undefined,
        );
    }
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}
