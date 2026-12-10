import { IconCheck, IconX } from "@tabler/icons-react";
import { Spinner } from "@/web/components/ui/spinner";
import { installStepLabels } from "./server-install-steps";
import type { InstallStep } from "./use-server-setup";

function StepIcon({ state }: { state: InstallStep["state"] }) {
    if (state === "RUNNING") return <Spinner className="text-muted-foreground" aria-label="In progress" />;
    if (state === "FAILED") return <IconX role="img" aria-label="Failed" className="size-4 text-danger" />;
    return <IconCheck role="img" aria-label="Done" className="size-4 text-success" />;
}

/**
 * The installer's progress on the new Server, step by step as it reports them. A failed step shows its reason, such as
 * every rule the preflight refused, so the person running the command can fix the Server and run it again.
 */
export function InstallProgress({ steps }: { steps: InstallStep[] }) {
    if (steps.length === 0) return null;
    return (
        <ol aria-label="Install progress" className="space-y-2">
            {steps.map(({ step, state, detail }) => (
                <li key={step} className="flex items-start gap-3 text-copy-14">
                    <span className="mt-px flex size-5 shrink-0 items-center justify-center">
                        <StepIcon state={state} />
                    </span>
                    <div className="min-w-0 flex-1">
                        <p className={state === "FAILED" ? "text-danger" : "text-foreground"}>
                            {installStepLabels[step]}
                        </p>
                        {state === "FAILED" && detail && (
                            <p className="whitespace-pre-line break-words text-copy-13 text-muted-foreground">
                                {detail}
                            </p>
                        )}
                    </div>
                </li>
            ))}
        </ol>
    );
}
