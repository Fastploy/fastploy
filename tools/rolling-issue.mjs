#!/usr/bin/env node
/**
 * Keeps one GitHub issue per nightly report up to date, so a report never opens a second issue:
 *
 *   node tools/rolling-issue.mjs open TITLE BODY_FILE   creates the issue, or reopens and rewrites the one with TITLE
 *   node tools/rolling-issue.mjs close TITLE MESSAGE    comments MESSAGE on the open issue with TITLE and closes it
 *
 * It calls the GitHub CLI, which reads GH_TOKEN and GH_REPO.
 */
import { execFileSync } from "node:child_process";

const defaultGh = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

/** The newest issue with exactly this title, open or closed. Search matches words, so the title is checked again. */
export function findIssue(title, gh = defaultGh) {
    const found = JSON.parse(
        gh([
            "issue",
            "list",
            "--state",
            "all",
            "--search",
            `"${title}" in:title`,
            "--json",
            "number,title,state",
            "--limit",
            "20",
        ]),
    );
    return found.filter((issue) => issue.title === title).sort((a, b) => b.number - a.number)[0];
}

export function openIssue(title, bodyFile, gh = defaultGh) {
    const issue = findIssue(title, gh);
    if (!issue) {
        gh(["issue", "create", "--title", title, "--body-file", bodyFile]);
        return "created";
    }
    if (issue.state !== "OPEN") gh(["issue", "reopen", String(issue.number)]);
    gh(["issue", "edit", String(issue.number), "--body-file", bodyFile]);
    return issue.state === "OPEN" ? "updated" : "reopened";
}

export function closeIssue(title, message, gh = defaultGh) {
    const issue = findIssue(title, gh);
    if (issue?.state !== "OPEN") return "none open";
    gh(["issue", "close", String(issue.number), "--comment", message]);
    return "closed";
}

if (import.meta.main) {
    const [command, title, argument] = process.argv.slice(2);
    const commands = { open: openIssue, close: closeIssue };
    if (!commands[command] || !title || !argument) {
        throw new Error("Usage: node tools/rolling-issue.mjs open TITLE BODY_FILE | close TITLE MESSAGE");
    }
    console.log(`${title}: ${commands[command](title, argument)}`);
}
