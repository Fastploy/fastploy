import { cleanup, renderHook, screen, waitFor, within } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { securityContracts } from "@/shared/contracts/app/security";

vi.mock("@/web/components/custom/lazy-world-map", async () => import("@/web/components/custom/world-map"));

import { useTerminalServers } from "./security-queries";
import { ComputeSecurityTab } from "./security-tab";
import { computeSecurity, renderWithApi } from "./security-test.utils";

afterEach(cleanup);

const reported = {
    nodeId: "node-1",
    name: "test-bed-1",
    publicIpv4: null,
    status: "REPORTED" as const,
    install: null,
    receivedAt: null,
    scannedAt: null,
    openTcpPorts: null,
    ssh: null,
    checking: false,
    score: 46,
    state: "NEEDS_ATTENTION" as const,
    findings: [
        { id: "f-1", severity: "high" as const, title: "SSH accepts passwords", detail: "Bots guess.", remedy: "Fix" },
    ],
    summary: null,
};

const summary = {
    os: "Ubuntu 24.04",
    kernel: "6.8.0",
    uptimeSeconds: 3_600,
    securityUpdates: 0,
    otherUpdates: 0,
    automaticUpdates: true,
    restartRequired: false,
    sshActive: true,
    sshPasswordLogin: true,
    firewall: true,
    openTcpPorts: [],
    publicListeners: [],
};

const blocking = {
    lockdownOff: true,
    countries: [],
    addresses: [],
    cloudflareOnly: false,
    cloudflareOnlyImpact: { generatedDomains: [], unproxiedHostnames: [], environmentPreviews: 0 },
    countryDataMonth: null,
    outdatedServers: [],
    activity: { days: 30, countries: [], addressPackets: 0 },
    viewer: { address: null, country: null, addressBlocked: false },
};

it("shows every Security section from the Compute's security reads, its activity and its blocking", async () => {
    const { api } = renderWithApi(<ComputeSecurityTab computeId="compute-1" />, (test) => {
        test.answer(
            securityContracts.getComputeSecurity,
            computeSecurity({
                security: {
                    servers: [reported],
                    score: 46,
                    state: "NEEDS_ATTENTION",
                    counts: { critical: 0, high: 1, medium: 0, low: 0 },
                },
                terminal: {
                    enabled: true,
                    servers: [],
                    sessions: [
                        {
                            id: "s-1",
                            serverName: "test-bed-1",
                            userEmail: "owner@example.com",
                            reason: "Check the disk",
                            state: "ENDED",
                            endReason: null,
                            createdAt: "2026-10-01T10:00:00.000Z",
                            startedAt: null,
                            endedAt: null,
                            hasRecording: false,
                            recordingTruncated: false,
                        },
                    ],
                },
            }),
        );
        test.answer(securityContracts.listComputeSecurityActivity, [
            {
                id: "a-1",
                createdAt: new Date("2026-10-01T10:00:00Z"),
                action: "security.lockdown.change",
                summary: "Set the lockdown to Standard",
                serverName: null,
                actor: { type: "USER", name: "owner@example.com" },
            },
        ]);
        test.answer(securityContracts.getTrafficBlocking, blocking);
    });

    expect(await screen.findByRole("heading", { name: "1 high finding on 1 Server" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Score 46" })).toBeTruthy();
    expect(
        within(screen.getByRole("navigation", { name: "Security sections" }))
            .getAllByRole("link")
            .map((link) => link.textContent),
    ).toEqual(["Summary", "Findings1", "Lockdown", "Firewall", "Blocking", "Server access", "Activity"]);
    expect(screen.getByRole("radio", { name: "Standard" })).toBeTruthy();
    expect(screen.getByText("Check the disk")).toBeTruthy();
    expect(screen.getByText("No SSH keys on the Servers")).toBeTruthy();
    expect(await screen.findByText("Set the lockdown to Standard")).toBeTruthy();
    expect((await screen.findAllByText(/Lockdown is off, so the Servers block nothing/)).length).toBeGreaterThan(0);
    expect(new Set(api.calls.map(({ params }) => params.computeId))).toEqual(new Set(["compute-1"]));
});

it("shows why the Security could not load", async () => {
    renderWithApi(<ComputeSecurityTab computeId="compute-1" />, (test) =>
        test.answer(securityContracts.getComputeSecurity, new ApiProblem(400, { detail: "The Compute is gone." })),
    );
    expect(await screen.findByText("The Compute is gone.")).toBeTruthy();
});

it("lists each Server's findings on the Security tab", async () => {
    renderWithApi(<ComputeSecurityTab computeId="compute-1" />, (test) =>
        test.answer(
            securityContracts.getComputeSecurity,
            computeSecurity({ security: { servers: [{ ...reported, summary }] } }),
        ),
    );
    expect(await screen.findByText("SSH accepts passwords")).toBeTruthy();
    expect(screen.getByText("Ubuntu 24.04")).toBeTruthy();
});

it("offers a terminal on the Servers only while the Server terminal is on", async () => {
    const servers = [{ id: "node-1", name: "test-bed-1" }];
    const read = (enabled: boolean) => {
        const api = createTestApi();
        api.answer(securityContracts.getComputeSecurity, computeSecurity({ terminal: { enabled, servers } }));
        return renderHook(() => useTerminalServers("compute-1"), { wrapper: api.wrapper });
    };
    const on = read(true);
    await waitFor(() => expect(on.result.current).toEqual(servers));
    const off = read(false);
    await waitFor(() => expect(off.result.current).toEqual([]));
});
