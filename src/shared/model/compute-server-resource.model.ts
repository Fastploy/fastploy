import type { ServerResourceModel } from "./server-resource.model";

export type ComputeServerResourceModel = ServerResourceModel & {
    computeId: string;
    computeName: string;
};
