import {
    IconBrandGithubFilled as GithubIcon,
    IconBrandGit as GitIcon,
    IconBrandGitlab as GitlabIcon,
} from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { GitConnectionView } from "@/shared/contracts/app/integrations";
import { useShowAll } from "@/web/components/custom/list-limit";
import { useDeleteCredential } from "../integration-actions";
import { EditDeleteMenu, IntegrationRow, IntegrationRows, RowMark } from "../integration-card";
import { GitConnectionDialog } from "./git-connection-dialog";

const providers: Record<string, { label: string; icon: React.ComponentType }> = {
    GITHUB: { label: "GitHub", icon: GithubIcon },
    GITLAB: { label: "GitLab", icon: GitlabIcon },
};
const genericProvider = { label: "Other Git host", icon: GitIcon };

export function GitConnectionsList({ connections }: { connections: GitConnectionView[] }) {
    const paged = useShowAll(connections, { limit: 5, noun: "connections" });
    return (
        <div>
            <IntegrationRows>
                {paged.items.map((connection) => (
                    <GitConnectionRow key={connection.id} connection={connection} />
                ))}
                {paged.more}
            </IntegrationRows>
        </div>
    );
}

function GitConnectionRow({ connection }: { connection: GitConnectionView }) {
    const [editing, setEditing] = useState(false);
    const provider = providers[connection.provider] ?? genericProvider;
    const remove = useDeleteCredential(appContracts.deleteGitConnection, connection, {
        description: "Apps using it must switch first.",
        deleted: "Git Connection deleted",
    });
    return (
        <>
            <IntegrationRow
                leading={
                    <RowMark>
                        <provider.icon />
                    </RowMark>
                }
                title={connection.name}
                // A connection named after its provider would say the name twice.
                meta={`${connection.name === provider.label ? "" : `${provider.label} · `}${connection.host}`}
                menu={
                    <EditDeleteMenu
                        label={connection.name}
                        onEdit={() => setEditing(true)}
                        onDelete={() => void remove()}
                    />
                }
            />
            <GitConnectionDialog connection={connection} open={editing} onOpenChange={setEditing} />
        </>
    );
}
