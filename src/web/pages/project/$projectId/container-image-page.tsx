import {
    IconArrowLeft as Back,
    IconPuzzleFilled as Connect,
    IconPackageFilled as Image,
    IconCirclePlusFilled as Plus,
    IconTagFilled as Tag,
} from "@tabler/icons-react";
import { useId, useState } from "react";
import type { InputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";
import type { RegistryConnectionChoice } from "@/shared/model/container-registry-connection-edit.model";
import { registryConnectionCovers } from "@/shared/utils/registry-host.utils";
import { CommandGroup } from "@/web/components/ui/command";
import { Input } from "@/web/components/ui/input";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { ImagePullNote } from "@/web/pages/settings/integrations/registries/image-pull-note";
import { RegistryConnectionDialog } from "@/web/pages/settings/integrations/registries/registry-connection-dialog";
import {
    type Lookup,
    useImageInspection,
    useImageTags,
    useRegistryConnectionChoices,
    useRegistryRepositories,
} from "@/web/pages/settings/integrations/registries/use-image-picker";
import { LoadingRow, MenuRow } from "./menu-rows";

type QuickSource = InputOf<typeof appContracts.createAppFromQuickSource>["body"]["source"];
/** Adds an App to the canvas from its source; `key` shows its row busy meanwhile, and `label` names it in the toast. */
export type QuickCreate = (key: string, source: QuickSource, label: string) => Promise<void>;
type Browse = { connection: RegistryConnectionChoice; repository?: string };
type Saved = (connection: RegistryConnectionChoice) => void;
/** Opens the registry dialog; `saved` gets the connection it saved. */
export type ConnectRegistry = (saved: Saved) => void;

/**
 * The registry dialog the Container Image page opens, for its menu to render outside the menu's list: rendered inside
 * it, the dialog's keys would still reach the list through React, so Enter would pick a row instead of submitting
 * and the arrows would move through the rows.
 */
export function useConnectRegistry() {
    const [saved, setSaved] = useState<{ then: Saved }>();
    const dialog = saved && (
        <RegistryConnectionDialog
            open
            onOpenChange={(open) => {
                if (!open) setSaved(undefined);
            }}
            onSaved={saved.then}
        />
    );
    const connect: ConnectRegistry = (then) => setSaved({ then });
    return { connect, dialog };
}

const matches = (value: string, search: string) => value.toLowerCase().includes(search.trim().toLowerCase());

/**
 * The New menu's Container Image page. The search box holds the image: type any reference, or browse a Registry
 * connection's repositories and tags, where the search box filters them. The page says which connection pulls
 * the image and which port it listens on, and warns when a private image has no connection.
 */
export function ContainerImagePage({
    image,
    busy,
    quickCreate,
    setSearch,
    connectRegistry,
}: {
    image: string;
    busy?: string;
    quickCreate: QuickCreate;
    setSearch: (search: string) => void;
    connectRegistry: ConnectRegistry;
}) {
    const [browse, setBrowse] = useState<Browse>();
    const [chosen, setChosen] = useState<RegistryConnectionChoice>();
    const [reads, setReads] = useState(0);
    const connections = useRegistryConnectionChoices(reads);
    // A connection picked by browsing pulls the image as long as it covers what the search box holds.
    const connection = chosen && registryConnectionCovers(chosen.registryHost, image) ? chosen : undefined;

    if (browse?.repository)
        return (
            <TagRows
                browse={browse as Required<Browse>}
                search={image}
                back={() => {
                    setBrowse({ connection: browse.connection });
                    setSearch("");
                }}
                pick={(tag) => {
                    setChosen(browse.connection);
                    setBrowse(undefined);
                    setSearch(`${browse.repository}:${tag}`);
                }}
            />
        );
    if (browse)
        return (
            <RepositoryRows
                connection={browse.connection}
                search={image}
                back={() => {
                    setBrowse(undefined);
                    setSearch("");
                }}
                pick={(repository) => {
                    setBrowse({ connection: browse.connection, repository });
                    setSearch("");
                }}
            />
        );
    return (
        <>
            {image && <AddImage image={image} connection={connection} busy={busy} quickCreate={quickCreate} />}
            <RegistryRows
                connections={connections}
                open={(choice) => {
                    setBrowse({ connection: choice });
                    setSearch("");
                }}
                connect={() =>
                    connectRegistry((choice) => {
                        setReads((count) => count + 1);
                        setBrowse({ connection: choice });
                        setSearch("");
                    })
                }
            />
        </>
    );
}

function AddImage({
    image,
    connection,
    busy,
    quickCreate,
}: {
    image: string;
    connection?: RegistryConnectionChoice;
    busy?: string;
    quickCreate: QuickCreate;
}) {
    const [port, setPort] = useState("");
    const portId = useId();
    const inspection = useImageInspection(image, connection?.id ?? null);
    const detected = inspection.value?.ports[0];
    const add = () =>
        void quickCreate(
            "image",
            {
                kind: "image",
                containerImageSource: image,
                containerRegistryConnectionId: connection?.id ?? null,
                port: Number(port) || detected,
            },
            image,
        );
    // A registry that answers "no such image" is sure; a refusal or an outage may be about access.
    const missing = inspection.value?.problem === "not_found";
    return (
        <>
            <MenuRow
                value={`image:${image}`}
                icon={Image}
                label={image}
                mono
                busy={busy === "image"}
                disabled={missing}
                onSelect={add}
            />
            <div className="space-y-2 px-3 pt-1 pb-3">
                <ImagePullNote inspection={inspection} />
                <div className="flex items-center gap-2 text-copy-13 text-muted-foreground">
                    <label htmlFor={portId}>Port</label>
                    <Input
                        id={portId}
                        type="number"
                        min={1}
                        max={65_535}
                        className="h-7 w-24"
                        value={port}
                        placeholder={detected === undefined ? "None" : String(detected)}
                        onChange={(event) => setPort(event.target.value)}
                    />
                    {!port && inspection.value && (
                        <span>{detected === undefined ? "no port, so no domain" : "from the image"}</span>
                    )}
                </div>
            </div>
        </>
    );
}

/** The Registry connections to browse, and for admins a way to add one here, which opens its repositories once saved. */
function RegistryRows({
    connections,
    open,
    connect,
}: {
    connections: Lookup<RegistryConnectionChoice[]>;
    open: (connection: RegistryConnectionChoice) => void;
    connect: () => void;
}) {
    const { permissions } = usePermissions();
    if (connections.loading) return <LoadingRow label="Loading Registry connections" />;
    const choices = connections.value ?? [];
    const canAdd = permissions?.can.manageOrganization === true;
    if (choices.length === 0 && !canAdd) return null;
    return (
        <CommandGroup heading={choices.length ? "Browse a registry" : "Private images"}>
            {choices.map((choice) => (
                <MenuRow
                    key={choice.id}
                    value={`registry:${choice.id}`}
                    icon={Connect}
                    label={choice.name}
                    detail={choice.registryHost}
                    next
                    onSelect={() => open(choice)}
                />
            ))}
            {canAdd && (
                <MenuRow
                    value="registry:connect"
                    icon={Plus}
                    label="Connect a registry"
                    detail={choices.length ? undefined : "GHCR, Docker Hub, GitLab and others"}
                    onSelect={connect}
                />
            )}
        </CommandGroup>
    );
}

function RepositoryRows({
    connection,
    search,
    back,
    pick,
}: {
    connection: RegistryConnectionChoice;
    search: string;
    back: () => void;
    pick: (repository: string) => void;
}) {
    const repositories = useRegistryRepositories(connection.id);
    return (
        <>
            <MenuRow value="back" icon={Back} label={connection.name} detail="All registries" onSelect={back} />
            <Listing
                lookup={repositories}
                search={search}
                loading="Loading repositories"
                empty={`${connection.name} lists no repositories. Type the image name instead.`}
                render={(repository) => (
                    <MenuRow
                        key={repository}
                        value={`repository:${repository}`}
                        icon={Image}
                        label={repository}
                        mono
                        next
                        onSelect={() => pick(repository)}
                    />
                )}
            />
        </>
    );
}

function TagRows({
    browse,
    search,
    back,
    pick,
}: {
    browse: Required<Browse>;
    search: string;
    back: () => void;
    pick: (tag: string) => void;
}) {
    const tags = useImageTags(browse.repository, browse.connection.id);
    return (
        <>
            <MenuRow
                value="back"
                icon={Back}
                label={browse.repository}
                mono
                detail="All repositories"
                onSelect={back}
            />
            <Listing
                lookup={tags}
                search={search}
                loading="Loading tags"
                empty={`${browse.repository} has no tags.`}
                render={(tag) => (
                    <MenuRow key={tag} value={`tag:${tag}`} icon={Tag} label={tag} mono onSelect={() => pick(tag)} />
                )}
            />
        </>
    );
}

/** A loaded list filtered by the search box, or what stands in for it while loading, failed or empty. */
function Listing({
    lookup,
    search,
    loading,
    empty,
    render,
}: {
    lookup: Lookup<string[]>;
    search: string;
    loading: string;
    empty: string;
    render: (item: string) => React.ReactNode;
}) {
    if (lookup.loading) return <LoadingRow label={loading} />;
    if (lookup.error) return <p className="px-3 py-4 text-copy-13 text-danger">{lookup.error}</p>;
    const items = (lookup.value ?? []).filter((item) => matches(item, search));
    if (items.length === 0)
        return (
            <p className="px-3 py-4 text-copy-13 text-muted-foreground">
                {search ? `Nothing matches “${search}”.` : empty}
            </p>
        );
    return items.map(render);
}
