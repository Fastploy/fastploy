import { cleanup, render as renderInDom, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { VolumeBackupExtendedModel } from "@/shared/model/volume-backup-extended.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import VolumeBackupList from "./volume-backup";

function render(volumeBackups: VolumeBackupExtendedModel[]) {
    const api = createTestApi();
    const routing = createTestRouter();
    return renderInDom(
        <VolumeBackupList
            app={createTestApp({ appType: "POSTGRES" })}
            storageConnections={[]}
            volumeBackups={volumeBackups}
            readonly
        />,
        {
            wrapper: ({ children }) => (
                <routing.wrapper>
                    <api.wrapper>
                        <TooltipProvider>{children}</TooltipProvider>
                    </api.wrapper>
                </routing.wrapper>
            ),
        },
    );
}

const schedule = (kind: string, name: string) =>
    ({
        id: kind,
        name,
        kind,
        schedule: "0 3 * * *",
        retentionMode: "COUNT",
        retentionCount: 7,
        retentionDays: null,
        keepHourly: null,
        keepDaily: null,
        keepWeekly: null,
        keepMonthly: null,
        keepYearly: null,
        storageConnection: { name: "Fastploy Backups", managed: true },
    }) as unknown as VolumeBackupExtendedModel;

afterEach(cleanup);

it("says what each of a database's schedules is, as the Backups page does", () => {
    render([
        schedule("DATABASE_LOGICAL", "PostgreSQL backups"),
        schedule("POSTGRES_PHYSICAL", "PostgreSQL continuous backups"),
    ]);
    const row = (name: string) => screen.getByText(name).closest("[role=listitem]")?.textContent;
    expect(row("PostgreSQL backups")).toContain("Database");
    expect(row("PostgreSQL backups")).toContain("Every day at 03:00 UTC · Keeps 7 Backups · Fastploy Backups");
    expect(row("PostgreSQL continuous backups")).toContain("Continuous PostgreSQL");
    expect(row("PostgreSQL continuous backups")).toContain(
        "Restores to any second · Full Backup every day at 03:00 UTC · Keeps 7 Backups · Fastploy Backups",
    );
});
