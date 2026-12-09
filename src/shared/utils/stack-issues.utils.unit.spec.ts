import type { StackIssue } from "@/shared/model/stack.model";
import { stackIssueKey, uniqueStackIssues } from "./stack-issues.utils";

const issue: StackIssue = {
    severity: "ERROR",
    code: "MISSING_VARIABLE",
    path: "PEXELS_API_KEY",
    message: "API key required",
};

it("collapses duplicate saved findings in their original order", () => {
    const other = { ...issue, path: "BETTER_AUTH_SECRET", message: "Auth secret required" };
    expect(uniqueStackIssues([issue, other, { ...issue }, { ...other }])).toEqual([issue, other]);
});

it("preserves distinct messages, severities, and service scopes with unique keys", () => {
    const findings: StackIssue[] = [
        issue,
        { ...issue, message: "Set a key for image search" },
        { ...issue, serviceName: "stack" },
        { ...issue, severity: "WARNING" },
        { ...issue, serviceName: "web-api", path: "TOKEN" },
        { ...issue, serviceName: "web", path: "api-TOKEN" },
    ];
    expect(uniqueStackIssues(findings)).toEqual(findings);
    expect(new Set(findings.map(stackIssueKey)).size).toBe(findings.length);
});

it("keeps keys stable when findings are reordered or objects are reconstructed", () => {
    expect(
        stackIssueKey({ message: issue.message, path: issue.path, code: issue.code, severity: issue.severity }),
    ).toBe(stackIssueKey(issue));
    const other = { ...issue, path: "OTHER" };
    expect(uniqueStackIssues([other, issue]).map(stackIssueKey)).toEqual([stackIssueKey(other), stackIssueKey(issue)]);
});
