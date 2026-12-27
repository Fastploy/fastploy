import { type ReactNode, useId } from "react";
import { appDatabaseContracts } from "@/shared/contracts/app/app-database";
import { DatabaseServerSelect } from "@/web/components/custom/database-server-select";
import { ServerName } from "@/web/components/custom/server-name";
import { Button } from "@/web/components/ui/button";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { MOVE_REFRESH_MS, MoveVolumeDialog } from "../volumes/move-volume-dialog";

const TITLE_ID = "database-server-title";

function Section({ children }: { children: ReactNode }) {
    return (
        <section className="sp-section" aria-labelledby={TITLE_ID}>
            <div className="sp-heading">
                <h3 id={TITLE_ID}>Server</h3>
            </div>
            {children}
        </section>
    );
}

/** The Server a database is on, with Move, or the choice of one until its first deploy makes it there. */
export function DatabaseServer({ appId, appName, readonly }: { appId: string; appName: string; readonly: boolean }) {
    const input = { params: { appId } };
    const { data } = useApiQuery(appDatabaseContracts.getDatabaseServer, input, {
        refetchInterval: ({ state }) => (state.data?.moving ? MOVE_REFRESH_MS : false),
    });
    const choose = useApiMutation(appDatabaseContracts.chooseDatabaseServer);
    const choiceId = useId();
    if (!data) return null;
    const { server, volumeId, moving, choices, chosenServerId } = data;
    if (server && volumeId)
        return (
            <Section>
                <div className="flex items-center justify-between gap-3">
                    <ServerName name={server.name} />
                    {!readonly && (
                        <MoveVolumeDialog volumeId={volumeId} name={appName}>
                            <Button variant="outline" size="sm">
                                {moving ? "Moving…" : "Move"}
                            </Button>
                        </MoveVolumeDialog>
                    )}
                </div>
            </Section>
        );
    // One Server leaves nothing to choose.
    if (!choices || (choices.servers.length < 2 && !chosenServerId)) return null;
    return (
        <Section>
            <DatabaseServerSelect
                id={choiceId}
                labelledBy={TITLE_ID}
                choices={choices}
                value={chosenServerId}
                onChange={(serverId) => choose.mutate({ ...input, body: { serverId } })}
                disabled={readonly || choose.isPending}
            />
        </Section>
    );
}
