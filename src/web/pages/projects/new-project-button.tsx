import { IconCirclePlusFilled } from "@tabler/icons-react";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { environmentPath } from "@/shared/utils/dashboard-paths.utils";
import { Button } from "@/web/components/ui/button";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { Actions } from "@/web/lib/utils/actions.utils";
import { type CreatedProject, NewProjectDialog } from "./new-project-dialog";

/**
 * What each `?new=` link opens on the new Project's canvas once it is named: the canvas alone, New on its
 * fastploy.yaml page, or the Compose import.
 */
const LINKS = new Map<string, string>([
    ["project", ""],
    ["file", "?new=file"],
    ["compose", "?import=compose"],
]);

/**
 * New Project: asks the Project's name, and its Compute while the Organization has several, creates it empty and
 * opens its canvas, where its Apps and databases are added. For admins, once the Organization has a Compute. One per
 * page, in its header, so it stays put while the first Project appears; empty states open it with `?new=project`, as
 * the ⌘K palette's New Project does, and the palette's Stack actions with `?new=file` and `?new=compose`, which go on
 * to that step on the new canvas. The plain button where another action on the page is its primary, as on the
 * Overview.
 */
export function NewProjectButton({ variant = "default" }: { variant?: "default" | "secondary" }) {
    const { data, error, refetch } = useApiQuery(appContracts.listProjectNames, {});
    const searchParams = useSearchParams();
    const navigate = useNavigate();
    const pathname = useLocation({ select: (location) => location.pathname });
    const then = LINKS.get(searchParams.get("new") ?? "");
    const linked = then !== undefined;
    const [asked, setAsked] = useState(false);
    // Held in place until the Computes are read, so the header never moves when it appears; after a failed read a
    // press reads them again.
    const readAgain = Actions.handler(async () => {
        await Actions.reported(refetch({ throwOnError: true }));
        setAsked(true);
    });
    if (!data)
        return (
            <Button variant={variant} disabled={!error} onClick={readAgain}>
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
            "close the New Project dialog",
        );
    };
    const opened = (project: CreatedProject) =>
        CatchUtils.detach(
            navigate({
                href: `${environmentPath({ projectId: project.id, environmentId: project.environmentId })}${then ?? ""}`,
            }),
            "open the new Project",
        );
    return (
        <>
            <Button variant={variant} onClick={() => setAsked(true)}>
                <IconCirclePlusFilled /> New Project
            </Button>
            <NewProjectDialog
                open={asked || linked}
                computes={data.computes}
                onOpenChange={(open) => {
                    if (open) return;
                    setAsked(false);
                    if (linked) forgetLink();
                }}
                onCreated={opened}
            />
        </>
    );
}

/** Opens the page's New Project dialog from an empty state, through the same link the ⌘K palette uses. */
export function NewProjectLink({ variant = "secondary" }: { variant?: "default" | "secondary" }) {
    const router = useRouter();
    const open = () => {
        const { pathname, searchStr } = router.state.location;
        const params = new URLSearchParams(searchStr);
        params.set("new", "project");
        CatchUtils.detach(
            router.navigate({ href: `${pathname}?${params}`, resetScroll: false }),
            "open the New Project dialog",
        );
    };
    return (
        <Button variant={variant} onClick={open}>
            <IconCirclePlusFilled /> New Project
        </Button>
    );
}
