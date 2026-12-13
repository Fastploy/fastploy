const { findApps } = vi.hoisted(() => ({ findApps: vi.fn() }));
vi.mock("../adapters/db.client", () => ({ default: { client: { app: { findMany: findApps } } } }));

import type { TemplateOption } from "@/shared/model/app-template.model";
import service, { MIN_TEMPLATE_DEPLOYS } from "./template-stats.service";

const app = (templateName: string | null, status?: string) => ({
    templateName,
    deployments: status ? [{ status }] : [],
});
const option = (name: string): TemplateOption => ({
    name,
    description: "",
    versions: [],
    size: { cpuReservation: null, memoryReservation: null, volumeSize: 2_048 },
    minimumVolumeSize: 1_024,
});

beforeEach(() => findApps.mockReset());

it("counts each template App's first finished deploy across the platform, counts only", async () => {
    findApps.mockResolvedValue([
        ...Array.from({ length: 9 }, () => app("PostgreSQL", "APPLIED")),
        app("PostgreSQL", "ERROR"),
        app("PostgreSQL"),
        app(null, "APPLIED"),
        ...Array.from({ length: MIN_TEMPLATE_DEPLOYS - 1 }, () => app("Redis", "APPLIED")),
    ]);

    const options = await service.withStats([option("PostgreSQL"), option("Redis")]);

    expect(findApps).toHaveBeenCalledWith({
        where: { templateName: { not: null }, previewSourceAppId: null },
        select: {
            templateName: true,
            deployments: {
                where: { status: { in: ["APPLIED", "ERROR"] } },
                orderBy: { sequence: "asc" },
                take: 1,
                select: { status: true },
            },
        },
    });
    expect(options).toEqual([{ ...option("PostgreSQL"), stats: { deploys: 10, successRate: 0.9 } }, option("Redis")]);
});
