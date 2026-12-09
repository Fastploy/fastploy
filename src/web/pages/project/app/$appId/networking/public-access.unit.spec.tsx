import { act, cleanup, fireEvent, render as renderUi, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { appContracts } from "@/shared/contracts/app";
import PublicAccess from "./public-access";

const mocks = vi.hoisted(() => ({
    setPublicAccess: vi.fn(),
    credentials: vi.fn(),
    confirm: vi.fn(),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromAction: (action: () => unknown) => action() } }));
vi.mock("@/web/lib/states/zustand.states", async (importOriginal) => ({
    // The dialog host fastploy.yaml's save choice opens in stays real.
    ...(await importOriginal<typeof import("@/web/lib/states/zustand.states")>()),
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
}));
/** The fake routes answer `{ status, data }` or `{ status: "error", message }`. */
let api = createTestApi();
const render = (ui: ReactElement) => renderUi(ui, { wrapper: settingsWrapper(api) });
beforeEach(() => {
    api = createTestApi();
    api.answer(
        appContracts.setPublicAccess,
        settingRoute((body, appId) => mocks.setPublicAccess(appId, (body as { enabled: boolean }).enabled)),
    );
    api.answer(
        appContracts.getDatabaseCredentials,
        settingRoute(async (_body, appId) => {
            const result = await mocks.credentials(appId);
            return result && { ...result, data: { ...credentialBase, ...result.data } };
        }),
    );
});
const credentialBase = {
    databaseName: "orders",
    username: "app",
    password: "pw",
    hostname: "svc-db",
    port: 5432,
    internalConnectionUrl: "x",
};

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const toggle = () => screen.getByRole("switch", { name: "Public access" });

it("opens PostgreSQL at once and shows the strings to paste, pooled for serverless", async () => {
    mocks.setPublicAccess.mockResolvedValue({ status: "success" });
    render(<PublicAccess app={createTestApp({ id: "db-1", name: "orders", appType: "POSTGRES" })} readonly={false} />);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    await act(async () => fireEvent.click(toggle()));
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.setPublicAccess).toHaveBeenCalledWith("db-1", true);
    cleanup();

    mocks.credentials.mockResolvedValue({
        status: "success",
        data: {
            public: {
                hostname: "orders.acme.fastploy.app",
                port: 5432,
                pooledPort: 6543,
                urls: { direct: "postgresql://direct", pooled: "postgresql://pooled" },
            },
        },
    });
    const open = createTestApp({ id: "db-1", appType: "POSTGRES", publicDomain: "orders.acme.fastploy.app" });
    render(<PublicAccess app={open} readonly={false} />);
    expect(await screen.findByDisplayValue("orders.acme.fastploy.app")).toBeTruthy();
    expect(screen.getByDisplayValue("5432")).toBeTruthy();
    // The strings carry the password, so they stay hidden until copied.
    expect(screen.getByRole("button", { name: "Copy Connection URL" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy Pooled URL" })).toBeTruthy();
    expect(screen.queryByDisplayValue("postgresql://direct")).toBeNull();
});

it("asks before restarting MySQL, and changes nothing when declined", async () => {
    mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mocks.setPublicAccess.mockResolvedValue({ status: "success" });
    render(<PublicAccess app={createTestApp({ id: "db-2", name: "shop", appType: "MYSQL" })} readonly={false} />);
    await act(async () => fireEvent.click(toggle()));
    expect(mocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Open shop to the internet?", okButton: "Turn on and restart" }),
    );
    expect(mocks.setPublicAccess).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(toggle()));
    expect(mocks.setPublicAccess).toHaveBeenCalledWith("db-2", true);
});

it("marks the switch fastploy.yaml sets, locks it for viewers, and hides strings from viewers", async () => {
    const open = createTestApp({ appType: "REDIS", publicDomain: "cache.acme.fastploy.app" });
    renderManaged(<PublicAccess app={open} readonly={false} />, ["publicAccess"], { wrapper: api.wrapper });
    expect(toggle().hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByLabelText("In fastploy.yaml")).toHaveLength(1);
    await vi.waitFor(() => expect(mocks.credentials).toHaveBeenCalled());
    cleanup();
    vi.clearAllMocks();

    render(<PublicAccess app={open} readonly />);
    expect(toggle().hasAttribute("disabled")).toBe(true);
    expect(screen.queryByLabelText("In fastploy.yaml")).toBeNull();
    expect(mocks.credentials).not.toHaveBeenCalled();
});
