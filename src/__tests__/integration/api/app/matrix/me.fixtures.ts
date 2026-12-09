import type { meContracts } from "@/shared/contracts/app/me";
import type { Fixture } from "./matrix.utils";

export function meFixtures() {
    return { getMe: {} } satisfies Record<keyof typeof meContracts, Fixture>;
}
