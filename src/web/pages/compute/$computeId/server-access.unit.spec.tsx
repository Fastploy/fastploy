import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { spokenText } from "@/__tests__/spoken-text.utils";
import { ApiProblem } from "@/shared/api/problem";
import { securityContracts } from "@/shared/contracts/app/security";
import type { ServerAccessServer, ServerAccessView } from "@/shared/model/server-access.model";

const mocks = vi.hoisted(() => ({ remove: vi.fn(), success: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.success } }));

import { callsTo, renderWithApi } from "./security-test.utils";
import { ServerSignIns, SshKeys } from "./server-access";

const KEY = `SHA256:${"a".repeat(43)}`;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

function server(overrides: Partial<ServerAccessServer> = {}): ServerAccessServer {
    return {
        nodeId: "node-1",
        name: "test-bed-1",
        status: "REPORTED",
        signIns: [],
        signInGap: null,
        malformedKeyLines: 0,
        keysTruncated: false,
        ...overrides,
    };
}

function view(overrides: Partial<ServerAccessView> = {}): ServerAccessView {
    return { servers: [server()], keys: [], removals: [], ...overrides };
}

const signIn = (hours: number, overrides = {}) => ({
    at: hoursAgo(hours),
    account: "root",
    source: "203.0.113.4",
    method: "SSH_KEY" as const,
    keyFingerprint: KEY,
    identity: "",
    line: "pts/0",
    ...overrides,
});

afterEach(cleanup);
beforeEach(() => vi.resetAllMocks());

describe("ServerSignIns", () => {
    it("lists every Server's sign-ins newest first: who, how, from where, on which Server and when", () => {
        const { container } = renderWithApi(
            <ServerSignIns
                view={view({
                    servers: [
                        server({
                            signIns: [
                                signIn(72, { method: "CONSOLE", source: "" }),
                                signIn(48, { identity: "maya@laptop" }),
                            ],
                            signInGap: "This Server keeps its journal only until it restarts.",
                        }),
                        server({
                            nodeId: "n-2",
                            name: "test-bed-2",
                            signIns: [signIn(1, { method: "SSH_PASSWORD", keyFingerprint: "" })],
                        }),
                    ],
                })}
            />,
        );
        expect(screen.getByText("3 in the last 30 days")).toBeTruthy();
        expect([...container.querySelectorAll(".cp-signin")].map(spokenText)).toEqual([
            "rootPassword203.0.113.4test-bed-21 hour ago",
            "rootSSH key as maya@laptopSHA256:aaaaaaaa…aaaaa203.0.113.4test-bed-12 days ago",
            "rootThe consoleSHA256:aaaaaaaa…aaaaa—test-bed-13 days ago",
        ]);
        expect(
            screen.getByText("This Server keeps its journal only until it restarts.", { exact: false }),
        ).toBeTruthy();
    });

    it("says when there were none, when the first report is pending, and when the Agent is too old", () => {
        renderWithApi(
            <ServerSignIns
                view={view({
                    servers: [
                        server(),
                        server({ nodeId: "n-2", name: "b", status: "WAITING" }),
                        server({ nodeId: "n-3", name: "c", status: "UPDATE_AGENT" }),
                    ],
                })}
            />,
        );
        // Only the Server that reported can be said to have had none.
        expect(screen.getByText("No sign-ins in the last 30 days on the Servers that reported")).toBeTruthy();
        expect(screen.getByText("Waiting for the first report")).toBeTruthy();
        expect(screen.getByText(/^Update the Server Agent\./)).toBeTruthy();
    });

    it("folds sign-ins past the first five", () => {
        renderWithApi(
            <ServerSignIns
                view={view({
                    servers: [server({ signIns: Array.from({ length: 7 }, (_, hour) => signIn(hour + 1)) })],
                })}
            />,
        );
        expect(screen.getAllByText("203.0.113.4")).toHaveLength(5);
        fireEvent.click(screen.getByRole("button", { name: "Show all 7 sign-ins" }));
        expect(screen.getAllByText("203.0.113.4")).toHaveLength(7);
    });
});

