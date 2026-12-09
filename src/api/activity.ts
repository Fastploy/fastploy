import dataAccess from "@/server/adapters/db.client";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import type { Contract, SentInput } from "@/shared/api/contract";
import type { Subject } from "./resolvers";

type Recorded = {
    contract: Contract;
    identity: RequesterIdentity | null;
    input: SentInput;
    /** The handler's answer; `undefined` when it failed. */
    output: unknown;
    outcome: "SUCCESS" | "FAILURE";
    subject: Subject;
    requestId: string;
};

const actorOf = (identity: RequesterIdentity) =>
    identity.type === "apiKey"
        ? {
              actorType: "API_KEY",
              actorId: identity.keyId ?? null,
              actorName: `${identity.session.email} (REST API key)`,
          }
        : { actorType: "USER", actorId: identity.session.userId, actorName: identity.session.email };

/** A failure to record is logged, never thrown: the change has already run. */
export async function recordActivity({ contract, identity, input, output, outcome, subject, requestId }: Recorded) {
    const spec = contract.activity;
    if (!spec || !identity) return;
    try {
        const target = spec.target(input, output);
        await dataAccess.client.activityEvent.create({
            data: {
                organizationId: identity.session.organizationId,
                ...actorOf(identity),
                action: spec.action,
                targetType: target.type,
                targetId: target.id,
                projectId: target.projectId ?? subject.projectId ?? null,
                environmentId: target.environmentId ?? subject.environmentId ?? null,
                appId: target.appId ?? subject.appId ?? null,
                outcome,
                summary: spec.summary(input, output),
                requestId,
            },
        });
    } catch (error) {
        console.error(`[API] request ${requestId} could not record ${spec.action} in Activity:`, error);
    }
}
