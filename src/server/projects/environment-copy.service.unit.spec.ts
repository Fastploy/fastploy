import { Prisma } from "@prisma/client";
import { COPIED, NOT_COPIED } from "./environment-copy.service";

describe("EnvironmentCopyService columns", () => {
    it("decides for every App column whether a duplicate copies it", () => {
        const decided = [...COPIED, ...Object.keys(NOT_COPIED)].sort();
        expect(decided).toEqual(Object.values(Prisma.AppScalarFieldEnum).sort());
    });

    it("never copies what must stay unique or what only a run of the App writes", () => {
        for (const column of ["deployHookIdHash", "publicDomain", "liveReplicas", "vaultDigest", "stoppedAt"]) {
            expect(COPIED).not.toContain(column);
        }
    });
});
