import { IconCirclePlusFilled } from "@tabler/icons-react";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { TemplateOption } from "@/shared/model/app-template.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { Button } from "@/web/components/ui/button";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import CreateProjectActions, { type MenuStart } from "../project/$projectId/create-project-actions";

const NO_TEMPLATES: TemplateOption[] = [];

/**
 * What each `?new=` link opens the menu at. Compose opens on the first page with its row found rather than importing at
 * once, since an import creates the Project.
 */
const LINKS = new Map<string, MenuStart>([
    ["project", {}],
    ["file", { page: "file" }],
    ["compose", { search: "Import Compose" }],
]);

/**
 * New Project: the New menu without a Project, whose first App creates one named after it, on the Organization's only
 * Compute or the one chosen in the menu. For admins, once the Organization has a Compute. One per page, in its header,
 * so it stays put while the first Project appears; empty states open it with `?new=project`, as the ⌘K palette's New
 * Project does, and the palette's Stack actions with `?new=file` and `?new=compose`. What the menu offers beyond the
 * Computes is read once it opens. The plain button where another action on the page is its primary, as on the
 * Overview.
 */
export function NewProjectButton({ variant = "default" }: { variant?: "default" | "secondary" }) {
    const { data } = useApiQuery(appContracts.listProjects, {});
    const searchParams = useSearchParams();
    const navigate = useNavigate();
    const pathname = useLocation({ select: (location) => location.pathname });
    const link = LINKS.get(searchParams.get("new") ?? "");
    const linked = link !== undefined;
    const [asked, setAsked] = useState(false);
    const menu = useApiQuery(appContracts.getNewProjectMenu, {}, { enabled: asked || linked });
    // Held in place, disabled, until the Computes are read, so the header never moves when it appears.
    if (!data)
        return (
            <Button variant={variant} disabled>
                <IconCirclePlusFilled /> New Project
            </Button>
        );
    if (data.computes.length === 0) return null;
    const forgetLink = () => {
        const params = new URLSearchParams(searchParams.toString());
        params.delete("new");
        const query = params.size ? `?${params}` : "";
        CatchUtils.detach(
            navigate({ href: `${pathname}${query}`, replace: true, resetScroll: false }),
            "close the New Project menu",
        );
    };
    return (
        <CreateProjectActions
            target={{ computes: data.computes }}
            githubInstallations={menu.data?.githubInstallations}
            templates={menu.data?.templates ?? NO_TEMPLATES}
            options={{
                loading: menu.isLoading,
                failure: menu.error ? presentFailure(menu.error).summary : undefined,
            }}
            canConnectGitHub
            trigger={{ label: "New Project", variant }}
            opened={linked}
            start={link}
            onOpen={() => setAsked(true)}
            onClose={linked ? forgetLink : undefined}
        />
    );
}

/** Opens the page's New Project menu from an empty state, through the same link the ⌘K palette uses. */
export function NewProjectLink({ variant = "secondary" }: { variant?: "default" | "secondary" }) {
    const router = useRouter();
    const open = () => {
        const { pathname, searchStr } = router.state.location;
        const params = new URLSearchParams(searchStr);
        params.set("new", "project");
        CatchUtils.detach(
            router.navigate({ href: `${pathname}?${params}`, resetScroll: false }),
            "open the New Project menu",
        );
    };
    return (
        <Button variant={variant} onClick={open}>
            <IconCirclePlusFilled /> New Project
        </Button>
    );
}
