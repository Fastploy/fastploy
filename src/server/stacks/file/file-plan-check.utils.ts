import { type FilePlan, planHasChanges, planIsSafe } from "@/shared/model/fastploy-plan.model";

type PlanPreview = Pick<FilePlan, "status" | "issues" | "services" | "missingSecrets" | "secretSource">;

const actionLabels = {
    create: "New",
    update: "Changes",
    unchanged: "Unchanged",
    orphaned: "Leaves the file",
    blocked: "Blocked",
};

const count = (amount: number, one: string, many: string) => `${amount} ${amount === 1 ? one : many}`;

function title(plan: PlanPreview, environmentName: string) {
    const blocked = plan.services.filter(({ action }) => action === "blocked").length;
    const changed = plan.services.filter(({ action }) => action !== "unchanged").length;
    if (plan.status === "INVALID") return "fastploy.yaml has problems";
    if (blocked) return count(blocked, "blocked change", "blocked changes");
    if (changed) return `Changes ${count(changed, "service", "services")} in ${environmentName}`;
    return `No changes to ${environmentName}`;
}

function conclusion(plan: PlanPreview): "success" | "neutral" | "failure" {
    if (plan.status === "INVALID" || plan.services.some(({ action }) => action === "blocked")) return "failure";
    return plan.missingSecrets.length ? "neutral" : "success";
}

function serviceTable(plan: PlanPreview) {
    if (!plan.services.length) return [];
    return [
        "| Service | Plan | Details |",
        "| --- | --- | --- |",
        ...plan.services.map(
            (service) =>
                `| ${service.service} | ${actionLabels[service.action]} | ${[service.reason, ...service.changes, service.pull, service.warning].filter(Boolean).join("; ").replaceAll("|", "\\|")} |`,
        ),
    ];
}

function secretLines(plan: PlanPreview) {
    if (!plan.missingSecrets.length) return [];
    return [
        "",
        `Secrets without a value${plan.secretSource === "vault" ? " in Zeeli Vault" : ""}:`,
        ...plan.missingSecrets.map(({ service, names }) => `- ${service}: ${names.join(", ")}`),
    ];
}

/** Merging is the review, so a safe plan applies by itself when pushes deploy. */
function mergeLine(plan: PlanPreview, environmentName: string, autoDeploy: boolean) {
    if (plan.status === "INVALID" || !planHasChanges(plan)) return [];
    if (!autoDeploy)
        return ["", `Merging plans this for ${environmentName}; it applies once someone applies the plan in Fastploy.`];
    if (planIsSafe(plan)) return ["", `Merging applies this plan to ${environmentName}.`];
    const why = plan.missingSecrets.length ? "until its secrets are set" : "until someone reviews it in Fastploy";
    return ["", `Merging plans this for ${environmentName}; it waits ${why}.`];
}

/** Missing secrets make it neutral, since someone can set them before merging. */
export function planCheck(plan: PlanPreview, environmentName: string, autoDeploy: boolean) {
    const lines = [
        ...plan.issues.map(
            (issue) => `- ${issue.line ? `Line ${issue.line}` : issue.path || "File"}: ${issue.message}`,
        ),
        ...serviceTable(plan),
        ...secretLines(plan),
        ...mergeLine(plan, environmentName, autoDeploy),
    ];
    return {
        conclusion: conclusion(plan),
        title: title(plan, environmentName),
        summary: lines.join("\n") || "Nothing to change.",
    };
}
