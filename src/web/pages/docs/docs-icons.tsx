import { IconFileCodeFilled } from "@tabler/icons-react";
import { ProductIcon } from "@/web/components/custom/product-icons";

type Icon = typeof IconFileCodeFilled;

/** Each group's icon, as the design draws it on the docs home: Get started a rocket, Guides a book, Reference code. */
const GROUP_ICONS: Record<string, Icon> = {
    "Get started": ProductIcon.deployment,
    Guides: ProductIcon.docs,
    Reference: IconFileCodeFilled,
};

/** A page about one product concept carries that concept's icon above its title; the others carry their group's. */
const PAGE_ICONS: Record<string, Icon> = {
    databases: ProductIcon.database,
    domains: ProductIcon.domain,
    monitoring: ProductIcon.monitoring,
    notifications: ProductIcon.alert,
    secrets: ProductIcon.variables,
    registries: ProductIcon.containerRegistry,
    builds: ProductIcon.build,
    cli: ProductIcon.terminal,
    "cli-reference": ProductIcon.terminal,
    concepts: ProductIcon.projects,
    dashboard: ProductIcon.overview,
};

export function docsGroupIcon(group: string): Icon {
    return GROUP_ICONS[group] ?? ProductIcon.docs;
}

export function docsPageIcon(page: { slug: string; group: string }): Icon {
    return PAGE_ICONS[page.slug] ?? docsGroupIcon(page.group);
}
