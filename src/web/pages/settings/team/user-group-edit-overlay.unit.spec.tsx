import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { createTestApi } from "@/__tests__/api-test-client";
import type { TeamGroup as UserGroupExtended } from "@/shared/contracts/app/team";

const api = createTestApi();

import RoleEditOverlay from "./user-group-edit-overlay";

const rowOf = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;

const projects = [{ id: "project-1", name: "Production", apps: [{ id: "app-1", name: "API" }] }];

describe("RoleEditOverlay permission controls", () => {
    beforeEach(() =>
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe() {}
                unobserve() {}
                disconnect() {}
            },
        ),
    );
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });
    it("requires read access for editing and switches between project and individual permissions", () => {
        render(
            <RoleEditOverlay projects={projects}>
                <button type="button">Create group</button>
            </RoleEditOverlay>,
            { wrapper: api.wrapper },
        );
        fireEvent.click(screen.getByRole("button", { name: "Create group" }));
        const row = screen.getByRole("row", { name: "Production" });
        const [individual, read, write] = within(row).getAllByRole("checkbox");
        expect(read.getAttribute("aria-checked")).toBe("false");
        fireEvent.click(write);
        expect(read.getAttribute("aria-checked")).toBe("true");
        expect(read.hasAttribute("disabled")).toBe(true);
        fireEvent.click(individual);
        const appRow = screen.getByRole("row", { name: "API" });
        const [appRead, appWrite] = within(appRow).getAllByRole("checkbox");
        fireEvent.click(appRead);
        expect(appRead.getAttribute("aria-checked")).toBe("true");
        fireEvent.click(appWrite);
        expect(appRead.getAttribute("aria-checked")).toBe("false");
        expect(appWrite.getAttribute("aria-checked")).toBe("true");
        fireEvent.click(individual);
        expect(screen.queryByRole("row", { name: "API" })).toBeNull();
        const restored = within(screen.getByRole("row", { name: "Production" })).getAllByRole("checkbox");
        expect(restored[1].hasAttribute("disabled")).toBe(false);
        expect(restored[1].getAttribute("aria-checked")).toBe("false");
    });
    it("shows a field error for an empty name without logging an expected validation failure", async () => {
        const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            render(
                <RoleEditOverlay projects={projects}>
                    <button type="button">Create group</button>
                </RoleEditOverlay>,
                { wrapper: api.wrapper },
            );
            fireEvent.click(screen.getByRole("button", { name: "Create group" }));
            fireEvent.click(screen.getByRole("button", { name: "Save group" }));
            await screen.findByText("Enter a group name.");
            await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Name" })));
            expect(errors).not.toHaveBeenCalled();
        } finally {
            errors.mockRestore();
        }
    });
    it("loads a saved group's project and individual App permissions", () => {
        const projectsWithTwo = [
            ...projects,
            { id: "project-2", name: "Staging", apps: [{ id: "app-2", name: "Worker" }] },
        ];
        const userGroup = {
            id: "group-1",
            name: "Developers",
            roleProjectPermissions: [
                {
                    projectId: "project-1",
                    createApps: false,
                    deleteApps: false,
                    writeApps: false,
                    readApps: false,
                    roleAppPermissions: [{ appId: "app-1", permission: "READWRITE" }],
                },
                {
                    projectId: "project-2",
                    createApps: true,
                    deleteApps: false,
                    writeApps: true,
                    readApps: true,
                    roleAppPermissions: [],
                },
            ],
        } as unknown as UserGroupExtended;
        render(
            <RoleEditOverlay projects={projectsWithTwo} userGroup={userGroup}>
                <button type="button">Edit group</button>
            </RoleEditOverlay>,
            { wrapper: api.wrapper },
        );
        fireEvent.click(screen.getByRole("button", { name: "Edit group" }));
        expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Developers");
        const [individual] = within(rowOf("Production")).getAllByRole("checkbox");
        expect(individual.getAttribute("aria-checked")).toBe("true");
        const [appRead, appWrite] = within(rowOf("API")).getAllByRole("checkbox");
        expect(appRead.getAttribute("aria-checked")).toBe("false");
        expect(appWrite.getAttribute("aria-checked")).toBe("true");
        const [stagingIndividual, stagingRead, stagingWrite] = within(rowOf("Staging")).getAllByRole("checkbox");
        expect(stagingIndividual.getAttribute("aria-checked")).toBe("false");
        expect(stagingRead.getAttribute("aria-checked")).toBe("true");
        expect(stagingWrite.getAttribute("aria-checked")).toBe("true");
        expect(screen.queryByRole("row", { name: "Worker" })).toBeNull();
    });
});
