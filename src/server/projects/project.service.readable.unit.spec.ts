const mocks = vi.hoisted(() => ({ projects: vi.fn() }));
vi.mock("../adapters/db.client", () => ({ default: { client: { project: { findMany: mocks.projects } } } }));
vi.mock("../builds/build.service", () => ({ default: {} }));

import type { UserSession } from "@/shared/model/sim-session.model";
import projectService from "./project.service";

const environment = { id: "e-1", name: "Production", computeId: "c-1" };
const shop = { id: "p-1", name: "Shop", environments: [environment] };
const blog = { id: "p-2", name: "Blog", environments: [] };
const session = (patch: Partial<UserSession>): UserSession => ({
    userId: "user-1",
    email: "a@example.com",
    organizationId: "org-1",
    organizationRole: "member",
    ...patch,
});

describe("projectService.getReadable", () => {
    beforeEach(() => mocks.projects.mockResolvedValue([shop, blog]));

    it("gives an admin every Project, by name with its Environments", async () => {
        expect(await projectService.getReadable(session({ organizationRole: "admin" }))).toEqual([shop, blog]);
    });

    it("gives a member only the Projects their group reads", async () => {
        const member = session({
            userGroup: {
                roleProjectPermissions: [{ projectId: "p-2", readApps: true, roleAppPermissions: [] }],
            } as never,
        });
        expect(await projectService.getReadable(member)).toEqual([blog]);
        expect(await projectService.getReadable(session({}))).toEqual([]);
    });
});
