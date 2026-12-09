import * as z from "zod";
import { type ActivitySpec, defineContract } from "@/shared/api/contract";
import { basicAuthEditZodModel } from "@/shared/model/basic-auth-edit.model";
import { appPortZodModel } from "@/shared/model/default-port.model";
import { appPublicPortEditZodModel } from "@/shared/model/public-port-edit.model";
import { trafficSettingsZodModel } from "@/shared/model/traffic-protection.model";
import { trafficRule } from "@/shared/model/traffic-rule.model";
import { appParams, readApp } from "../app-resource";
import { appSetting, appSettingsChanged } from "./app-settings";

const writeChild = <R extends "appPort" | "appPublicPort" | "basicAuth", P extends string>(resource: R, param: P) =>
    ({ kind: "resource", resource, param, level: "write" }) as const;

const removal = (action: string, param: string, summary: string): ActivitySpec => ({
    action,
    target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
    summary: (input) => `${summary} ${input.params?.[param] ?? ""}`,
});

/** It applies without a deploy. */
const appAccessSetting = appSetting;

export const appNetworkingContracts = {
    saveAppPort: appAccessSetting(
        "/apps/:appId/ports",
        "Add a port the App listens on, or change one with id",
        appPortZodModel.extend({ id: z.string().optional() }),
    ),
    deleteAppPort: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/apps/:appId/ports/:portId",
        summary: "Remove a port the App listens on",
        params: appParams.extend({ portId: z.string() }),
        response: z.undefined(),
        access: writeChild("appPort", "portId"),
        destructive: true,
        activity: removal("app.port.delete", "portId", "Removed the port"),
        invalidates: appSettingsChanged,
    }),
    saveAppPublicPort: appAccessSetting(
        "/apps/:appId/public-ports",
        "Open a TCP/UDP port of the App on its Compute's entrances, or change one with id; without publicPort it gets a free one",
        appPublicPortEditZodModel.extend({ id: z.string().optional() }),
    ),
    listAppPortAddresses: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/port-addresses",
        summary:
            "Where the App's TCP/UDP ports answer: each entrance's address and public port, with whether it is live",
        params: appParams,
        response: z.array(
            z.object({ url: z.string(), status: z.string(), message: z.string().nullable(), pending: z.boolean() }),
        ),
        access: readApp,
    }),
    deleteAppPublicPort: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/apps/:appId/public-ports/:publicPortId",
        summary: "Close a TCP/UDP port of the App",
        params: appParams.extend({ publicPortId: z.string() }),
        response: z.undefined(),
        access: writeChild("appPublicPort", "publicPortId"),
        destructive: true,
        activity: removal("app.public-port.delete", "publicPortId", "Closed the TCP/UDP port"),
        invalidates: appSettingsChanged,
    }),
    saveAppBasicAuth: appAccessSetting(
        "/apps/:appId/basic-auth",
        "Add a login to the App's password prompt, or change one with id",
        basicAuthEditZodModel.omit({ appId: true }),
    ),
    deleteAppBasicAuth: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/apps/:appId/basic-auth/:basicAuthId",
        summary: "Remove a login from the App's password prompt",
        params: appParams.extend({ basicAuthId: z.string() }),
        response: z.undefined(),
        access: writeChild("basicAuth", "basicAuthId"),
        destructive: true,
        activity: removal("app.basic-auth.delete", "basicAuthId", "Removed the login"),
        invalidates: appSettingsChanged,
    }),
    saveAppProtection: appAccessSetting(
        "/apps/:appId/protection",
        "Who may open the App's domains: anyone, people with a password, or the team",
        z.object({ protection: z.string().min(1) }),
    ),
    saveAppTrafficRules: appAccessSetting(
        "/apps/:appId/traffic-rules",
        "Where the App may receive traffic from and send it to",
        z.object({ inboundTraffic: trafficRule, outboundTraffic: trafficRule }),
    ),
    saveAppTrafficProtection: appAccessSetting(
        "/apps/:appId/traffic-protection",
        "The App's rate limit, allowed addresses and security headers",
        trafficSettingsZodModel,
    ),
};
