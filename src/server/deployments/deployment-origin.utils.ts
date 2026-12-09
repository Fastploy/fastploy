import type { DeploymentOrigin, DeploymentTrigger } from "@/shared/model/deployment-info.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import dataAccess from "../adapters/db.client";
import type { RequesterIdentity } from "../utils/shared-authorization.utils";

/** Their name, else their email. */
export async function actorName(session: Pick<UserSession, "userId" | "email">) {
    const user = await dataAccess.client.user.findUnique({ where: { id: session.userId }, select: { name: true } });
    return user?.name || session.email;
}

/** The REST API counts as the CLI when the CLI sent it. */
export async function originOf(
    identity: Pick<RequesterIdentity, "type" | "session" | "cli">,
    trigger: DeploymentTrigger,
) {
    const api = identity.type === "apiKey" && trigger === "deploy";
    const via: DeploymentTrigger = identity.cli ? "cli" : "api";
    return { trigger: api ? via : trigger, triggeredBy: await actorName(identity.session) } satisfies DeploymentOrigin;
}

/** Stacks do not record who started them. */
const STACK_TRIGGERS: Record<string, DeploymentTrigger> = {
    GITHUB: "push",
    CLI: "cli",
    ROLLBACK: "rollback",
    RETRY: "redeploy",
};

export function stackOrigin(stackTrigger: string): DeploymentOrigin {
    return { trigger: STACK_TRIGGERS[stackTrigger] ?? "file", triggeredBy: null };
}
