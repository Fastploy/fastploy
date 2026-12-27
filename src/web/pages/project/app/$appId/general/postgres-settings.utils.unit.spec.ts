import { getPostgresAppTemplate } from "@/shared/templates/databases/postgres.template";
import { commandWords } from "@/shared/utils/command-words.utils";
import { newPostgresCommand } from "./postgres-settings.utils";

const current = getPostgresAppTemplate().appModel.startCommand ?? "";

describe("newPostgresCommand", () => {
    it("offers nothing to a database that has every setting, whatever else it sets", () => {
        expect(newPostgresCommand(current)).toBeUndefined();
        expect(newPostgresCommand(`${current} -c max_connections=300`)).toBeUndefined();
    });

    it("changes what differs and keeps the settings a person added", () => {
        const older = `${current.replace("wal_keep_size=128MB", "wal_keep_size=1GB")} -c 'log_line_prefix=%m [%p] '`;
        const offered = newPostgresCommand(older) ?? "";
        expect(commandWords(offered)).toEqual([...commandWords(current), "-c", "log_line_prefix=%m [%p] "]);
        expect(newPostgresCommand(offered)).toBeUndefined();
    });

    it("offers nothing to a command that is not Fastploy's", () => {
        for (const command of [
            "",
            "postgres -c wal_level=replica",
            "-c wal_level=replica",
            'sh -c "exec postgres',
            "-c",
        ])
            expect(newPostgresCommand(command)).toBeUndefined();
    });
});
