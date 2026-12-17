import { IconCirclePlusFilled } from "@tabler/icons-react";
import { projectPath } from "@/shared/utils/dashboard-paths.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { type ListedCommand, registerCommands } from "../registry";

registerCommands("projects", {
    listed: ({ matches }) => [
        {
            kind: "action",
            id: "projects:new",
            label: "New Project",
            group: "Actions",
            icon: IconCirclePlusFilled,
            keywords: ["create"],
            href: "/projects?new=project",
            allowed: ({ can }) => can.manageOrganization,
        },
        ...matches.projects.map(
            ({ id, name }): ListedCommand => ({
                kind: "object",
                id: `project:${id}`,
                label: name,
                group: "Jump to",
                icon: ProductIcon.projects,
                detail: "Project",
                href: projectPath(id),
                allowed: ({ canReadProject }) => canReadProject(id),
            }),
        ),
    ],
});
