import type { deviceContracts } from "@/shared/contracts/app/device";
import type { Fixture } from "./matrix.utils";

export function deviceFixtures() {
    return {
        getDeviceLogin: { query: { code: "BCDF-GHJK" } },
        approveDeviceLogin: { body: { code: "BCDF-GHJK", role: "READ", projectIds: [] } },
        denyDeviceLogin: { body: { code: "BCDF-GHJK" } },
    } satisfies Record<keyof typeof deviceContracts, Fixture>;
}
