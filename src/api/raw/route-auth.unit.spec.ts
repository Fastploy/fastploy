import { withRouteAccessToken } from "@/server/domains/route-access.utils";
import { verifyRouteAccess as GET } from "./route-auth";

const grant = { app: "app-web", host: "staging.shop.test", user: "user-1" };

function verify(uri: string, cookie?: string, app = "app-web") {
    return GET(
        new Request(`https://app.fastploy.test/api/route-auth/verify?app=${app}`, {
            headers: {
                "x-forwarded-host": "staging.shop.test",
                "x-forwarded-uri": uri,
                "x-forwarded-proto": "https",
                ...(cookie ? { cookie } : {}),
            },
        }),
    );
}

beforeEach(() => {
    vi.stubEnv("BETTER_AUTH_SECRET", "route-access-test-secret");
    vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test");
});
afterEach(() => vi.unstubAllEnvs());

it("sends a visitor without a login to team login, uncached", async () => {
    const response = verify("/orders");
    expect(response.status).toBe(302);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("location")).toBe(
        "https://app.fastploy.test/route-auth?app=app-web&return=https%3A%2F%2Fstaging.shop.test%2Forders",
    );
    expect(response.headers.get("set-cookie")).toBeNull();
});

it("swaps the hand-off for a cookie, then lets the visitor through with it", async () => {
    const back = new URL(withRouteAccessToken(new URL("https://staging.shop.test/orders"), grant));
    const swapped = verify(`${back.pathname}${back.search}`);
    expect(swapped.status).toBe(302);
    expect(swapped.headers.get("location")).toBe("https://staging.shop.test/orders");
    const cookie = String(swapped.headers.get("set-cookie")).split(";")[0];
    expect(cookie).toMatch(/^__Host-fastploy-app-web=/);

    const through = verify("/orders", cookie);
    expect(through.status).toBe(200);
    expect(verify("/orders", cookie, "app-api").status).toBe(302);
});

it("answers 400 without the App or the forwarded address", async () => {
    expect(verify("not-a-path").status).toBe(400);
    const response = GET(new Request("https://app.fastploy.test/api/route-auth/verify"));
    expect(response.status).toBe(400);
});
