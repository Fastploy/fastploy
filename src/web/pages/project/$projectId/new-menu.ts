import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { GitHubRepositoryViewModel } from "@/shared/model/github-app.model";

/** Where the New menu opens: its first page, a source's own page, or straight into a Compose import. */
export type NewMenuPage = "root" | "github" | "database" | "image" | "file" | "compose";

/** A link the canvas was opened with, such as `?new=file`: the menu opens at its page and drops it once dismissed. */
export type NewMenuLink = { page: Exclude<NewMenuPage, "compose">; forget: () => void };

type NewMenu = {
    open: (page: NewMenuPage) => void;
    register: (open: ((page: NewMenuPage) => void) | undefined) => void;
    link?: NewMenuLink;
};

const NewMenuContext = createContext<NewMenu | null>(null);

export const NewMenuProvider = NewMenuContext.Provider;

/**
 * The canvas's way to open its New menu from elsewhere: the dock's shortcuts, the empty canvas's cards and the N key.
 * The menu registers how it opens; until it does, opening does nothing.
 */
export function useNewMenuHost(): NewMenu {
    const opener = useRef<((page: NewMenuPage) => void) | undefined>(undefined);
    return useMemo(
        () => ({
            open: (page) => opener.current?.(page),
            register: (open) => {
                opener.current = open;
            },
        }),
        [],
    );
}

/** Opens the New menu, from a button or card on the canvas. */
export function useOpenNewMenu() {
    return useContext(NewMenuContext)?.open;
}

/** The link the canvas was opened with, which opens the menu as it is drawn, however late its dock loads. */
export function useNewMenuLink() {
    return useContext(NewMenuContext)?.link;
}

/** Lets the canvas open this New menu: on a page, or for a Compose import. */
export function useRegisterNewMenu(open: (page: NewMenuPage) => void) {
    const menu = useContext(NewMenuContext);
    const latest = useRef(open);
    useLayoutEffect(() => {
        latest.current = open;
    });
    useEffect(() => {
        if (!menu) return;
        menu.register((page) => latest.current(page));
        return () => menu.register(undefined);
    }, [menu]);
}

/** What the New menu's `busy` holds while one branch's App is being added. */
export const branchBusyKey = (repository: Pick<GitHubRepositoryViewModel, "id">, branch: string) =>
    `github:${repository.id}:${branch}`;
