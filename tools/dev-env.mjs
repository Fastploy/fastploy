// Runs a development command with the development secrets: from .env in the repository root when it exists (a copy
// of .env.example), otherwise from Zeeli Vault through `zeeli-vault run`, with the project .zeeli-vault.json links.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { envFile } from "./root-env.mjs";

/** The program to start for `command` and its environment. Values exported in the shell win over .env. */
export function devCommand(command, { file = envFile, environment = process.env } = {}) {
    if (!existsSync(file)) return { program: "zeeli-vault", args: ["run", "--", ...command], environment };
    const values = parseEnv(readFileSync(file, "utf8"));
    return { program: command[0], args: command.slice(1), environment: { ...values, ...environment } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { program, args, environment } = devCommand(process.argv.slice(2));
    const result = spawnSync(program, args, { env: environment, stdio: "inherit" });
    if (result.error?.code === "ENOENT" && program === "zeeli-vault") {
        console.error(
            "Neither .env nor the Zeeli Vault CLI was found: copy .env.example to .env and fill it in " +
                "(docs/development-environment.md), or run yarn dev:local.",
        );
        process.exit(1);
    }
    if (result.error) throw result.error;
    process.exit(result.status ?? 1);
}
