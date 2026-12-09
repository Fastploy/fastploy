import type { shellContracts } from "@/shared/contracts/app/shell";
import type { Fixture } from "./matrix.utils";

export function shellFixtures() {
    return {
        getUnreadAlertCount: {},
        searchPalette: { query: { q: "web" } },
        saveOrganizationName: { body: { name: "Organization A" } },
    } satisfies Record<keyof typeof shellContracts, Fixture>;
}
