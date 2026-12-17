import {
    IconBrandDocker as DockerIcon,
    IconBrandGithubFilled as GithubIcon,
    IconBrandGitlab as GitlabIcon,
} from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { RegistryConnectionView } from "@/shared/contracts/app/integrations";
import { useShowAll } from "@/web/components/custom/list-limit";
import { ProductIcon } from "@/web/components/custom/product-icons";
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
    const paged = useShowAll(connections, { limit: 5, noun: "registries" });
    return (
        <div>
            <IntegrationRows>
                {paged.items.map((connection) => (
                    <RegistryConnectionRow key={connection.id} connection={connection} />
                ))}
                {paged.more}
            </IntegrationRows>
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
