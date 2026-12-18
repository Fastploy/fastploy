import { keepPreviousData } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { FastployGlyph } from "@/web/components/custom/product-icons";
import {
    CommandDialog,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@/web/components/ui/command";
import { Kbd } from "@/web/components/ui/kbd";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useDeployApp } from "@/web/lib/hooks/use-deploy-app";
import { useLetterShortcuts } from "@/web/lib/palette/letter-shortcuts";
import { listCommands, type PaletteCommand } from "@/web/lib/palette/registry";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { isDeploymentActive, useAppStatus, useCommandPalette } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";

/** How long typing pauses before the palette searches App domains, commits and Domains. */
const SEARCH_DELAY_MS = 250;

function useSettled(value: string, delayMs: number) {
    const [settled, setSettled] = useState(value);
    useEffect(() => {
        const timer = setTimeout(() => setSettled(value), delayMs);
        return () => clearTimeout(timer);
    }, [value, delayMs]);
    return settled;
}

/**
 * What the search route offers: the Projects, Apps and Stacks once per opening, and the App domains, commits and
 * Domains for the search once typing pauses, so a keystroke never sends every Project and App again. `searching` is
 * true until the search's own answer is in.
 */
function usePaletteMatches(isOpen: boolean, search: string) {
    const query = useSettled(search.trim(), SEARCH_DELAY_MS);
    const resting = useApiQuery(appContracts.searchPalette, {}, { enabled: isOpen });
    const found = useApiQuery(
        appContracts.searchPalette,
        { query: { q: query } },
        { enabled: isOpen && query !== "", placeholderData: keepPreviousData },
    );
    const searched = query !== "" ? found.data : undefined;
    return {
        matches: {
            projects: resting.data?.projects ?? [],
            apps: resting.data?.apps ?? [],
            stacks: resting.data?.stacks ?? [],
            appDomains: searched?.appDomains ?? [],
            commits: searched?.commits ?? [],
            domains: searched?.domains ?? [],
        },
        searching: resting.isPending || search.trim() !== query || (query !== "" && found.isFetching),
    };
}

/**
 * Goes anywhere and does the common things: every command the areas register (src/web/lib/palette), for what the
 * person may do. Actions about the App on screen come first.
 */
export default function CommandPaletteDialog() {
    const navigate = useNavigate();
    const pathname = useLocation({ select: (location) => location.pathname });
    const { isOpen, setOpen } = useCommandPalette();
    const [search, setSearch] = useState("");
    const { matches, searching } = usePaletteMatches(isOpen, search);
    const appStatus = useAppStatus((state) => state.appStatus);
    const { permissions } = usePermissions();
    const [letterShortcuts] = useLetterShortcuts();
    const deployApp = useDeployApp();
    const isDeploying = (appId: string) => isDeploymentActive(appStatus.get(appId)?.deploymentStatus);
    const groups = permissions ? listCommands({ permissions, pathname, search, matches, isDeploying }) : [];
    // The keyboard starts on the first command that can run, also once the Apps and Projects arrive above the pages,
    // and stays where the person moved it until that command changes: cmdk does not skip a disabled value it is given.
    const first =
        groups.flatMap((group) => group.commands).find((command) => command.unavailable === undefined)?.id ?? "";
    const [moved, setMoved] = useState({ first, value: first });
    const active = moved.first === first ? moved.value : first;

    const openChange = (open: boolean) => {
        setOpen(open);
        if (!open) setSearch("");
    };

    const select = (command: PaletteCommand) => {
        openChange(false);
        if (command.kind === "action" && command.run) {
            const { run } = command;
            Actions.handler(() => run({ deployApp }))();
            return;
        }
        CatchUtils.detach(navigate({ href: command.href }), "Opening a palette destination");
    };

    return (
        <CommandDialog
            open={isOpen}
            onOpenChange={openChange}
            title="Search or jump"
            shouldFilter={false}
            footer={<PaletteFoot />}
            value={active}
            onValueChange={(value) => setMoved({ first, value })}
        >
            <CommandInput
                placeholder="Search Apps, Projects, pages and actions"
                value={search}
                onValueChange={setSearch}
                trailing={<Kbd>esc</Kbd>}
            />
            <CommandList className="palette-list max-h-[380px]">
                <CommandEmpty>{searching ? "Searching…" : "No results found."}</CommandEmpty>
                {/* Headings, not separators, divide the groups: a listbox holds only groups and options. */}
                {groups.map((group) => (
                    <CommandGroup key={group.heading} heading={group.heading}>
                        {group.commands.map((command) => (
                            <PaletteItem
                                key={command.id}
                                command={command}
                                shortcut={
                                    letterShortcuts && command.kind === "navigation" ? command.shortcut : undefined
                                }
                                onSelect={() => select(command)}
                            />
                        ))}
                    </CommandGroup>
                ))}
            </CommandList>
        </CommandDialog>
    );
}

/** The keys that move and open, and whose palette this is. */
function PaletteFoot() {
    return (
        <div className="palette-foot" aria-hidden>
            <span>
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> move
            </span>
            <span>
                <Kbd>↵</Kbd> open
            </span>
            <span className="ml-auto">
                <FastployGlyph /> Fastploy
            </span>
        </div>
    );
}

function PaletteItem({
    command,
    shortcut,
    onSelect,
}: {
    command: PaletteCommand;
    shortcut: string | undefined;
    onSelect: () => void;
}) {
    const shortcutId = `palette-shortcut-${command.id}`;
    const detail = command.unavailable ?? command.detail;
    return (
        <CommandItem
            value={command.id}
            onSelect={onSelect}
            disabled={command.unavailable !== undefined}
            aria-describedby={shortcut ? shortcutId : undefined}
        >
            <span className="mark sm">
                <command.icon />
            </span>
            {/* The name is what the row shows, its label then its detail: "api Storefront · Production". */}
            <span className="truncate">{command.label}</span>{" "}
            {detail && <span className="truncate text-copy-12 text-ink-3">{detail}</span>}
            {shortcut && (
                <>
                    {/* Read as the item's description rather than its name, so the name stays the destination. */}
                    <span id={shortcutId} hidden>
                        Shortcut: G then {shortcut.toUpperCase()}
                    </span>
                    <span aria-hidden="true" className="ml-auto hidden items-center gap-1 md:flex">
                        <Kbd>G</Kbd>
                        <Kbd>{shortcut.toUpperCase()}</Kbd>
                    </span>
                </>
            )}
        </CommandItem>
    );
}
