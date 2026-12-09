import type { overviewContracts } from "@/shared/contracts/app/overview";
import type { Fixture } from "./matrix.utils";

export function overviewFixtures() {
    return { getOverview: {} } satisfies Record<keyof typeof overviewContracts, Fixture>;
}
