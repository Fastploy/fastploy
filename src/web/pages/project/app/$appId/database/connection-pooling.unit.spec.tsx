import { cleanup, fireEvent, render as renderUi, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { appContracts } from "@/shared/contracts/app";
import ConnectionPooling from "./connection-pooling";

/** The fake route answers `{ status, data }`. */
const saveConnectionPooling = vi.fn();
let api = createTestApi();
const render = (ui: ReactElement) => renderUi(ui, { wrapper: settingsWrapper(api) });
beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveConnectionPooling, settingRoute(saveConnectionPooling));
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const postgres = createTestApp({ id: "db-1", appType: "POSTGRES" });

it("shows the pool size only once pooling is on", async () => {
    vi.mocked(saveConnectionPooling).mockResolvedValue({ status: "success" });
    render(<ConnectionPooling app={postgres} readonly={false} />);
    expect(screen.queryByLabelText("Pool size")).toBeNull();

    fireEvent.click(screen.getByRole("switch", { name: "Connection pooling" }));
    fireEvent.change(screen.getByLabelText("Pool size"), { target: { value: "25" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));

    await waitFor(() =>
        expect(saveConnectionPooling).toHaveBeenCalledWith({ connectionPooling: true, connectionPoolSize: 25 }, "db-1"),
    );
});

it("keeps the pool within what the database allows", () => {
    render(<ConnectionPooling app={{ ...postgres, connectionPooling: true }} readonly={false} />);
    const size = screen.getByLabelText("Pool size");
    expect([size.getAttribute("min"), size.getAttribute("max")]).toEqual(["1", "40"]);
});

it("keeps pooling fastploy.yaml sets editable and marks both settings", () => {
    renderManaged(
        <ConnectionPooling app={{ ...postgres, connectionPooling: true }} readonly={false} />,
        ["connectionPooling", "connectionPoolSize"],
        { wrapper: api.wrapper },
    );
    expect(screen.getByRole("switch", { name: /^Connection pooling/ }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByLabelText(/^Pool size/).hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByLabelText("In fastploy.yaml")).toHaveLength(2);
});
