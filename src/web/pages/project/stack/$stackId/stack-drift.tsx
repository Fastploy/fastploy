import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { FileStackWorkspaceModel } from "@/shared/model/file-stack.model";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Link } from "@/web/components/ui/link";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { Spinner } from "@/web/components/ui/spinner";
import { useApiMutation } from "@/web/lib/api/use-api";
import { asActionResult } from "../../app/$appId/use-app-setting-save";
import { toastFileProposal } from "./file-proposal-toast";
import { overrideText } from "./stack-drift.utils";

/**
 * Settings of the Stack's Apps saved in the dashboard as temporary overrides, which the next apply of
 * fastploy.yaml would undo, and the one action that writes them all to the file in a pull request.
 */
export default function StackDrift({ stack, canWrite }: { stack: FileStackWorkspaceModel; canWrite: boolean }) {
    const proposal = useApiMutation(appContracts.proposeDriftToFile, { problems: "caller" });
    const [writing, setWriting] = useState(false);
    const changed = stack.members.filter(({ overrides }) => overrides?.length);
    if (changed.length === 0) return null;

    const write = async () => {
        setWriting(true);
        try {
            toastFileProposal(
                await asActionResult(() => proposal.mutateAsync({ params: { stackId: stack.id } })),
                "Merging it writes these settings to fastploy.yaml.",
            );
        } finally {
            setWriting(false);
        }
    };

    return (
        <Card>
            <CardHeader
                actions={
                    canWrite && (
                        <Button size="sm" variant="outline" disabled={writing} onClick={() => void write()}>
                            {writing && <Spinner />}
                            Write to fastploy.yaml
                        </Button>
                    )
                }
            >
                <CardTitle>Changed in the dashboard</CardTitle>
                <CardDescription>These differ from fastploy.yaml until it applies again.</CardDescription>
            </CardHeader>
            <CardContent>
                <ListRowGroup>
                    {changed.map((member) => (
                        <ListRow key={member.id} asChild interactive density="comfortable">
                            <Link href={appPath({ ...stack, appId: member.appId, tab: "settings" })}>
                                <div className="min-w-0 flex-1">
                                    <p className="truncate text-copy-14">{member.serviceName}</p>
                                    <ul className="font-mono text-copy-13 text-muted-foreground">
                                        {member.overrides?.map((override) => (
                                            <li key={override.key} className="wrap-anywhere">
                                                {overrideText(override)}
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            </Link>
                        </ListRow>
                    ))}
                </ListRowGroup>
            </CardContent>
        </Card>
    );
}