describe("SshKeys", () => {
    const sharedKey = {
        fingerprint: KEY,
        type: "ssh-ed25519",
        comments: ["alice@laptop"],
        uses: [
            {
                nodeId: "node-1",
                serverName: "test-bed-1",
                account: "root",
                file: "/root/.ssh/authorized_keys",
                from: "10.0.0.0/8",
                command: "/usr/bin/backup",
            },
            {
                nodeId: "node-2",
                serverName: "test-bed-2",
                account: "deploy",
                file: "/home/deploy/.ssh/authorized_keys",
                from: "",
                command: "",
            },
        ],
    };

    it("lists a key once with every Server and account that accepts it, and what limits it", () => {
        renderWithApi(
            <SshKeys
                computeId="compute-1"
                view={view({
                    servers: [
                        server({ malformedKeyLines: 2, keysTruncated: true }),
                        server({ nodeId: "n-3", name: "old-server", status: "UPDATE_AGENT" }),
                    ],
                    keys: [sharedKey],
                    removals: [
                        {
                            id: "r-1",
                            serverName: "test-bed-1",
                            account: "root",
                            fingerprint: KEY,
                            state: "EXPIRED",
                            error: "Nothing was removed.",
                            requestedByEmail: "owner@example.com",
                            createdAt: hoursAgo(1).toISOString(),
                        },
                    ],
                })}
            />,
        );
        // Once in the key list, once in the recent removals.
        expect(screen.getAllByText(/SHA256:aaaaaaaa…aaaaa/)).toHaveLength(2);
        expect(screen.getByText("alice@laptop")).toBeTruthy();
        expect(screen.getAllByText("root@test-bed-1")).toHaveLength(2);
        expect(screen.getByText("deploy@test-bed-2")).toBeTruthy();
        expect(screen.getByText("only from 10.0.0.0/8")).toBeTruthy();
        expect(screen.getByText("runs /usr/bin/backup")).toBeTruthy();
        expect(screen.getByText(/test-bed-1 has 2 lines in its authorized_keys files/)).toBeTruthy();
        expect(screen.getByText(/the first 500 show/)).toBeTruthy();
        expect(screen.getByText(/old-server: Sign-ins and SSH keys arrive/)).toBeTruthy();
        expect(screen.getByText("Not picked up")).toBeTruthy();
        expect(screen.getByText(/Nothing was removed\./)).toBeTruthy();
    });

    it("says when the Servers have no keys", () => {
        renderWithApi(<SshKeys computeId="compute-1" view={view()} />);
        expect(screen.getByText("No SSH keys on the Servers")).toBeTruthy();
    });

    it("removes a key after the account is typed and a code entered, and shows a refusal", async () => {
        const { api } = renderWithApi(<SshKeys computeId="compute-1" view={view({ keys: [sharedKey] })} />, (test) =>
            test.answer(securityContracts.removeSshKey, () => mocks.remove()),
        );
        fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]);
        expect(screen.getByText(/cloud-init, can add a key back/)).toBeTruthy();
        fireEvent.change(screen.getByLabelText("Type root to confirm"), { target: { value: "root" } });
        fireEvent.change(screen.getByLabelText("Authenticator code"), { target: { value: "123456" } });
        mocks.remove.mockReturnValueOnce(new ApiProblem(400, { detail: "This is root's last SSH key" }));
        fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
        expect(await screen.findByText("This is root's last SSH key")).toBeTruthy();
        const [sent] = callsTo(api, securityContracts.removeSshKey);
        expect(sent?.params).toEqual({ computeId: "compute-1" });
        expect(sent?.body).toEqual({
            confirmation: "root",
            code: "123456",
            nodeId: "node-1",
            account: "root",
            fingerprint: KEY,
        });

        mocks.remove.mockReturnValueOnce(undefined);
        fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
        await waitFor(() => expect(mocks.success).toHaveBeenCalledWith("The Server removes the key within seconds"));
        expect(screen.queryByRole("button", { name: "Remove key" })).toBeNull();
    });
});
