import type { AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";
import { WizardProgress } from "@/web/components/custom/wizard";
import type { SourceType, StepId } from "./types";

export function AppSourceWizardProgress({
    step,
    formData,
    includeVariables,
}: {
    step: StepId;
    formData: AppSourceInfoInputModel;
    includeVariables: boolean;
}) {
    const steps = getProgressSteps(formData.sourceType as SourceType, includeVariables);
    const current = Math.max(
        0,
        steps.findIndex((item) => item.id === step),
    );
    return <WizardProgress steps={steps.map(({ label }) => label)} current={current} />;
}

/** Source, build, variables, review: the order the source is decided in. */
function getProgressSteps(sourceType: SourceType, includeVariables: boolean): Array<{ id: StepId; label: string }> {
    const variables = includeVariables ? [{ id: "variables" as const, label: "Variables" }] : [];
    if (sourceType === "CONTAINER") {
        return [
            { id: "source", label: "Source" },
            { id: "container-image", label: "Image" },
            ...variables,
            { id: "summary", label: "Review" },
        ];
    }
    return [
        { id: "source", label: "Source" },
        {
            id: sourceType === "GITHUB" ? "github-repository" : sourceType === "GIT" ? "git-url" : "ssh-url",
            label: "Repository",
        },
        { id: "branch", label: "Branch" },
        { id: "build", label: "Build" },
        ...variables,
        { id: "summary", label: "Review" },
    ];
}
