import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { RestApiKeyMetadata } from "@/shared/model/rest-api-key.model";
import { keyExpiresSoon, keySummary } from "./api-keys.utils";
import { CreateApiKeyDialog } from "./create-api-key-dialog";

function renderDialog(projects: { id: string; name: string }[], onOpenChange = vi.fn(), api = createTestApi()) {
    render(
        <api.wrapper>
            <CreateApiKeyDialog projects={projects} open onOpenChange={onOpenChange} />
        </api.wrapper>,
    );
    return api;
}

describe("CreateApiKeyDialog", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe() {}
                unobserve() {}
                disconnect() {}
            },
        );
    });
    afterEach(cleanup);

    it("creates a key limited to the Projects someone checks, and shows the raw key once", async () => {
        const onOpenChange = vi.fn();
        const api = renderDialog(
            [
                { id: "p-1", name: "Shop" },
                { id: "p-2", name: "Blog" },
            ],
            onOpenChange,
        );

        api.answer(appContracts.createApiKey, { rawApiKey: "raw-key-0123456789" });
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Factory" } });
        fireEvent.click(screen.getByRole("radio", { name: /Deploy only/ }));
        fireEvent.click(screen.getByLabelText("Blog"));
        fireEvent.click(screen.getByRole("button", { name: "Create key" }));

        await waitFor(() => expect(screen.getByText("raw-key-0123456789")).toBeTruthy());
        expect(api.calls[0]?.body).toEqual({ name: "Factory", expiresAt: null, role: "DEPLOY", projectIds: ["p-2"] });
        expect(screen.getByRole("heading", { name: "Factory" })).toBeTruthy();
        expect(screen.getByText("Deploy only, 1 Project")).toBeTruthy();
        expect(screen.getByText("Copy it now. You won't see it again.")).toBeTruthy();
        expect(screen.getByText("FASTPLOY_TOKEN=raw-key-… fastploy deploy")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Done" }));
        expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    it("keeps the form open with the problem when creating fails", async () => {
        const api = renderDialog([]);
        api.answer(appContracts.createApiKey, new ApiProblem(409, { detail: "That name is taken." }));
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Factory" } });
        fireEvent.click(screen.getByRole("button", { name: "Create key" }));
        expect((await screen.findByRole("alert")).textContent).toBe("That name is taken.");
        expect(screen.getByRole("button", { name: "Create key" })).toBeTruthy();
    });

    it("offers no Project list when there is nothing to limit to", () => {
        renderDialog([]);
        expect(screen.queryByText("Projects")).toBeNull();
        expect(screen.getByRole("group", { name: "Access" })).toBeTruthy();
        expect(screen.getByRole<HTMLInputElement>("radio", { name: /Full access/ }).checked).toBe(true);
    });
});

describe("keySummary", () => {
    const key = (patch: Partial<RestApiKeyMetadata>) =>
        ({
            id: "k",
            name: "k",
            createdAt: new Date(0),
            expiresAt: null,
            role: "FULL",
            projectIds: [],
            environmentIds: [],
            source: "SETTINGS",
            lastUsedAt: null,
            lastUserAgent: null,
            ...patch,
        }) as RestApiKeyMetadata;

    it("says what the key may do and where", () => {
        expect(keySummary(key({}))).toBe("Full access, all Projects");
        expect(keySummary(key({ role: "DEPLOY", projectIds: ["a", "b"] }))).toBe("Deploy only, 2 Projects");
        expect(keySummary(key({ role: "READ", projectIds: ["a"] }))).toBe("Read only, 1 Project");
        expect(keySummary(key({ environmentIds: ["e"], projectIds: ["a"] }))).toContain("1 Environment");
        expect(keySummary(key({ environmentIds: ["e", "f"] }))).toContain("2 Environments");
        expect(keySummary(key({ source: "CLI" }))).toBe("CLI login · Full access, all Projects");
    });
});

describe("keyExpiresSoon", () => {
    const now = Date.parse("2026-12-01T00:00:00Z");
    const key = (expiresAt: Date | null, source = "SETTINGS") =>
        ({ expiresAt, source }) as unknown as RestApiKeyMetadata;

    it("warns of a key made here within two weeks of expiring, never of a CLI login's", () => {
        expect(keyExpiresSoon(key(new Date("2026-12-10T00:00:00Z")), now)).toBe(true);
        expect(keyExpiresSoon(key(new Date("2027-01-10T00:00:00Z")), now)).toBe(false);
        expect(keyExpiresSoon(key(null), now)).toBe(false);
        expect(keyExpiresSoon(key(new Date("2026-12-10T00:00:00Z"), "CLI"), now)).toBe(false);
    });
});

it("names the Access choices as one group with no repeated ids", () => {
    renderDialog([]);
    const radios = within(screen.getByRole("group", { name: "Access" })).getAllByRole("radio");
    expect(radios.length).toBeGreaterThan(1);
    const ids = [...document.querySelectorAll("[id]")].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
    cleanup();
});
