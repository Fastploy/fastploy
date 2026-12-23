import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { EnvironmentReference } from "@/web/components/custom/environment-reference";
import { EnvironmentVariableEditor } from "@/web/components/custom/environment-variable-editor";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import FullLoadingSpinner from "@/web/components/ui/full-loading-spinner";
import { HelpHint } from "@/web/components/ui/help-hint";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";

/** Variables every App in the Environment can reference, like a shared API URL or database address. */
export function SharedVariablesDialog({
    environment,
    open,
    onOpenChange,
}: {
    environment?: { id: string; name: string };
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const [edited, setEdited] = useState<string>();
    const variables = useApiQuery(
        appContracts.getSharedVariables,
        { params: { environmentId: environment?.id ?? "" } },
        // They often hold credentials: read each time the dialog opens, and not kept once it closes.
        { enabled: open && Boolean(environment), gcTime: 0, staleTime: 0 },
    );
    const saveVariables = useApiMutation(appContracts.saveSharedVariables, { problems: "caller" });
    const saved = variables.data?.variables;
    const value = edited ?? saved ?? "";
    const pending = saveVariables.isPending;
    const changeOpen = (next: boolean) => {
        if (!next) setEdited(undefined);
        onOpenChange(next);
    };

    const save = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!environment) return;
        const done = await Toast.fromMutation(
            () =>
                saveVariables
                    .mutateAsync({ params: { environmentId: environment.id }, body: { variables: value } })
                    .then(() => true),
            "Shared variables saved",
        );
        if (done) changeOpen(false);
    };

    return (
        <Dialog open={open} onOpenChange={changeOpen}>
            <DialogContent size="lg">
                <DialogHeader>
                    <DialogTitle>Shared variables</DialogTitle>
                    <DialogDescription className="flex items-center gap-2">
                        Variables every App in {environment?.name ?? "this Environment"} can use.
                        <HelpHint label="How Apps use them">
                            An App reads one by setting a variable to <EnvironmentReference />.
                        </HelpHint>
                    </DialogDescription>
                </DialogHeader>
                <form onSubmit={Actions.handler(save)} className="contents">
                    <DialogBody>
                        {saved === undefined ? (
                            variables.error ? (
                                <ErrorBlock
                                    presentation={presentFailure(variables.error)}
                                    onRetry={variables.refetch}
                                />
                            ) : (
                                <FullLoadingSpinner />
                            )
                        ) : (
                            <EnvironmentVariableEditor
                                value={value}
                                onChange={setEdited}
                                emptyMessage="No shared variables yet."
                            />
                        )}
                    </DialogBody>
                    <DialogFooter>
                        <Button type="button" variant="outline" onClick={() => changeOpen(false)}>
                            Cancel
                        </Button>
                        <Button type="submit" disabled={pending || saved === undefined || value === saved}>
                            Save changes
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
