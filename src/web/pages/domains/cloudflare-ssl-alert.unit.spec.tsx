import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
    confirm: vi.fn(),
    fromMutation: vi.fn(),
    setStrict: vi.fn(),
    connect: vi.fn(),
    assign: vi.fn(),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromMutation } }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: { getState: () => ({ openConfirmDialog: mocks.confirm }) },
}));

import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import type { DomainRow } from "@/shared/contracts/app/domains";
import { CloudflareSslAlert } from "./cloudflare-ssl-alert";

let api = createTestApi();

function show(row: DomainRow, mode: "off" | "flexible") {
    const routing = createTestRouter("/domains");
    render(
        <routing.wrapper>
            <api.wrapper>
                <CloudflareSslAlert domain={row} mode={mode} />
            </api.wrapper>
        </routing.wrapper>,
    );
}

const domain = (sslWritable: boolean): DomainRow => ({
    id: "d-1",
    name: "example.com",
    status: "VERIFIED",
    statusMessage: null,
    computeId: "compute-1",
    records: [],
    dnsError: null,
    cloudflare: { proxied: true, sslMode: "flexible", retrying: false, refused: false, sslWritable },
    appDomains: [],
});

describe("CloudflareSslAlert", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.getMe, testMe());
        api.answer(appContracts.setDomainStrictSsl, ({ params }) => mocks.setStrict(params.domainId));
        api.answer(appContracts.startCloudflareConnect, () => ({ url: mocks.connect() }));
        vi.stubGlobal("location", Object.assign(new URL("http://localhost/"), { assign: mocks.assign }));
        mocks.fromMutation.mockImplementation((run: () => unknown) => Promise.resolve(run()));
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("sets Full (strict) only after the person confirms a change to the whole zone", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        show(domain(true), "flexible");
        expect(screen.getByText(/Cloudflare SSL is set to Flexible/)).toBeTruthy();
        const fix = screen.getByRole("button", { name: "Fix it for me" });
        fireEvent.click(fix);
        await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
        expect(mocks.confirm.mock.calls[0][0]).toMatchObject({
            title: "Set SSL/TLS to Full (strict)?",
            description: expect.stringContaining("every hostname in the Cloudflare zone of example.com"),
            okButton: "Set Full (strict)",
        });
        expect(mocks.setStrict).not.toHaveBeenCalled();
        fireEvent.click(fix);
        await waitFor(() => expect(mocks.setStrict).toHaveBeenCalledWith("d-1"));
        expect(mocks.fromMutation).toHaveBeenCalledWith(
            expect.any(Function),
            "Cloudflare SSL/TLS set to Full (strict)",
            "Setting SSL/TLS in Cloudflare…",
        );
    });

    it("asks to reconnect Cloudflare when the grant cannot change zone settings", async () => {
        mocks.connect.mockReturnValue("https://dash.cloudflare.test/consent");
        show(domain(false), "off");
        expect(screen.queryByRole("button", { name: "Fix it for me" })).toBeNull();
        expect(screen.getByText("Reconnect Cloudflare to allow setting SSL/TLS to Full (strict).")).toBeTruthy();
        fireEvent.click(await screen.findByRole("button", { name: "Reconnect Cloudflare" }));
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("https://dash.cloudflare.test/consent"));
    });
});
