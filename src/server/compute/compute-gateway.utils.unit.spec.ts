import { fetch } from "undici";

vi.mock("undici", () => ({ fetch: vi.fn() }));
const fetched = vi.mocked(fetch);

const failure = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });

/** A fresh copy of the module: what it knows of the gateway is the process's. */
const load = () => import("./compute-gateway.utils");

describe("the worker's probe of the Agent gateway", () => {
    beforeEach(() => {
        vi.resetModules();
        vi.useFakeTimers({ toFake: ["Date"] });
        fetched.mockReset();
        vi.spyOn(console, "info").mockImplementation(() => undefined);
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
    });

    it("asks the gateway itself for the worker's heartbeat, and nothing where the process runs it", async () => {
        vi.stubEnv("FP_ROLE", "worker");
        vi.stubEnv("FP_AGENT_GATEWAY_INTERNAL_URL", "http://fastploy-agent-gateway:3901/");
        const { probeGateway } = await load();
        fetched.mockRejectedValueOnce(failure("ENOTFOUND"));
        const since = await probeGateway();
        expect(since).toBeInstanceOf(Date);
        expect(fetched).toHaveBeenCalledWith("http://fastploy-agent-gateway:3901/", expect.any(Object));

        fetched.mockResolvedValueOnce(new Response("Unauthorized.", { status: 401 }) as never);
        expect(await probeGateway()).toBeUndefined();
        expect(console.info).toHaveBeenCalledWith(expect.stringContaining("The Agent gateway answers again"));

        vi.stubEnv("FP_ROLE", "all");
        expect(await probeGateway()).toBeUndefined();
        expect(fetched).toHaveBeenCalledTimes(2);
    });

    it("keeps the time of the first failed probe while the gateway stays away", async () => {
        vi.stubEnv("FP_ROLE", "worker");
        const { probeGateway } = await load();
        fetched.mockRejectedValue(failure("ECONNREFUSED"));
        const first = await probeGateway();
        vi.setSystemTime(Date.now() + 60_000);
        expect(await probeGateway()).toBe(first);
    });
});
