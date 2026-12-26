import { upgradeFailureReason, upgradeTaskSource } from "./postgres-upgrade.utils";

describe("upgradeFailureReason", () => {
    it("says pg_upgrade's first sentence whole, then the script's reason", () => {
        const output = [
            "Performing Consistency Checks",
            "Checking for presence of required libraries                   fatal",
            "",
            "Your installation references loadable libraries that are missing from the",
            "new installation.  You can add these libraries to the new installation,",
            "or remove the functions using them from the old installation.  A list of",
            "problem libraries is in the file:",
            "    /var/lib/fp-postgres/.upgrade-19/pg_upgrade_output.d/20261209T000718.428/loadable_libraries.txt",
            "Failure, exiting",
            "",
            "==> /var/lib/fp-postgres/.upgrade-19/pg_upgrade_output.d/20261209T000718.428/log/pg_upgrade_server.log <==",
            "server stopped",
            "",
            "fastploy-upgrade-postgres: pg_upgrade failed",
        ].join("\n");
        expect(upgradeFailureReason({ error: "The command exited with code 1.", output, lost: false })).toBe(
            "Your installation references loadable libraries that are missing from the new installation. pg_upgrade failed",
        );
    });

    it("keeps a reason to its own line when the next line starts another", () => {
        const output = [
            'FATAL:  could not access file "vector": No such file or directory',
            "STATEMENT:  CREATE EXTENSION vector",
            "fastploy-upgrade-postgres: PostgreSQL 18 did not start",
        ].join("\n");
        expect(upgradeFailureReason({ error: null, output, lost: false })).toBe(
            'FATAL:  could not access file "vector": No such file or directory. PostgreSQL 18 did not start',
        );
    });

    it("falls back to the task's error, then to a plain sentence", () => {
        expect(
            upgradeFailureReason({ error: "The image could not be pulled.", output: "starting\n", lost: false }),
        ).toBe("The image could not be pulled.");
        expect(upgradeFailureReason({ error: null, output: null, lost: false })).toBe(
            "The upgrade stopped without saying why.",
        );
    });

    it("says that the Server restarted, whatever the upgrade printed until then", () => {
        expect(upgradeFailureReason({ error: "Lost.", output: "Failure, exiting\n", lost: true })).toBe(
            "The Server restarted or lost the upgrade while it ran.",
        );
    });
});

it("names one task per upgrade", () => {
    expect(upgradeTaskSource("upgrade-1")).toBe("postgres-upgrade-upgrade-1");
});
