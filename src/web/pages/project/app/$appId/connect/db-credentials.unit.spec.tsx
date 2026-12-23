import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { appContracts } from "@/shared/contracts/app";
import DbCredentials from "./db-credentials";
import { tunnelCommand } from "./db-credentials.utils";

/** The fake route answers `{ status, data }` or `{ status: "error", message }`. */
const getDatabaseCredentials = vi.fn();

const renderCredentials = (app = createTestApp({ appType: "POSTGRES" })) => {
    const api = createTestApi();
    api.answer(
        appContracts.getDatabaseCredentials,
        settingRoute((_body, appId) => getDatabaseCredentials(appId)),
    );
    return render(<DbCredentials app={app} />, { wrapper: settingsWrapper(api) });
};

afterEach(() => {
    cleanup();
    getDatabaseCredentials.mockReset();
});
const credentials = {
    databaseName: "shop",
    username: "app",
    password: "secret",
    hostname: "svc-db-1",
    port: 5432,
    internalConnectionUrl: "postgresql://direct",
};

it("shows a retryable error instead of an endless credential spinner", async () => {
    vi.mocked(getDatabaseCredentials).mockResolvedValue({ status: "error", message: "Database is unavailable." });
    renderCredentials();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Database is unavailable."));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(getDatabaseCredentials).toHaveBeenCalledTimes(2));
});

it("lists private rows with copy, masks secrets until revealed, and hides the public URL while access is off", async () => {
    vi.mocked(getDatabaseCredentials).mockResolvedValue({ status: "success", data: credentials });
    renderCredentials();
    expect(await screen.findByText("Private domain")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /^Connection/ })).toBeTruthy();
    expect(screen.getByText("svc-db-1")).toBeTruthy();
    expect(screen.getByText("5432")).toBeTruthy();
    expect(screen.queryByText("postgresql://direct")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reveal Private URL" }));
    expect(screen.getByText("postgresql://direct")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy Private URL" })).toBeTruthy();
    expect(screen.queryByText("Public URL")).toBeNull();
    expect(screen.queryByText("Transaction pooler")).toBeNull();
    expect(screen.getByText('fastploy db connect "Demo App" --environment Production')).toBeTruthy();
    expect(screen.getByRole("heading", { name: /^Database tunnel/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy Database tunnel" })).toBeTruthy();
});

it("adds the pooled URLs once pooling is on, and the public URL once access is on", async () => {
    vi.mocked(getDatabaseCredentials).mockResolvedValue({
        status: "success",
        data: {
            ...credentials,
            pooled: { transaction: "postgresql://transaction", session: "postgresql://session" },
            public: {
                hostname: "db.example.test",
                port: 30432,
                urls: { direct: "postgresql://public", pooled: "postgresql://public-pooled" },
            },
        },
    });
    renderCredentials();
    expect(await screen.findByText("Transaction pooler")).toBeTruthy();
    expect(screen.getByText("Session pooler")).toBeTruthy();
    expect(screen.getByRole("button", { name: "About Transaction pooler" })).toBeTruthy();
    expect(screen.getByText("Public URL")).toBeTruthy();
    expect(screen.getByText("Public pooler")).toBeTruthy();
});

it("names the Environment in the tunnel command, quoting names with spaces", () => {
    expect(tunnelCommand("db", "Production")).toBe("fastploy db connect db --environment Production");
    expect(tunnelCommand("Docmost PostgreSQL", "QA env")).toBe(
        'fastploy db connect "Docmost PostgreSQL" --environment "QA env"',
    );
});

it.each([
    ["POSTGRES", "Docmost PostgreSQL", "docmost-postgresql.DATABASE_URL"],
    ["REDIS", "Redis", "redis.URL"],
])("shows the reference other Apps use for a %s database", async (appType, name, reference) => {
    vi.mocked(getDatabaseCredentials).mockResolvedValue({
        status: "success",
        data: {
            databaseName: "",
            username: "",
            password: "pw",
            hostname: "svc-db",
            port: 6379,
            internalConnectionUrl: "x",
        },
    });
    renderCredentials(createTestApp({ appType, name }));
    expect(screen.getByText(["$", "{{", reference, "}}"].join(""))).toBeTruthy();
    expect(await screen.findByText("Private port")).toBeTruthy();
});
