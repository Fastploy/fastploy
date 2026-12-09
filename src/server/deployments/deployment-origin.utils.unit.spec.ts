const findUser = vi.hoisted(() => vi.fn());
vi.mock("../adapters/db.client", () => ({ default: { client: { user: { findUnique: findUser } } } }));

import { actorName, originOf, stackOrigin } from "./deployment-origin.utils";

const session = { userId: "user-1", email: "alex@example.com", organizationId: "org-1", organizationRole: "owner" };

describe("Deployment origins", () => {
    it("names a person by their name, else their email", async () => {
        findUser.mockResolvedValueOnce({ name: "Alex" });
        await expect(actorName(session)).resolves.toBe("Alex");
        expect(findUser).toHaveBeenCalledWith({ where: { id: "user-1" }, select: { name: true } });
        findUser.mockResolvedValueOnce({ name: "" });
        await expect(actorName(session)).resolves.toBe("alex@example.com");
        findUser.mockResolvedValueOnce(null);
        await expect(actorName(session)).resolves.toBe("alex@example.com");
    });

    it("records a deploy through the REST API as from the CLI or the API, and keeps other triggers", async () => {
        findUser.mockResolvedValue({ name: "Alex" });
        await expect(originOf({ type: "session", session }, "redeploy")).resolves.toEqual({
            trigger: "redeploy",
            triggeredBy: "Alex",
        });
        await expect(originOf({ type: "apiKey", session }, "deploy")).resolves.toMatchObject({ trigger: "api" });
        await expect(originOf({ type: "apiKey", session, cli: true }, "deploy")).resolves.toMatchObject({
            trigger: "cli",
        });
        await expect(originOf({ type: "apiKey", session, cli: true }, "rollback")).resolves.toMatchObject({
            trigger: "rollback",
        });
    });

    it("maps how a Stack deployment started to what each App deployment says", () => {
        expect(
            ["GITHUB", "CLI", "ROLLBACK", "RETRY", "MANUAL", "PROMOTE"].map((trigger) => stackOrigin(trigger)),
        ).toEqual([
            { trigger: "push", triggeredBy: null },
            { trigger: "cli", triggeredBy: null },
            { trigger: "rollback", triggeredBy: null },
            { trigger: "redeploy", triggeredBy: null },
            { trigger: "file", triggeredBy: null },
            { trigger: "file", triggeredBy: null },
        ]);
    });
});
