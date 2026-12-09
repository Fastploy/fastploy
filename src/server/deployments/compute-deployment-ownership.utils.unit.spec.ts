const lookup = vi.hoisted(() => vi.fn());
vi.mock("../adapters/db.client", () => ({ default: { client: { appDeployment: { findFirst: lookup } } } }));

import { PathUtils } from "../utils/path.utils";
import { ownsComputeDeployment } from "./compute-deployment-ownership.utils";

it.each(["../victim", "../../secret", "a/b", "a\\b", "", "%2e%2e%2fsecret"])(
    "rejects unsafe deployment IDs %s",
    async (id) => {
        lookup.mockClear();
        expect(await ownsComputeDeployment("compute", id)).toBe(false);
        expect(lookup).not.toHaveBeenCalled();
        expect(() => PathUtils.appDeploymentLogFile(id)).toThrow();
        expect(() => PathUtils.appDeploymentLogOwnerFile(id)).toThrow();
    },
);
it("binds valid IDs to the source Compute and App", async () => {
    lookup.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "deployment-1" });
    expect(await ownsComputeDeployment("compute", "deployment-1", "app")).toBe(false);
    expect(await ownsComputeDeployment("compute", "deployment-1", "app")).toBe(true);
    expect(lookup).toHaveBeenLastCalledWith({
        where: { id: "deployment-1", appId: "app", app: { environment: { computeId: "compute" } } },
        select: { id: true },
    });
});
