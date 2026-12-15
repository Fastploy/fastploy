import { useLocation, useNavigate } from "@tanstack/react-router";
import { appContracts } from "@/shared/contracts/app";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import CreateProjectActions from "../project/$projectId/create-project-actions";

/**
 * New Project: the New menu without a Project, whose first App creates one named after it, on the Organization's only
 * Compute or the one chosen in the menu. For admins, once the Organization has a Compute. `followsLink` opens it for
 * `?new=project`, the ⌘K palette's New Project.
 */
export function NewProjectButton({
    variant,
    followsLink = false,
}: {
    variant?: "default" | "secondary";
    followsLink?: boolean;
}) {
    const { data } = useApiQuery(appContracts.listProjects, {});
    const { data: menu } = useApiQuery(appContracts.getNewProjectMenu, {});
    const searchParams = useSearchParams();
    const navigate = useNavigate();
    const pathname = useLocation({ select: (location) => location.pathname });
    if (!data || !menu || data.computes.length === 0) return null;
    const linked = followsLink && searchParams.get("new") === "project";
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
            githubInstallations={menu.githubInstallations}
            templates={menu.templates}
            canConnectGitHub
            trigger={{ label: "New Project", variant }}
            opened={linked}
            onClose={linked ? forgetLink : undefined}
        />
    );
}
