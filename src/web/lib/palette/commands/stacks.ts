import { environmentLabel } from "@/shared/format/environment";
import { environmentPath, stackPath } from "@/shared/utils/dashboard-paths.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { type ListedCommand, type PaletteMatches, registerCommands } from "../registry";

type Stack = PaletteMatches["stacks"][number];

/** A fastploy.yaml Stack opens its page; an imported Compose Stack has none, so it opens on its Environment's canvas. */
const stackHref = ({ id, imported, ...environment }: Stack) =>
    imported ? environmentPath(environment) : stackPath({ ...environment, stackId: id });

/** Where a Stack lives and what it follows: its Project, its Environment and its file. */
function placeOf(stack: Stack) {
    const file = stack.imported ? "Compose" : (stack.path ?? "fastploy.yaml");
    return `${stack.projectName} · ${environmentLabel(stack.environmentName)} · ${file}`;
}

registerCommands("stacks", {
    listed: ({ matches }) =>
        matches.stacks.map(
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
});
