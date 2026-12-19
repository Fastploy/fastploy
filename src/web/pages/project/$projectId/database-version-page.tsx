import { IconArrowLeft as ArrowLeft } from "@tabler/icons-react";
import { useId, useState } from "react";
import type { TemplateOption } from "@/shared/model/app-template.model";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { SubmitButton } from "@/web/components/custom/submit-button";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogFooter } from "@/web/components/ui/dialog";
import { Label } from "@/web/components/ui/label";
import { resolveTemplateIconSource } from "@/web/lib/utils/app-icon.utils";
import { recommendedVersion, versionLabel } from "./template-detail.utils";

/**
 * The New menu's step after a database: its version, the recommended one chosen, so Enter adds it as it is. It waits
 * on the canvas until the deploy bar deploys it; its size changes later in its settings.
 */
export function DatabaseVersionPage({
    template,
    busy,
    back,
    add,
}: {
    template: TemplateOption;
    busy: boolean;
    back: () => void;
    add: (version: string | undefined) => void;
}) {
    const [version, setVersion] = useState(() => recommendedVersion(template));
    const versionId = useId();
    const { versions } = template;
    return (
        <form
            className="flex min-h-0 flex-col"
            onSubmit={(event) => {
                event.preventDefault();
                add(version);
            }}
        >
            <div className="flex items-center gap-2 px-2 pt-2">
                <Button type="button" variant="ghost" size="sm" className="h-7 gap-2 px-2" onClick={back}>
                    <ArrowLeft className="size-4" />
                    Database
                </Button>
            </div>
            <DialogBody className="space-y-6 px-4 py-4">
                <div className="flex items-center gap-3">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-brand-mark p-1">
                        <img
                            src={resolveTemplateIconSource(template.iconName)}
                            alt=""
                            width={24}
                            height={24}
                            className="size-6 object-contain"
                        />
                    </span>
                    <span className="min-w-0">
                        <span className="block text-heading-14">{template.name}</span>
                        <span className="block truncate text-copy-13 text-muted-foreground">
                            {template.description}
                        </span>
                    </span>
                </div>
                {version && (
                    <div className="space-y-2">
                        <Label htmlFor={versionId}>Version</Label>
                        <ChoiceSelect
                            value={version}
                            onValueChange={setVersion}
                            disabled={versions.length < 2}
                            triggerProps={{ id: versionId, className: "w-full" }}
                            options={versions.map((option) => ({
                                value: option.value,
                                label: versionLabel(option, versions),
                            }))}
                        />
                    </div>
                )}
            </DialogBody>
            <DialogFooter className="px-4 pt-3 pb-3">
                <p className="mr-auto text-copy-13 text-muted-foreground max-md:hidden">
                    It deploys with the rest when you press Deploy.
                </p>
                {/* The step opens on its button, so Enter adds the database on the version shown. */}
                <SubmitButton pending={busy} autoFocus>
                    Add {template.name}
                </SubmitButton>
            </DialogFooter>
        </form>
    );
}
