import {
    IconBrandDocker as DockerIcon,
    IconBrandGithub as GithubIcon,
    IconBrandGitlab as GitlabIcon,
} from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { RegistryConnectionView } from "@/shared/contracts/app/integrations";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { useDeleteCredential } from "../integration-actions";
import { EditDeleteMenu, IntegrationRow, IntegrationRows, RowMark } from "../integration-card";
import { RegistryConnectionDialog } from "./registry-connection-dialog";

const providers: Record<string, { label: string; icon: React.ComponentType }> = {
    DOCKER_HUB: { label: "Docker Hub", icon: DockerIcon },
    GHCR: { label: "GitHub Container Registry", icon: GithubIcon },
    GITLAB: { label: "GitLab Registry", icon: GitlabIcon },
};
const genericProvider = { label: "Other registry", icon: ProductIcon.containerRegistry };

export function RegistryConnectionsList({ connections }: { connections: RegistryConnectionView[] }) {
    const paged = usePagedItems(connections);
    return (
        <div>
            <IntegrationRows>
                {paged.items.map((connection) => (
                    <RegistryConnectionRow key={connection.id} connection={connection} />
                ))}
            </IntegrationRows>
            {paged.pager}
        </div>
    );
}

function RegistryConnectionRow({ connection }: { connection: RegistryConnectionView }) {
    const [editing, setEditing] = useState(false);
    const provider = providers[connection.provider] ?? genericProvider;
    const remove = useDeleteCredential(appContracts.deleteRegistryConnection, connection, {
        description: "Apps pulling with it switch to another Container Registry that covers their image.",
        deleted: "Container Registry deleted",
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
                meta={`${connection.name === provider.label ? "" : `${provider.label} · `}${connection.registryHost}`}
                menu={
                    <EditDeleteMenu
                        label={connection.name}
                        onEdit={() => setEditing(true)}
                        onDelete={() => void remove()}
                    />
                }
            />
            <RegistryConnectionDialog connection={connection} open={editing} onOpenChange={setEditing} />
        </>
    );
}
