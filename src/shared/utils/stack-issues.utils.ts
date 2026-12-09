import type { StackIssue } from "@/shared/model/stack.model";

export function stackIssueKey(issue: StackIssue): string {
    return JSON.stringify([issue.severity, issue.code, issue.serviceName ?? null, issue.path ?? null, issue.message]);
}

export function uniqueStackIssues(issues: readonly StackIssue[]): StackIssue[] {
    return [...new Map(issues.map((issue) => [stackIssueKey(issue), issue])).values()];
}
