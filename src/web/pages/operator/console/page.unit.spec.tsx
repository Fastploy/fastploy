vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));

import { waitFor } from "@testing-library/react";
import { consoleHtml, renderConsole } from "@/__tests__/operator-console-test.utils";
import { ApiProblem } from "@/shared/api/problem";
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
const render = (value: object, computes: unknown[] = []) =>
    consoleHtml(<OperatorOverviewPage />, (api) => {
        api.answer(appContracts.getOperatorOverview, overview(value));
        api.answer(appContracts.listOperatorComputes, computes);
    });
/** The page's answer: its heading's words. */
const heading = (html: string) => new DOMParser().parseFromString(html, "text/html").querySelector("h1")?.textContent;

it("answers that every Compute is connected and counts the platform", async () => {
    const html = await render({ computeStatus: [{ status: "READY", count: 3 }] });
    expect(heading(html)).toBe("All 3 Compute connected");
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
    expect(heading(html)).toBe("2 of 4 Compute need attention");
    expect(html).toContain(">Needs attention<");
    expect(html).toContain(
        "<span>2 Organizations suspended</span><span>1 user suspended</span><span>3 active sessions</span>",
    );
    expect(html).toContain("Suspend account");
    expect(html).toContain("System");
    // A finished action needs no badge; only a failed or denied one does.
    expect(html).not.toContain(">Done<");
    expect(html.match(/Setup pending</g)).toHaveLength(1);
});

it("names each Compute that is not connected, what is wrong and how many Servers it has", async () => {
    const compute = (id: string, name: string, status: string, nodes: number) => ({
        id,
        name,
        status,
        nodes,
        organizationName: "Acme",
        environments: 1,
        agentLastSeenAt: new Date("2020-01-01T00:00:00Z"),
        createdAt: new Date("2020-01-01T00:00:00Z"),
    });
    const html = await render({ computeStatus: [{ status: "UNREACHABLE", count: 1 }] }, [
        compute("c-1", "Falkenstein", "CONNECTING", 0),
        compute("c-2", "Ashburn", "UNREACHABLE", 2),
        compute("c-3", "Helsinki", "READY", 1),
    ]);
    expect(html).toContain("Not connected");
    expect(html.indexOf("Ashburn")).toBeLessThan(html.indexOf("Falkenstein"));
    expect(html).toContain("Fastploy can't reach its cluster");
    expect(html).toContain("2 Servers");
    expect(html).not.toContain("Helsinki");
});

it("says when nothing is connected yet, and when only some Compute is ready", async () => {
    expect(heading(await render({}))).toBe("No Compute connected yet");
    expect(heading(await render({ computeStatus: [{ status: "READY", count: 1 }] }))).toBe("Compute connected");
    expect(
        heading(
            await render({
                computeStatus: [
                    { status: "READY", count: 1 },
                    { status: "CONNECTING", count: 1 },
                ],
            }),
        ),
    ).toBe("1 of 2 Compute connected");
    expect(
        heading(
            await render({
                computeStatus: [
                    { status: "READY", count: 2 },
                    { status: "UNREACHABLE", count: 1 },
                ],
            }),
        ),
    ).toBe("1 of 3 Compute needs attention");
});

it("shows a refused 2FA confirmation in Recent activity", async () => {
    const html = await render({
        recentAudit: [
            {
                id: "a-2",
                action: "operator.step_up",
                actorEmail: null,
                actorRole: null,
                targetType: "USER",
                targetId: "u-1",
                reason: null,
                ipAddress: null,
                createdAt: new Date("2020-01-01T00:00:00Z"),
                outcome: "DENIED",
            },
        ],
    });
    expect(html).toContain("Confirm identity with 2FA");
    expect(html).not.toContain("No activity yet");
});

it("says a failed read on its own, with no head still loading above it", async () => {
    const { view } = renderConsole(<OperatorOverviewPage />, {
        answer: (api) => {
            api.answer(
                appContracts.getOperatorOverview,
                new ApiProblem(500, { title: "Internal Server Error", detail: "The overview failed." }),
            );
            api.answer(appContracts.listOperatorComputes, []);
        },
    });
    await waitFor(() => expect(view.container.textContent).toContain("Something failed on our side."));
    expect(view.container.querySelector('[aria-label="Loading"]')).toBeNull();
});
