import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { deviceApprovalZodModel } from "@/shared/model/cli-device.model";

const userCode = z.string().trim().min(1).max(32);

/** Approving a Fastploy CLI login started in a terminal (RFC 8628). */
export const deviceContracts = {
    getDeviceLogin: defineContract({
        surface: "app",
        method: "GET",
        path: "/device",
        summary:
            "The pending CLI login a code names, with the active Organization and the Projects its key could be limited to; `pending` is null without a code, or for one that expired or was used",
        query: z.object({ code: userCode.optional() }),
        response: z.object({
            pending: z
                .object({
                    userCode: z.string(),
                    deviceName: z.string(),
                    organizationName: z.string(),
                    projects: z.array(z.object({ id: z.string(), name: z.string() })),
                })
                .nullable(),
        }),
        // A code is a one-time secret: never answered from the session cookie's cache.
        cache: false,
        access: { kind: "signedIn" },
    }),
    approveDeviceLogin: defineContract({
        surface: "app",
        method: "POST",
        path: "/device/approve",
        summary:
            "Give the CLI showing this code a REST API key of the signed-in person, in the active Organization, with the role and Projects chosen",
        body: deviceApprovalZodModel.extend({ code: userCode }),
        response: z.undefined(),
        access: { kind: "signedIn" },
    }),
    denyDeviceLogin: defineContract({
        surface: "app",
        method: "POST",
        path: "/device/deny",
        summary: "Refuse the CLI login showing this code",
        body: z.object({ code: userCode }),
        response: z.undefined(),
        access: { kind: "signedIn" },
    }),
};
