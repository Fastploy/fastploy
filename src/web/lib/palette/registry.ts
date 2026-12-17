import type { ComponentType } from "react";
import type { OutputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";
import type { DeployableApp } from "@/web/lib/hooks/use-deploy-app";
import type { Permissions } from "@/web/lib/permissions/use-permissions";
import { commandFilter } from "@/web/lib/utils/command-filter.utils";

/** What the palette's search route found: the Projects, Apps, Stacks, App domains, commits and Domains the person may open. */
export type PaletteMatches = OutputOf<typeof appContracts.searchPalette>;

/** What a command source sees when the palette lists its commands. */
export type PaletteContext = {
    permissions: Permissions;
    /** The page behind the palette, so an area can offer actions about what is on it. */
    pathname: string;
    search: string;
    matches: PaletteMatches;
    isDeploying: (appId: string) => boolean;
};

/** What an action can do besides opening a page. */
type PaletteTools = {
    deployApp: (app: DeployableApp) => Promise<unknown>;
};

type CommandBase = {
    /** Unique among everything the palette lists at once, such as `app:<id>`. */
    id: string;
    label: string;
    /** The heading the command is listed under, such as "Jump to", "Pages" or "Actions". */
    group: string;
    icon: ComponentType<{ className?: string }>;
    /** Where the object lives, shown after the label, such as "Storefront · Production". It is searched too. */
    detail?: string;
    /** More words that find the command, such as a full commit SHA. */
    keywords?: string[];
    /** Whether the person may use the command; without it, everyone in the Organization may. */
    allowed?: (permissions: Permissions) => boolean;
    /** Why the command cannot run now, such as "Deploying now": it is listed, disabled, with this reason. */
    unavailable?: string;
    /** Listed ahead of everything else, as the actions about the App on screen are. */
    pinned?: boolean;
};

/** A destination of the dashboard, the same for everyone allowed to open it, reached with `G` then `shortcut`. */
export type NavigationCommand = CommandBase & { kind: "navigation"; href: string; shortcut?: string };

/** Something the search route found, such as a Project or an App domain; selecting it opens its page. */
type ObjectCommand = CommandBase & { kind: "object"; href: string };

/** Something to do: open a page made for it, or run `run`. */
type ActionCommand = CommandBase &
    (
        | { kind: "action"; href: string; run?: never }
        | { kind: "action"; run: (tools: PaletteTools) => Promise<unknown> }
    );

export type PaletteCommand = NavigationCommand | ObjectCommand | ActionCommand;

export type ListedCommand = ObjectCommand | ActionCommand;

type ListedCommands = (context: PaletteContext) => ListedCommand[];

type PaletteGroup = { heading: string; commands: PaletteCommand[] };

/** How long `G` waits for its letter. */
export const SHORTCUT_WINDOW_MS = 1500;

/** How many objects of one kind the palette lists, such as Apps or Projects; typing narrows them down. */
const OBJECTS_PER_KIND = 10;

/**
 * Every command the palette offers, by area. An area registers its destinations once, with their `G` shortcuts, and a
 * function for what depends on the search or the page, such as its objects and the actions about the one on screen.
 * Each command is gated through the person's permissions from `/me` (`usePermissions`), so nobody is offered what the
 * server would refuse; the server stays the authority.
 */
export function createCommandRegistry() {
    const areas = new Map<string, { destinations: NavigationCommand[]; listed?: ListedCommands }>();

    const destinations = () => [...areas.values()].flatMap((area) => area.destinations);

    return {
        /**
         * Adds or replaces `area`'s commands. Refuses a command ID or a shortcut another area already has, so `G`
         * then a letter always means one destination.
         */
        registerCommands(
            area: string,
            commands: { destinations?: NavigationCommand[]; listed?: ListedCommands },
        ): void {
            const others = [...areas.entries()]
                .filter(([name]) => name !== area)
                .flatMap(([, registered]) => registered.destinations);
            const added = commands.destinations ?? [];
            assertUnique(
                [...others, ...added].map(({ id }) => id),
                (id) => `The palette command ${id} is registered twice.`,
            );
            assertUnique(
                [...others, ...added].flatMap(({ shortcut }) => (shortcut ? [shortcut.toLowerCase()] : [])),
                (key) => `The palette shortcut G then ${key.toUpperCase()} is registered twice.`,
            );
            areas.set(area, { destinations: added, listed: commands.listed });
        },

        /** What the palette lists: the person's commands that match the search, grouped, best matches first. */
        listCommands(context: PaletteContext): PaletteGroup[] {
            const listed = [...areas.values()].flatMap((area) => area.listed?.(context) ?? []);
            const commands = [...listed, ...destinations()].filter(
                (command) => command.allowed?.(context.permissions) ?? true,
            );
            return groupByBestMatch(commands, context.search);
        },

        /** The destination `G` then `key` opens for this person, if they may open one. */
        shortcutHref(key: string, permissions: Permissions): string | undefined {
            const command = destinations().find(({ shortcut }) => shortcut?.toLowerCase() === key.toLowerCase());
            return command && (command.allowed?.(permissions) ?? true) ? command.href : undefined;
        },
    };
}

function assertUnique(values: string[], message: (value: string) => string) {
    const seen = new Set<string>();
    for (const value of values) {
        if (seen.has(value)) throw new Error(message(value));
        seen.add(value);
    }
}

/** Without a search, objects come first, then destinations, then actions, as the design's palette lists them. */
const KIND_ORDER: Record<PaletteCommand["kind"], number> = { object: 0, navigation: 1, action: 2 };

/** What an object is, from the start of its ID, such as `app` for `app:<id>`, so each kind is capped on its own. */
const kindOf = (command: PaletteCommand) => `${command.group}:${command.id.split(":")[0]}`;

/**
 * Groups commands under their headings, best matches first, otherwise pinned ones, objects, destinations, then
 * actions.
 */
function groupByBestMatch(commands: PaletteCommand[], search: string): PaletteGroup[] {
    const scored = commands
        .map((command, order) => ({
            command,
            order,
            score: commandFilter(command.label, search, [command.detail ?? "", ...(command.keywords ?? [])]),
        }))
        .filter(({ score }) => score > 0)
        .sort(
            (a, b) =>
                b.score - a.score ||
                Number(b.command.pinned ?? false) - Number(a.command.pinned ?? false) ||
                KIND_ORDER[a.command.kind] - KIND_ORDER[b.command.kind] ||
                a.order - b.order,
        );
    const groups = new Map<string, PaletteCommand[]>();
    const perKind = new Map<string, number>();
    for (const { command } of scored) {
        const grouped = groups.get(command.group) ?? [];
        const listedOfKind = perKind.get(kindOf(command)) ?? 0;
        if (command.kind !== "object" || listedOfKind < OBJECTS_PER_KIND) {
            grouped.push(command);
            perKind.set(kindOf(command), listedOfKind + 1);
        }
        groups.set(command.group, grouped);
    }
    return [...groups].map(([heading, grouped]) => ({ heading, commands: grouped }));
}

const registry = createCommandRegistry();

export const { registerCommands, listCommands, shortcutHref } = registry;
