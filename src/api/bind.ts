import type { Prisma } from "@prisma/client";
import type * as z from "zod";
import type { OperatorConfirmation } from "@/server/platform/platform-step-up.service";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import type { Contract, ContractInput } from "@/shared/api/contract";
import type { PlatformSession } from "@/shared/model/platform-session.model";
import type { ResolvedOf } from "./resolvers";

type Part<C, K extends "params" | "query" | "body", Missing> = C extends { [P in K]: infer S extends z.ZodType }
    ? z.output<S>
    : Missing;

type OperatorTransaction = <T>(operation: (transaction: Prisma.TransactionClient) => Promise<T>) => Promise<T>;

type HandlerContext<C extends ContractInput> = {
    identity: C["access"] extends { kind: "public" } ? null : RequesterIdentity;
    params: Part<C, "params", Record<never, never>>;
    query: Part<C, "query", Record<never, never>>;
    body: Part<C, "body", undefined>;
    resolved: ResolvedOf<C["access"]>;
    request: Request;
    setCookie: (values: string[]) => void;
} & (C["access"] extends { kind: "platform" }
    ? {
          operatorTransaction: OperatorTransaction;
          operator: PlatformSession;
      }
    : unknown) &
    (C extends { stepUp: unknown }
        ? {
              confirmation: OperatorConfirmation;
          }
        : unknown);

type RouteContext = {
    identity: RequesterIdentity | null;
    params: unknown;
    query: unknown;
    body: unknown;
    resolved: object;
    request: Request;
    setCookie: (values: string[]) => void;
    operatorTransaction: OperatorTransaction;
    operator?: PlatformSession;
    confirmation?: OperatorConfirmation;
};

/** `bind` checked the handler against its contract; clients take their types from the contract, never from this. */
export type BoundRoute = {
    contract: Contract;
    handle(context: RouteContext): Promise<unknown>;
};

export function bind<C extends Contract>(
    contract: C,
    handler: (context: HandlerContext<C>) => Promise<z.input<C["response"]>>,
): BoundRoute {
    // The registry erases the contract's types; the pipeline builds the context from the same contract.
    return { contract, handle: (context) => handler(context as unknown as HandlerContext<C>) };
}
