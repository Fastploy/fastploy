import { IconFileCodeFilled, IconFileUploadFilled } from "@tabler/icons-react";
import { environmentLabel } from "@/shared/format/environment";
import { environmentPath, projectPath, stackPath } from "@/shared/utils/dashboard-paths.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import type { Permissions } from "@/web/lib/permissions/use-permissions";
import { type ListedCommand, type PaletteContext, type PaletteMatches, registerCommands } from "../registry";

type Stack = PaletteMatches["stacks"][number];

/** A fastploy.yaml Stack opens its page; an imported Compose Stack has none, so it opens on its Environment's canvas. */
const stackHref = ({ id, imported, ...environment }: Stack) =>
    imported ? environmentPath(environment) : stackPath({ ...environment, stackId: id });

/** Where a Stack lives and what it follows: its Project, its Environment and its file. */
function placeOf(stack: Stack) {
    const file = stack.imported ? "Compose" : (stack.path ?? "fastploy.yaml");
    return `${stack.projectName} · ${environmentLabel(stack.environmentName)} · ${file}`;
}

/** So "Stack" finds the ways to make one, also before the Organization has any. */
const STACK_KEYWORDS = [
    "Stack",
    "Stacks",
    "Compose",
    "docker compose",
    "fastploy.yaml",
    "infrastructure as code",
    "yaml",
];

/**
 * The Environment whose page is on screen, its Project's ID and its path, read from the address: only a Project the
 * search route listed counts, so `/deployments/<id>` is never taken for one.
 */
function environmentOnScreen({ pathname, matches }: Pick<PaletteContext, "pathname" | "matches">) {
    const [, project, environment] = pathname.split("/");
    const projectId = matches.projects.find(({ id }) => projectPath(id) === `/${project}`)?.id;
    return projectId && environment ? { projectId, path: `/${project}/${environment}` } : undefined;
}

/**
 * Making a Stack: on an Environment's page, its canvas opens the Compose import or New on its fastploy.yaml page;
 * elsewhere, New Project does, as the palette's New Project opens it.
 */
function stackActions(context: PaletteContext): ListedCommand[] {
    const environment = environmentOnScreen(context);
    const allowed = environment
        ? ({ canCreateApp }: Permissions) => canCreateApp(environment.projectId)
        : ({ can }: Permissions) => can.manageOrganization;
    return [
        {
            kind: "action",
            id: "stacks:import-compose",
            label: "Import Compose",
            group: "Actions",
            icon: IconFileUploadFilled,
            detail: "Each service becomes an App",
            keywords: STACK_KEYWORDS,
            href: environment ? `${environment.path}?import=compose` : "/projects?new=compose",
            allowed,
        },
        {
            kind: "action",
            id: "stacks:link-file",
            label: "Link fastploy.yaml",
            group: "Actions",
            icon: IconFileCodeFilled,
            detail: "A Stack of the Apps your repository's file declares",
            keywords: [...STACK_KEYWORDS, "repository", "GitHub"],
            href: `${environment?.path ?? "/projects"}?new=file`,
            allowed,
        },
    ];
}

registerCommands("stacks", {
    listed: (context) => [
        ...context.matches.stacks.map(
            (stack): ListedCommand => ({
                kind: "object",
                id: `stack:${stack.id}`,
                label: stack.name,
                group: "Jump to",
                icon: ProductIcon.stack,
                detail: placeOf(stack),
                keywords: ["Stack", "fastploy.yaml"],
                href: stackHref(stack),
                allowed: ({ canReadProject }) => canReadProject(stack.projectId),
            }),
        ),
        ...stackActions(context),
    ],
});
