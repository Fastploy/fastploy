const create = vi.hoisted(() => vi.fn());
vi.mock("@/server/adapters/db.client", () => ({ default: { client: { activityEvent: { create } } } }));

import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import type { Contract } from "@/shared/api/contract";
import { recordActivity } from "./activity";

const contract = {
    activity: {
        action: "restApiKey.delete",
        target: (input: { params?: Record<string, string> }) => ({ type: "restApiKey", id: input.params?.keyId ?? "" }),
        summary: () => "Deleted the REST API key ci",
    },
} as unknown as Contract;
const session = { userId: "user-1", email: "ada@example.com", organizationId: "org-1" };
const person = { type: "session", session } as RequesterIdentity;
const recorded = (identity: RequesterIdentity | null, extra: object = {}) =>
    recordActivity({
        contract,
        identity,
        input: { params: { keyId: "key-1" } },
        output: undefined,
        outcome: "SUCCESS",
        subject: { projectId: "project-1" },
        requestId: "request-1",
        ...extra,
    });

beforeEach(() => create.mockReset().mockResolvedValue({}));

it("writes who did what to which object, where, with the request's ID", async () => {
    await recorded(person);
    expect(create).toHaveBeenCalledExactlyOnceWith({
        data: {
            organizationId: "org-1",
            actorType: "USER",
            actorId: "user-1",
            actorName: "ada@example.com",
            action: "restApiKey.delete",
            targetType: "restApiKey",
            targetId: "key-1",
            projectId: "project-1",
            environmentId: null,
            appId: null,
            outcome: "SUCCESS",
            summary: "Deleted the REST API key ci",
            requestId: "request-1",
        },
    });
});

it("names a REST API key as the actor when one made the change", async () => {
    await recorded({ type: "apiKey", session, keyId: "key-9" } as RequesterIdentity);
    expect(create.mock.calls[0]?.[0].data).toMatchObject({
        actorType: "API_KEY",
        actorId: "key-9",
        actorName: "ada@example.com (REST API key)",
    });
});

it("records nothing without an identity or an activity, and never fails the request it follows", async () => {
    await recorded(null);
    await recordActivity({
        contract: {} as Contract,
        identity: person,
        input: {},
        output: undefined,
        outcome: "SUCCESS",
        subject: {},
        requestId: "request-2",
    });
    expect(create).not.toHaveBeenCalled();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    create.mockRejectedValueOnce(new Error("database restarting"));
    await expect(recorded(person)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(
        "[API] request request-1 could not record restApiKey.delete in Activity:",
        expect.any(Error),
    );
});
