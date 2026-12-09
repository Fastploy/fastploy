vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));

import { consoleHtml } from "@/__tests__/operator-console-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import OperatorOverviewPage from "./page";

const counts = {
    organizations: 4,
    suspendedOrganizations: 0,
    users: 9,
    bannedUsers: 0,
    activeSessions: 1,
    computes: 3,
    projects: 1,
    apps: 6,
    activeServers: 2,
};

const overview = (value: object) => ({ counts, computeStatus: [], recentAudit: [], ...value });
const Routing = createTestRouter().wrapper;
const render = (value: object) =>
    consoleHtml(
        <Routing>
            <OperatorOverviewPage />
        </Routing>,
        (api) => api.answer(appContracts.getOperatorOverview, overview(value)),
    );

it("answers that every Compute is connected and counts the platform", async () => {
    const html = await render({ computeStatus: [{ status: "READY", count: 3 }] });
    expect(html).toContain(">All 3 Compute connected</h1>");
    expect(html).toContain("1 active session");
    expect(html).not.toContain("suspended");
    expect(html).toMatch(/Active Servers<\/span><span[^>]*>2</);
    expect(html).toMatch(/Apps<\/span><span[^>]*>6</);
    expect(html).toContain("No activity yet");
    expect(html).toContain(">Connected<");
});

it("leads with Compute that needs attention, in the badge's words, names suspensions and lists activity", async () => {
    const html = await render({
        counts: { ...counts, suspendedOrganizations: 2, bannedUsers: 1, activeSessions: 3, computes: 4 },
        computeStatus: [
            { status: "ready", count: 1 },
            { status: "unreachable", count: 1 },
            { status: "UNREACHABLE", count: 1 },
            { status: "CONNECTING", count: 1 },
        ],
        recentAudit: [
            {
                id: "a-1",
                action: "user.suspend",
                actorEmail: null,
                actorRole: null,
                targetType: "USER",
                targetId: "u-1",
                reason: null,
                ipAddress: null,
                createdAt: new Date("2020-01-01T00:00:00Z"),
                outcome: "SUCCESS",
            },
        ],
    });
    expect(html).toContain(">2 of 4 Compute need attention</h1>");
    expect(html).toContain(">Needs attention<");
    expect(html).toContain("2 Organizations suspended · 1 user suspended · 3 active sessions");
    expect(html).toContain("Suspend account");
    expect(html).toContain("System");
    // A finished action needs no badge; only a failed or denied one does.
    expect(html).not.toContain(">Done<");
    expect(html.match(/Setup pending</g)).toHaveLength(1);
});

it("says when nothing is connected yet, and when only some Compute is ready", async () => {
    expect(await render({})).toContain(">No Compute connected yet</h1>");
    expect(await render({ computeStatus: [{ status: "READY", count: 1 }] })).toContain(">Compute connected</h1>");
    expect(
        await render({
            computeStatus: [
                { status: "READY", count: 1 },
                { status: "CONNECTING", count: 1 },
            ],
        }),
    ).toContain(">1 of 2 Compute connected</h1>");
    expect(
        await render({
            computeStatus: [
                { status: "READY", count: 2 },
                { status: "UNREACHABLE", count: 1 },
            ],
        }),
    ).toContain(">1 of 3 Compute needs attention</h1>");
});
