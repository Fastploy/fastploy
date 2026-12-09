import * as z from "zod";
import { problemResponseSchema } from "@/shared/api/problem";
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
import { mapError, problem, validationProblem, withRequestId } from "./problem";

const body = async (response: Response) => problemResponseSchema.parse(await response.json());

describe("API problems", () => {
    it("answers 409 for work that waits for another to end, 403 for what is not allowed, and 400 otherwise", async () => {
        const conflict = mapError(new ConflictException("A Stack Deployment is already running."));
        expect(conflict.status).toBe(409);
        expect(await body(conflict)).toMatchObject({
            title: "Conflict",
            detail: "A Stack Deployment is already running.",
            code: "conflict",
        });
        expect(mapError(new ForbiddenException("No.")).status).toBe(403);
        expect(mapError(new ServiceException("Fix it.")).status).toBe(400);
        expect(mapError(new ApiUnauthorizedException()).status).toBe(401);
        expect(mapError(new ApiNotFoundException()).status).toBe(404);
    });

    it("answers a form's field errors with 422 and the errors by field, which the form shows under each field", async () => {
        const refused = mapError(
            new FormValidationException("Check the highlighted fields.", {
                name: ["Enter a name."],
                port: null,
            } as never),
        );
        expect(refused.status).toBe(422);
        expect(await body(refused)).toEqual({
            type: "about:blank",
            title: "Unprocessable Entity",
            status: 422,
            detail: "Check the highlighted fields.",
            code: "validation",
            errors: { name: ["Enter a name."] },
        });
    });

    it("names a body's invalid fields in a validation problem, and keeps path and query issues in the detail", async () => {
        const schema = z.object({
            params: z.object({ appId: z.string().uuid() }),
            body: z.object({ name: z.string().min(1, "Enter a name."), limits: z.object({ cpu: z.number() }) }),
        });
        const parsed = schema.safeParse({ params: { appId: "x" }, body: { name: "", limits: { cpu: "a" } } });
        if (parsed.success) throw new Error("expected a failure");
        const answer = await body(validationProblem(parsed.error));
        expect(answer).toMatchObject({ status: 422, code: "validation" });
        expect(answer.errors).toEqual({ name: ["Enter a name."], "limits.cpu": [expect.any(String)] });
        expect(answer.detail).toContain("params.appId");
    });

    it("answers too many attempts with 429, rate_limited and Retry-After", async () => {
        const limited = mapError(new TooManyRequestsException(undefined, 12));
        expect(limited.status).toBe(429);
        expect(limited.headers.get("retry-after")).toBe("12");
        expect(await body(limited)).toMatchObject({
            detail: "Too many attempts. Try again in one minute.",
            code: "rate_limited",
        });
    });

    it("says an offline Server's fix apart from the problem, and keeps unexpected errors' text private", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());
        const offline = mapError(new ServerOfflineException("The Server of this Replica cannot be reached right now."));
        expect(offline.status).toBe(503);
        expect(await body(offline)).toMatchObject({
            detail: "The Server of this Replica cannot be reached right now. Check that its Servers are online, then try again.",
            code: "compute_offline",
            fix: "Check that its Servers are online, then try again.",
        });
        const internal = mapError(new Error("connect ECONNREFUSED 10.0.0.5:5432 postgres://admin@db"), "req-1");
        expect(await body(internal)).toMatchObject({
            status: 500,
            detail: "Something failed on our side. Try again.",
            requestId: "req-1",
        });
        expect(error).toHaveBeenCalledWith("[API] request req-1 failed:", expect.any(Error));
    });

    it("adds the request ID to any problem, and leaves other answers alone", async () => {
        const answered = await withRequestId(problem(413, "Payload Too Large", "Too large."), "req-2");
        expect(answered.status).toBe(413);
        expect(answered.headers.get("content-type")).toBe("application/problem+json");
        expect(await body(answered)).toMatchObject({ detail: "Too large.", requestId: "req-2" });
        const ok = Response.json({ id: "a" });
        expect(await withRequestId(ok, "req-3")).toBe(ok);
    });
});
