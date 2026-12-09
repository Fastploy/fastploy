vi.mock("@/server/adapters/db.client", () => ({ default: { client: {} } }));

import { ParamService } from "./param.service";

describe("ParamService", () => {
    let service: ParamService;

    beforeEach(() => {
        service = new ParamService();
        vi.spyOn(service, "getOrUndefined").mockResolvedValue(null);
        vi.spyOn(service, "save").mockImplementation(async (item) => item as never);
    });

    it("returns false as a boolean default without writing during a read", async () => {
        await expect(service.getBoolean("disabled", false)).resolves.toBe(false);
        expect(service.save).not.toHaveBeenCalled();
    });

    it("returns an empty string as a string default without writing during a read", async () => {
        await expect(service.getString("hostname", "")).resolves.toBe("");
        expect(service.save).not.toHaveBeenCalled();
    });

    it("returns zero as a number default without writing during a read", async () => {
        await expect(service.getNumber("replicas", 0)).resolves.toBe(0);
        expect(service.save).not.toHaveBeenCalled();
    });

    it("returns undefined and does not persist when no default exists", async () => {
        await expect(service.getBoolean("missing")).resolves.toBeUndefined();
        expect(service.save).not.toHaveBeenCalled();
    });
});
