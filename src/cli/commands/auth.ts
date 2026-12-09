import { hostname } from "node:os";
import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import { api, postPublic, readResponse } from "../api";
import { type Command, flag } from "../command";
import { readAccount, writeAccount } from "../context";
import { CliError, ExitCode } from "../errors";

type DeviceCode = {
    device_code: string;
    user_code: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
};
type Issued = { access_token: string; organization: string; email: string };

type Whoami = OutputOf<typeof v1Contracts.whoami>;

/** As RFC 8628 describes. */
async function waitForApproval(context: Parameters<Command["run"]>[0], started: DeviceCode): Promise<Issued> {
    let interval = started.interval * 1000;
    const deadline = context.now() + started.expires_in * 1000;
    while (context.now() < deadline) {
        await context.sleep(interval);
        const response = await postPublic(context, "/api/cli/device/token", { device_code: started.device_code });
        const body = (await response.json().catch(() => ({}))) as Partial<Issued> & { error?: string };
        if (response.ok) return body as Issued;
        if (body.error === "slow_down") interval += 5000;
        else if (body.error === "access_denied")
            throw new CliError("The login was denied in the browser.", "access_denied", ExitCode.auth);
        else if (body.error !== "authorization_pending") break;
    }
    throw new CliError("The login expired before it was approved. Run fastploy login again.", "expired", ExitCode.auth);
}

export const login: Command = {
    name: "login",
    changes: true,
    summary: "Sign in with your browser and keep a key for this computer",
    options: { "no-browser": { type: "boolean" } },
    help: { "no-browser": "Print the link instead of opening a browser" },
    async run(context, input) {
        const started = await readResponse<DeviceCode>(
            context,
            await postPublic(context, "/api/cli/device/code", { deviceName: `CLI on ${hostname()}` }),
        );
        context.log(`Open ${started.verification_uri_complete}`);
        context.log(`and check that it shows ${started.user_code}. Waiting for approval…`);
        if (!flag(input, "no-browser")) await context.openUrl(started.verification_uri_complete);
        const issued = await waitForApproval(context, started);
        await context.keychain.set(context.origin, issued.access_token);
        const account = { origin: context.origin, email: issued.email, organization: issued.organization };
        await writeAccount(context.configDir, account);
        return { data: account, text: `Logged in to ${issued.organization} as ${issued.email}.` };
    },
};

export const logout: Command = {
    name: "logout",
    changes: true,
    summary: "Forget this computer's key",
    async run(context) {
        await context.keychain.delete(context.origin);
        await writeAccount(context.configDir, undefined);
        const note = context.env.FASTPLOY_TOKEN ? " FASTPLOY_TOKEN is still set in this shell." : "";
        return {
            data: { origin: context.origin, tokenInEnvironment: !!context.env.FASTPLOY_TOKEN },
            text: `Logged out of ${context.origin}. Revoke the key in Settings > Account and security > API keys if this computer is lost.${note}`,
        };
    },
};

function scopeText({ key }: Whoami) {
    const role = { FULL: "full access", DEPLOY: "deploy", READ: "read only" }[key.role] ?? key.role;
    const projects = key.projectIds.length ? `${key.projectIds.length} Projects` : "every Project";
    return `${role}, ${projects}`;
}

export const whoami: Command = {
    name: "whoami",
    changes: false,
    summary: "Show the user, Organization and access of this key",
    async run(context) {
        const me = await api(context).call(v1Contracts.whoami);
        const source = context.env.FASTPLOY_TOKEN ? "FASTPLOY_TOKEN" : "login";
        const account = await readAccount(context.configDir);
        return {
            data: { ...me, origin: context.origin, source, device: account?.origin === context.origin },
            text: [
                `${me.email} in ${me.organization.name} (${me.organizationRole})`,
                `Key: ${scopeText(me)}, from ${source}`,
                `Fastploy: ${context.origin}`,
            ].join("\n"),
        };
    },
};
