import * as z from "zod";
import { SERVER_OFFLINE_FIX, UNEXPECTED_ERROR_MESSAGE } from "@/server/utils/api-response.utils";
import type { ProblemCode } from "@/shared/api/problem";
import { FormValidationException } from "@/shared/model/form-validation-exception.model";
import {
    ApiNotFoundException,
    ApiUnauthorizedException,
    ConflictException,
    ForbiddenException,
    ServerOfflineException,
    ServiceException,
    TooManyRequestsException,
} from "@/shared/model/service.exception.model";

const PROBLEM_JSON = "application/problem+json";

type Members = { code?: ProblemCode; errors?: Record<string, string[]>; fix?: string; requestId?: string };

export function problem(status: number, title: string, detail?: string, members: Members = {}): Response {
    return new Response(
        JSON.stringify({ type: "about:blank", title, status, ...(detail ? { detail } : {}), ...members }),
        { status, headers: { "content-type": PROBLEM_JSON, "cache-control": "no-store" } },
    );
}

function validationDetail(error: z.ZodError) {
    return `Request validation failed. ${error.issues.map((e) => `${e.path.join(".")} - ${e.message}`).join("; ")}`;
}

function bodyFieldErrors(error: z.ZodError) {
    const errors: Record<string, string[]> = {};
    for (const issue of error.issues) {
        const [part, ...path] = issue.path;
        if (part !== "body" || !path.length) continue;
        const field = path.join(".");
        errors[field] = [...(errors[field] ?? []), issue.message];
    }
    return errors;
}

export function validationProblem(error: z.ZodError) {
    const errors = bodyFieldErrors(error);
    return problem(422, "Unprocessable Entity", validationDetail(error), {
        code: "validation",
        ...(Object.keys(errors).length ? { errors } : {}),
    });
}

function formErrors(error: FormValidationException<z.ZodObject>) {
    const entries = Object.entries(error.errors ?? {}).filter(
        (entry): entry is [string, string[]] => Array.isArray(entry[1]) && entry[1].length > 0,
    );
    return entries.length ? { errors: Object.fromEntries(entries) } : {};
}

function rateLimited(error: TooManyRequestsException) {
    const answer = problem(429, "Too Many Requests", error.message, { code: "rate_limited" });
    if (error.retryAfterSeconds) answer.headers.set("retry-after", String(error.retryAfterSeconds));
    return answer;
}

function expectedProblem(error: unknown): Response | undefined {
    if (error instanceof z.ZodError)
        return problem(400, "Bad Request", validationDetail(error), { code: "validation" });
    if (error instanceof FormValidationException)
        return problem(422, "Unprocessable Entity", error.message, { code: "validation", ...formErrors(error) });
    if (error instanceof ForbiddenException) return problem(403, "Forbidden", error.message);
    if (error instanceof ConflictException) return problem(409, "Conflict", error.message, { code: "conflict" });
    if (error instanceof TooManyRequestsException) return rateLimited(error);
    if (error instanceof ServerOfflineException)
        return problem(503, "Service Unavailable", `${error.message} ${SERVER_OFFLINE_FIX}`, {
            code: "compute_offline",
            fix: SERVER_OFFLINE_FIX,
        });
    if (error instanceof ServiceException) return problem(400, "Bad Request", error.message);
    if (error instanceof ApiUnauthorizedException || error instanceof ApiNotFoundException)
        return problem(error.statusCode, error.title, error.message);
    return undefined;
}

/**
 * An unexpected error's text can name internals, so it goes to the log with the request's ID, and the answer carries
 * only that ID.
 */
export function mapError(error: unknown, requestId?: string): Response {
    const expected = expectedProblem(error);
    if (expected) return expected;
    console.error(`[API] request ${requestId ?? "without an ID"} failed:`, error);
    return problem(500, "Internal Server Error", UNEXPECTED_ERROR_MESSAGE, requestId ? { requestId } : {});
}

export async function withRequestId(response: Response, requestId: string): Promise<Response> {
    if (response.headers.get("content-type") !== PROBLEM_JSON) return response;
    const body = (await response.json()) as Record<string, unknown>;
    return new Response(JSON.stringify({ ...body, requestId }), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}
