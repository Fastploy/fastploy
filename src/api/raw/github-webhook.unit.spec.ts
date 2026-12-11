const mocks = vi.hoisted(() => ({ verifySignature: vi.fn(), handle: vi.fn() }));
vi.mock("@/server/connections/github-webhook.service", () => ({ default: mocks }));

import { githubWebhook as POST } from "./github-webhook";

function request(body: string, headers: Record<string, string>) {
    return new Request("https://fastploy.test/api/v1/integrations/github/webhook", { method: "POST", headers, body });
}

const headers = { "x-hub-signature-256": "sha256=abc", "x-github-delivery": "delivery-1", "x-github-event": "push" };

beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifySignature.mockReturnValue(true);
    mocks.handle.mockResolvedValue({ deployments: 1 });
});

it("accepts a signed delivery and hands its parsed payload to the service", async () => {
    const response = await POST(request('{"ref":"refs/heads/main"}', headers));
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "success", data: { deployments: 1 } });
    expect(mocks.verifySignature).toHaveBeenCalledWith(Buffer.from('{"ref":"refs/heads/main"}'), "sha256=abc");
    expect(mocks.handle).toHaveBeenCalledExactlyOnceWith({
        deliveryId: "delivery-1",
        event: "push",
        payload: { ref: "refs/heads/main" },
    });
});

it.each([
    ["delivery id", { ...headers, "x-github-delivery": "" }],
    ["event", { ...headers, "x-github-event": "" }],
])("rejects a delivery without its %s", async (_, missing) => {
    const response = await POST(request("{}", missing));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: "error", message: "Invalid webhook signature." });
    expect(mocks.handle).not.toHaveBeenCalled();
});

it("rejects a delivery whose signature does not match", async () => {
    mocks.verifySignature.mockReturnValue(false);
    expect((await POST(request("{}", headers))).status).toBe(401);
    expect(mocks.handle).not.toHaveBeenCalled();
});

it("reads no body without a signature, and no more than GitHub's largest payload with one", async () => {
    const pulled = vi.fn();
    const endless = (sent: Record<string, string>) =>
        new Request("https://fastploy.test/api/v1/integrations/github/webhook", {
            method: "POST",
            headers: sent,
            body: new ReadableStream(
                {
                    pull(controller) {
                        pulled();
                        controller.enqueue(new Uint8Array(1024 * 1024));
                    },
                },
                { highWaterMark: 0 },
            ),
            duplex: "half",
        } as RequestInit);
    expect((await POST(endless({ ...headers, "x-hub-signature-256": "" }))).status).toBe(401);
    expect(pulled).not.toHaveBeenCalled();
    expect((await POST(endless(headers))).status).toBe(413);
    expect(pulled).toHaveBeenCalledTimes(26);
    expect(mocks.verifySignature).not.toHaveBeenCalled();
});

it("rejects a signed delivery that is not JSON", async () => {
    const response = await POST(request("not json", headers));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: "error", message: "Invalid webhook payload." });
    expect(mocks.handle).not.toHaveBeenCalled();
});
