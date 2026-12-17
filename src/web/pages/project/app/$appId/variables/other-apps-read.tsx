import { useEffect, useState } from "react";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { databaseReferenceNames, referenceName, referenceVariable } from "@/shared/utils/reference-variable.utils";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { Actions } from "@/web/lib/utils/actions.utils";

/** The reference variables a database offers other Apps, each a chip that copies it. */
export function OtherAppsRead({
    app,
}: {
    app: Pick<AppExtendedModel, "id" | "name" | "appType" | "connectionPooling">;
}) {
    const service = referenceName(app);
    const references = ["HOST", ...databaseReferenceNames(app)].map((name) => referenceVariable(service, name));
    return (
        <section className="sp-section" aria-labelledby="other-apps-read-title">
            <h3 id="other-apps-read-title">
                Other Apps read
                <HelpHint>
                    Reference them instead of copying values: a password change reaches every App on its next deploy.
                </HelpHint>
            </h3>
            <ul className="chip-row" aria-label="Reference variables">
                {references.map((reference) => (
                    <li key={reference}>
                        <CopyChip value={reference} />
                    </li>
                ))}
            </ul>
        </section>
    );
}

function CopyChip({ value }: { value: string }) {
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        if (!copied) return;
        const timer = setTimeout(() => setCopied(false), 1_500);
        return () => clearTimeout(timer);
    }, [copied]);
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button
                    type="button"
                    className="chip font-mono"
                    aria-label={`Copy ${value}`}
                    onClick={Actions.handler(async () => {
                        await navigator.clipboard.writeText(value);
                        setCopied(true);
                    }, `Unable to copy ${value}.`)}
                >
                    {value}
                </button>
            </TooltipTrigger>
            <TooltipContent>{copied ? "Copied" : "Copy"}</TooltipContent>
        </Tooltip>
    );
}
