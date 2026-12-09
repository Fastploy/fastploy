import type { z } from "zod";
import { restApiKeyCreateZodModel } from "./rest-api-key.model";

/** What a person grants a CLI login: the same role and Projects a REST API key can have. */
export const deviceApprovalZodModel = restApiKeyCreateZodModel.pick({ role: true, projectIds: true });

export type DeviceApprovalModel = z.input<typeof deviceApprovalZodModel>;
