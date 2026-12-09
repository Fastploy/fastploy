import { ProductIcon } from "@/web/components/custom/product-icons";
import { registerCommands } from "../registry";

registerCommands("domains", {
    listed: ({ matches }) =>
        matches.domains.map(({ id, name }) => ({
            kind: "object",
            id: `domain:${id}`,
            label: name,
            group: "Domains",
            icon: ProductIcon.domain,
            href: `/domains?${new URLSearchParams({ domain: id })}`,
            allowed: ({ can }) => can.manageDomains,
        })),
});
