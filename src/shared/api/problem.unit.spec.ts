import { ApiProblem } from "./problem";

describe("ApiProblem", () => {
    it("reads the code, field errors, fix and request ID a problem carries, and keeps every member", async () => {
        const problem = await ApiProblem.from(
            Response.json(
                {
                    type: "about:blank",
                    title: "Unprocessable Entity",
                    status: 422,
                    detail: "Check the highlighted fields.",
                    code: "validation",
                    errors: { name: ["Enter a name."] },
                    fix: "Rename it.",
                    requestId: "req-1",
                    minimum: "0.6.0",
                },
                { status: 422 },
            ),
        );
        expect(problem).toMatchObject({
            status: 422,
            code: "validation",
            errors: { name: ["Enter a name."] },
            fix: "Rename it.",
            requestId: "req-1",
        });
        expect(problem.members).toMatchObject({ minimum: "0.6.0", code: "validation" });
    });

    it("leaves out a member of the wrong shape, and keeps the others", () => {
        const problem = new ApiProblem(400, {
            title: "Bad Request",
            errors: "name is wrong",
            code: 7,
            fix: "Rename it.",
        });
        expect([problem.code, problem.errors, problem.fix, problem.requestId]).toEqual([
            undefined,
            undefined,
            "Rename it.",
            undefined,
        ]);
        expect(problem.message).toBe("Bad Request");
    });
});
