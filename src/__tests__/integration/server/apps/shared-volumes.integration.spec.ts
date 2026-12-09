import { appApiAs } from "@/__tests__/app-api-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { appContracts } from "@/shared/contracts/app";
import type { UserSession } from "@/shared/model/sim-session.model";

/** The dashboard's API as the Organization's owner each test signs in. */
let session: UserSession | undefined;
const api = appApiAs(() => session);

describe("Volumes another App can attach", () => {
    const ctx = createPrismaTestContext("shared-volumes");

    /** web in Production; files in Production and backups in Staging share a Volume each. */
    async function apps() {
        const client = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("shared-volumes");
        const { project, environment } = await createTestProjectAndEnvironment("shop", organization.id, compute.id);
        const staging = await client.environment.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: organization.id,
                projectId: project.id,
                computeId: compute.id,
                name: "Staging",
                slug: "staging",
                type: "STAGING",
            },
        });
        const user = await client.user.create({
            data: { id: crypto.randomUUID(), email: "ada@example.com", name: "Ada Lovelace" },
        });
        session = {
            userId: user.id,
            email: user.email,
            organizationId: organization.id,
            organizationRole: "owner",
        } as UserSession;
        const shared = { containerMountPath: "/shared", size: 1024, sharedAccess: true, shareWithOtherApps: true };
        const create = (name: string, environmentId: string, appVolumes?: typeof shared) =>
            client.app.create({
                data: {
                    name,
                    projectId: project.id,
                    environmentId,
                    ...(appVolumes && { appVolumes: { create: appVolumes } }),
                },
                include: { appVolumes: true },
            });
        return {
            web: await create("web", environment.id),
            files: await create("files", environment.id, shared),
            backups: await create("backups", staging.id, shared),
        };
    }

    afterEach(() => {
        session = undefined;
        vi.restoreAllMocks();
    });

    it("lists only Volumes of the App's own Environment, since a claim never leaves its namespace", async () => {
        const { web, files } = await apps();

        const listed = await api.client.call(appContracts.getShareableVolumes, { params: { appId: web.id } });

        expect(listed.map(({ id, app }) => [id, app.name])).toEqual([[files.appVolumes[0].id, "files"]]);
    });

    it("attaches a Volume of the same Environment and refuses one of another", async () => {
        const { web, files, backups } = await apps();
        const attach = (sharedVolumeId: string, containerMountPath: string) =>
            api.call(
                api.client.call(appContracts.saveVolume, {
                    params: { appId: web.id },
                    body: {
                        containerMountPath,
                        size: 1024,
                        readOnly: false,
                        sharedAccess: true,
                        shareWithOtherApps: false,
                        sharedVolumeId,
                    },
                }),
            );

        expect(await attach(backups.appVolumes[0].id, "/backups")).toMatchObject({
            status: "error",
            message: "Attach a Volume from an App in this Environment.",
        });
        expect(await attach(files.appVolumes[0].id, "/files")).toMatchObject({ status: "success" });

        const attached = await ctx.getDataAccess().client.appVolume.findMany({ where: { appId: web.id } });
        expect(attached.map(({ sharedVolumeId }) => sharedVolumeId)).toEqual([files.appVolumes[0].id]);
    });
});
