import { render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { appContracts } from "@/shared/contracts/app";
import { Can } from "./can";
import { type Me, permissionsOf } from "./use-permissions";

const none = {
    manageOrganization: false,
    manageTeam: false,
    manageIntegrations: false,
    manageCompute: false,
    manageDomains: false,
    accessBackups: false,
    operator: null,
};
const me = (overrides: Partial<Me>): Me => ({
    user: { id: "user-1", email: "a@example.com", name: "A", twoFactorEnabled: false },
    organization: { id: "org-1", name: "Acme", role: "member" },
    organizations: [{ id: "org-1", name: "Acme" }],
    platformRole: null,
    can: none,
    projects: {},
    apps: {},
    ...overrides,
});

/** One `/me` per kind of person, as the API answers it for them. */
const fixtures = {
    owner: me({
        organization: { id: "org-1", name: "Acme", role: "owner" },
        can: {
            ...none,
            manageOrganization: true,
            manageTeam: true,
            manageIntegrations: true,
            manageCompute: true,
            manageDomains: true,
            accessBackups: true,
        },
        projects: { shop: { read: true, createApps: true, deleteApps: true, writeApps: true } },
    }),
    member: me({ projects: { shop: { read: true, createApps: false, deleteApps: false, writeApps: true } } }),
    appReader: me({ apps: { "app-web": "read" } }),
    operator: me({
        organization: null,
        organizations: [],
        platformRole: "platform_support",
        can: { ...none, operator: "reader" },
    }),
};

describe("permissionsOf", () => {
    it("lets an owner do everything in the Organization", () => {
        const owner = permissionsOf(fixtures.owner);
        expect(owner.can.manageTeam).toBe(true);
        expect(owner.canCreateApp("shop")).toBe(true);
        expect(owner.canDeleteApp("shop")).toBe(true);
        expect(owner.canWriteApp("app-web", "shop")).toBe(true);
    });

    it("lets a Member read and deploy every App of a Project their group reads, and nothing of the Organization", () => {
        const member = permissionsOf(fixtures.member);
        expect(member.can.manageTeam).toBe(false);
        expect(member.canReadApp("app-web", "shop")).toBe(true);
        expect(member.canWriteApp("app-web", "shop")).toBe(true);
        expect(member.canCreateApp("shop")).toBe(false);
        expect(member.canReadApp("app-web", "blog")).toBe(false);
        expect(member.canReadProject("shop")).toBe(true);
        expect(member.canReadProject("blog")).toBe(false);
    });

    it("follows an App's own permission over its Project's", () => {
        const reader = permissionsOf(fixtures.appReader);
        expect(reader.canReadApp("app-web")).toBe(true);
        expect(reader.canWriteApp("app-web")).toBe(false);
        expect(reader.canReadApp("app-api")).toBe(false);
    });

    it("tells an operator without a membership by their operator level", () => {
        expect(permissionsOf(fixtures.operator).operator).toBe("reader");
        expect(permissionsOf(fixtures.owner).operator).toBeNull();
    });
});

describe("Can", () => {
    it("shows its children only to someone who may, and nothing while /me loads", async () => {
        const api = createTestApi();
        api.answer(appContracts.getMe, fixtures.member);
        const { container } = render(
            <api.wrapper>
                <Can permission="manageTeam" fallback={<p>No Team</p>}>
                    <p>Team</p>
                </Can>
                <Can permission={(permissions) => permissions.canWriteApp("app-web", "shop")}>
                    <p>Deploy</p>
                </Can>
            </api.wrapper>,
        );
        expect(container.textContent).toBe("");
        await waitFor(() => expect(screen.getByText("No Team")).toBeTruthy());
        expect(screen.getByText("Deploy")).toBeTruthy();
        expect(screen.queryByText("Team")).toBeNull();
    });
});
