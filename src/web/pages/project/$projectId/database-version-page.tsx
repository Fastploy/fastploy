import { useId, useState } from "react";
import { projectsContracts } from "@/shared/contracts/app/projects";
import type { TemplateOption } from "@/shared/model/app-template.model";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { DatabaseServerSelect } from "@/web/components/custom/database-server-select";
import { SubmitButton } from "@/web/components/custom/submit-button";
import { DialogBody, DialogFooter } from "@/web/components/ui/dialog";
import { Label } from "@/web/components/ui/label";
import { useApiQuery } from "@/web/lib/api/use-api";
import { resolveTemplateIconSource } from "@/web/lib/utils/app-icon.utils";
import { MenuHeader } from "./menu-rows";
import { recommendedVersion, versionLabel } from "./template-detail.utils";

export type NewDatabase = { version: string | undefined; serverId: string | undefined };

/**
 * The New menu's step after a database: its version, the recommended one chosen, and its Server when the Compute has
 * several for databases, Automatic chosen, so Enter adds it as it is. It waits
 * on the canvas until the deploy bar deploys it; its size changes later in its settings.
 */
export function DatabaseVersionPage({
    projectId,
    environmentId,
    template,
    busy,
    back,
    add,
}: {
    projectId: string;
    environmentId: string;
    template: TemplateOption;
    busy: boolean;
    back: () => void;
    add: (database: NewDatabase) => void;
}) {
    const [version, setVersion] = useState(() => recommendedVersion(template));
    const [serverId, setServerId] = useState<string | null>(null);
    const versionId = useId();
    const serverFieldId = useId();
    // Adding never waits for the Servers: until they are read, or if they can't be, the database takes Automatic.
    const { data: choices } = useApiQuery(projectsContracts.listDatabaseServers, {
        params: { projectId },
        query: { environmentId, templateName: template.name },
    });
    const { versions } = template;
    return (
        <form
            className="flex min-h-0 flex-col"
            onSubmit={(event) => {
                event.preventDefault();
                add({ version, serverId: serverId ?? undefined });
            }}
        >
            <MenuHeader
                title={template.name}
                description={template.description}
                back={back}
                mark={
                    <span className="mark lg" aria-hidden="true">
                        <img src={resolveTemplateIconSource(template.iconName)} alt="" width={20} height={20} />
                    </span>
                }
            />
            <DialogBody className="space-y-4">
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
                {choices && choices.servers.length > 1 && (
                    <div className="space-y-2">
                        <Label htmlFor={serverFieldId}>Server</Label>
                        <DatabaseServerSelect
                            id={serverFieldId}
                            choices={choices}
                            value={serverId}
                            onChange={setServerId}
                        />
                    </div>
                )}
            </DialogBody>
            <DialogFooter>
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
