import { ApiProblem } from "@/shared/api/problem";
import { presentProblem, showFieldErrors } from "./problem-ui";

const problemOf = (status: number, members: Record<string, unknown> = {}) =>
    new ApiProblem(status, { title: "Title", ...members });

describe("presentProblem", () => {
    it("puts a 422's field errors on the form, with a summary above the submit button", () => {
        const presentation = presentProblem(
            problemOf(422, {
                detail: "Check the highlighted fields.",
                code: "validation",
                errors: { name: ["Enter a name."] },
            }),
        );
        expect(presentation).toMatchObject({
            kind: "fields",
            summary: "Check the highlighted fields.",
            fieldErrors: { name: ["Enter a name."] },
        });
    });

    it("shows a 400 or 409 inline with the server's own words, and a 422 without field errors too", () => {
        expect(presentProblem(problemOf(400, { detail: "Pick a port between 1 and 65535." }))).toMatchObject({
            kind: "inline",
            tone: "error",
            summary: "Pick a port between 1 and 65535.",
        });
        expect(
            presentProblem(problemOf(409, { detail: "A Deployment is already running.", code: "conflict" })),
        ).toMatchObject({
            kind: "inline",
            summary: "A Deployment is already running.",
            technical: { status: 409, code: "conflict" },
        });
        expect(presentProblem(problemOf(422, { detail: "Request validation failed. params.appId" }))).toMatchObject({
            kind: "inline",
        });
    });

    it("asks to sign in again on a 401, without leaving the page", () => {
        expect(presentProblem(problemOf(401))).toMatchObject({
            kind: "signIn",
            summary: "Your session ended. Sign in again to continue where you were.",
        });
    });

    it("says there is no access on a 403, and asks for who the person is again so the controls that led here go", () => {
        expect(presentProblem(problemOf(403, { detail: "This API key can only read." }))).toMatchObject({
            kind: "noAccess",
            summary: "You don't have access to this.",
            refetchMe: true,
        });
    });

    it("shows a not-found block on a 404, a rate limit on a 429, and an offline Compute in amber with its fix", () => {
        expect(presentProblem(problemOf(404))).toMatchObject({ kind: "notFound", summary: "Not found." });
        expect(presentProblem(problemOf(429, { code: "rate_limited" }))).toMatchObject({
            kind: "inline",
            summary: "Too many attempts. Try again in a minute.",
        });
        const offline = problemOf(503, {
            detail: "Fastploy can't reach this Compute right now. Check that its Servers are online, then try again.",
            code: "compute_offline",
            fix: "Check that its Servers are online, then try again.",
        });
        expect(presentProblem(offline)).toEqual({
            kind: "inline",
            tone: "warning",
            summary: "Fastploy can't reach this Compute right now.",
            fix: "Check that its Servers are online, then try again.",
            technical: { status: 503, code: "compute_offline", requestId: undefined },
        });
    });

    it("keeps an unexpected failure's text private, and shows the request ID under Technical details", () => {
        expect(
            presentProblem(problemOf(500, { detail: "Something failed on our side. Try again.", requestId: "req-1" })),
        ).toEqual({
            kind: "inline",
            tone: "error",
            summary: "Something failed on our side. Try again.",
            technical: { status: 500, code: undefined, requestId: "req-1" },
        });
        expect(presentProblem(problemOf(502, { detail: "<html>bad gateway</html>" }))).toMatchObject({
            summary: "Something failed on our side. Try again.",
        });
    });
});

describe("showFieldErrors", () => {
    it("sets each field's first message on the form, and says whether there were any", () => {
        const setError = vi.fn();
        const fields = presentProblem(
            problemOf(422, { errors: { name: ["Enter a name.", "Too short."], "limits.cpu": ["Enter a number."] } }),
        );
        expect(showFieldErrors(fields, setError)).toBe(true);
        expect(setError.mock.calls).toEqual([
            ["name", { type: "server", message: "Enter a name." }],
            ["limits.cpu", { type: "server", message: "Enter a number." }],
        ]);
        expect(showFieldErrors(presentProblem(problemOf(400)), setError)).toBe(false);
    });
});
