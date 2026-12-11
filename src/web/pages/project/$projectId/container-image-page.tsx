import {
    IconArrowLeft as Back,
    IconChevronRight as ChevronRight,
    IconPlugConnected as Connect,
    IconPackage as Image,
    IconLoader2 as Loader,
    IconTag as Tag,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { type ComponentType, type ReactNode, useId, useState } from "react";
import type { RegistryConnectionChoice } from "@/shared/model/container-registry-connection-edit.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { registryConnectionCovers } from "@/shared/utils/registry-host.utils";
import { CommandGroup, CommandItem } from "@/web/components/ui/command";
import { Input } from "@/web/components/ui/input";
import { cn } from "@/web/lib/utils/utils";
import { ImagePullNote } from "@/web/pages/settings/integrations/registries/image-pull-note";
import {
    type Lookup,
    useImageInspection,
    useImageTags,
    useRegistryConnectionChoices,
    useRegistryRepositories,
} from "@/web/pages/settings/integrations/registries/use-image-picker";
import { QuickActions } from "./quick-actions";
import type { QuickNext } from "./quick-actions.utils";

type QuickCreate = (key: string, input: object, label: string, next?: QuickNext) => Promise<void>;
type Browse = { connection: RegistryConnectionChoice; repository?: string };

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
}: {
    image: string;
    busy?: string;
    quickCreate: QuickCreate;
    setSearch: (search: string) => void;
}) {
    const [browse, setBrowse] = useState<Browse>();
    const [chosen, setChosen] = useState<RegistryConnectionChoice>();
    const connections = useRegistryConnectionChoices();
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
    const add = (next: QuickNext) =>
        void quickCreate(
            "image",
            {
                kind: "image",
                containerImageSource: image,
                containerRegistryConnectionId: connection?.id ?? null,
                port: Number(port) || detected,
            },
            image,
            next,
        );
    // A registry that answers "no such image" is sure; a refusal or an outage may be about access.
    const missing = inspection.value?.problem === "not_found";
    return (
        <>
            <Row
                value={`image:${image}`}
                icon={Image}
                label={image}
                mono
                busy={busy === "image"}
                disabled={missing}
                actions={!missing && <QuickActions onVariablesFirst={() => add("variables")} />}
                onSelect={() => add("deploy")}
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

function RegistryRows({
    connections,
    open,
}: {
    connections: Lookup<RegistryConnectionChoice[]>;
    open: (connection: RegistryConnectionChoice) => void;
}) {
    const navigate = useNavigate();
    if (connections.loading) return <LoadingRow label="Loading Registry connections" />;
    if (!connections.value?.length)
        return (
            <CommandGroup heading="Private images">
                <Row
                    icon={Connect}
                    label="Connect a registry"
                    hint="GHCR, Docker Hub, GitLab and others"
                    onSelect={() =>
                        CatchUtils.detach(
                            navigate({ href: "/settings/integrations" }),
                            "open the integrations settings",
                        )
                    }
                />
            </CommandGroup>
        );
    return (
        <CommandGroup heading="Browse a registry">
            {connections.value.map((choice) => (
                <Row
                    key={choice.id}
                    value={`registry:${choice.id}`}
                    icon={Connect}
                    label={choice.name}
                    detail={choice.registryHost}
                    next
                    onSelect={() => open(choice)}
                />
            ))}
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
            <Row value="back" icon={Back} label={connection.name} detail="All registries" onSelect={back} />
            <Listing
                lookup={repositories}
                search={search}
                loading="Loading repositories"
                empty={`${connection.name} lists no repositories. Type the image name instead.`}
                render={(repository) => (
                    <Row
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
            <Row value="back" icon={Back} label={browse.repository} mono detail="All repositories" onSelect={back} />
            <Listing
                lookup={tags}
                search={search}
                loading="Loading tags"
                empty={`${browse.repository} has no tags.`}
                render={(tag) => (
                    <Row key={tag} value={`tag:${tag}`} icon={Tag} label={tag} mono onSelect={() => pick(tag)} />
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

function LoadingRow({ label }: { label: string }) {
    return (
        <p className="flex items-center gap-2 px-3 py-4 text-copy-13 text-muted-foreground" role="status">
            <Loader className="size-4 animate-spin" aria-hidden /> {label}…
        </p>
    );
}

function Row({
    icon: Icon,
    label,
    detail,
    hint,
    value,
    next,
    mono,
    busy,
    disabled,
    actions,
    onSelect,
}: {
    icon: ComponentType<{ className?: string }>;
    label: string;
    detail?: string;
    hint?: string;
    value?: string;
    next?: boolean;
    mono?: boolean;
    busy?: boolean;
    disabled?: boolean;
    actions?: ReactNode;
    onSelect: () => void;
}) {
    return (
        <CommandItem
            value={value ?? label}
            disabled={disabled}
            onSelect={onSelect}
            className="group h-11 gap-3 rounded-lg px-3 text-label-14 data-[selected=true]:bg-surface-active"
        >
            <Icon className="text-muted-foreground" />
            <span className={cn("min-w-0 truncate text-foreground", mono && "font-mono text-label-13")}>{label}</span>
            {detail && <span className="min-w-0 truncate text-copy-13 text-muted-foreground">{detail}</span>}
            <span className="ml-auto flex shrink-0 items-center gap-2 text-label-12 text-muted-foreground">
                {busy ? <Loader className="animate-spin" /> : (actions ?? hint)}
                {next && !busy && <ChevronRight />}
            </span>
        </CommandItem>
    );
}
