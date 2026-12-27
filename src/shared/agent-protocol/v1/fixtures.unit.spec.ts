import type * as z from "zod";
import { protocolV1Fixture as fixture, protocolV1FixtureNames } from "@/__tests__/agent-protocol.utils";
import { agentCountryRangesZodModel, sealedBundleZodModel } from "./artifacts";
import { buildSecretsZodModel } from "./builds";
import { AGENT_CAPABILITIES } from "./capabilities";
import {
    agentEnrollAnswerZodModel,
    agentEnrollRequestZodModel,
    agentErrorZodModel,
    agentProgressZodModel,
} from "./enroll";
import {
    AGENT_PROTOCOL,
    agentChallengeZodModel,
    agentHelloZodModel,
    agentRefusalZodModel,
    agentWelcomeZodModel,
} from "./hello";
import {
    AGENT_WORK_KINDS,
    type AgentWorkKind,
    agentWorkListZodModel,
    agentWorkZodModel,
    requiredCapabilities,
} from "./index";
import { agentProxyStatsZodModel } from "./proxy";
import {
    agentFactsReportZodModel,
    agentInstalledZodModel,
    agentMeshReportZodModel,
    agentRecordedZodModel,
    agentStorageReportZodModel,
} from "./reports";
import {
    agentExecExitZodModel,
    agentExecRequestZodModel,
    agentExecResizeZodModel,
    agentImageResolvedZodModel,
    agentImageResolveZodModel,
    agentLogEntryZodModel,
    agentRuntimeContainersZodModel,
    agentRuntimeRecordedZodModel,
    agentRuntimeReportZodModel,
    agentRuntimeStatsZodModel,
} from "./runtime";
import { agentSecurityReportZodModel } from "./security-report";
import { storageKeyZodModel } from "./storage";
import { agentResultZodModel } from "./work";

/**
 * Holds protocol 1's Zod schemas to the JSON fixtures in agent/protocol/v1/testdata, which
 * agent/internal/proto/v1/fixtures_test.go holds the Go structs to.
 */
const FIXTURES = protocolV1FixtureNames();

const MESSAGES: Record<string, z.ZodType> = {
    "artifact.country-ranges.json": agentCountryRangesZodModel,
    "build-secrets.json": buildSecretsZodModel,
    "challenge.json": agentChallengeZodModel,
    "enroll.answer.json": agentEnrollAnswerZodModel,
    "enroll.request.json": agentEnrollRequestZodModel,
    "error.json": agentErrorZodModel,
    "exec.exit.json": agentExecExitZodModel,
    "exec.request.json": agentExecRequestZodModel,
    "exec.resize.json": agentExecResizeZodModel,
    "hello.first-start.json": agentHelloZodModel,
    "hello.json": agentHelloZodModel,
    "image.resolve.json": agentImageResolveZodModel,
    "image.resolved.json": agentImageResolvedZodModel,
    "installed.json": agentInstalledZodModel,
    "log.entry.json": agentLogEntryZodModel,
    "progress.json": agentProgressZodModel,
    "progress.preflight.json": agentProgressZodModel,
    "proxy.stats.json": agentProxyStatsZodModel,
    "recorded.json": agentRecordedZodModel,
    "refusal.json": agentRefusalZodModel,
    "report.facts.json": agentFactsReportZodModel,
    "report.mesh.json": agentMeshReportZodModel,
    "report.runtime.answer.json": agentRuntimeRecordedZodModel,
    "report.runtime.events.json": agentRuntimeReportZodModel,
    "report.runtime.heartbeat.json": agentRuntimeReportZodModel,
    "report.runtime.snapshot.json": agentRuntimeReportZodModel,
    "report.security.json": agentSecurityReportZodModel,
    "report.storage.json": agentStorageReportZodModel,
    "result.json": agentResultZodModel,
    "runtime.containers.json": agentRuntimeContainersZodModel,
    "runtime.stats.json": agentRuntimeStatsZodModel,
    "sealed-bundle.json": sealedBundleZodModel,
    "storage-key.json": storageKeyZodModel,
    "result.mesh.config.json": agentResultZodModel,
    "result.reboot.json": agentResultZodModel,
    "result.security.desired.json": agentResultZodModel,
    "result.security.keyRemoval.json": agentResultZodModel,
    "result.build.run.json": agentResultZodModel,
    "result.task.run.json": agentResultZodModel,
    "result.volume.create.json": agentResultZodModel,
    "result.volume.return.json": agentResultZodModel,
    "result.volume.snapshot.json": agentResultZodModel,
    "result.volumes.copy.json": agentResultZodModel,
    "welcome.json": agentWelcomeZodModel,
    "work-list.json": agentWorkListZodModel,
    ...Object.fromEntries(Object.keys(AGENT_WORK_KINDS).map((kind) => [`work.${kind}.json`, agentWorkZodModel])),
};
/** The two lists both sides are held to rather than messages they send. */
const LISTS = ["capabilities.json", "kinds.json"];

function objectsIn(value: unknown, at: (string | number)[] = []): (string | number)[][] {
    if (Array.isArray(value)) return value.flatMap((item, index) => objectsIn(item, [...at, index]));
    if (value === null || typeof value !== "object") return [];
    return [at, ...Object.entries(value).flatMap(([key, item]) => objectsIn(item, [...at, key]))];
}

function withUnknownKeyAt(value: unknown, at: (string | number)[]) {
    const copy = structuredClone(value) as Record<string | number, unknown>;
    const target = at.reduce<Record<string | number, unknown>>(
        (node, key) => node[key] as Record<string | number, unknown>,
        copy,
    );
    target.addedByTheControlPlane = true;
    return copy;
}

describe("protocol 1 fixtures", () => {
    it("has a schema for every fixture and a fixture for every message", () => {
        expect([...FIXTURES].sort()).toEqual([...Object.keys(MESSAGES), ...LISTS].sort());
    });

    it.each(Object.entries(MESSAGES))("%s parses with its strict schema", (name, schema) => {
        const result = schema.safeParse(fixture(name));
        expect(result.error).toBeUndefined();
    });

    it.each(Object.entries(MESSAGES))("%s refuses an unknown key in any of its objects", (name, schema) => {
        const value = fixture(name);
        for (const at of objectsIn(value)) {
            expect(schema.safeParse(withUnknownKeyAt(value, at)).success, `unknown key at $.${at.join(".")}`).toBe(
                false,
            );
        }
    });

    it("hands on every field it reads, unchanged", () => {
        for (const name of Object.keys(MESSAGES)) {
            expect(MESSAGES[name]?.parse(fixture(name)), name).toEqual(fixture(name));
        }
    });
});

describe("the lists both sides share", () => {
    it("leaves out a capability it does not know, so an Agent that names one it lost still connects", () => {
        const hello = fixture("hello.json") as { capabilities: string[] };
        const parsed = agentHelloZodModel.parse({ ...hello, capabilities: ["volumes", ...hello.capabilities] });
        expect(parsed.capabilities).toEqual(hello.capabilities);
    });

    it("has the capabilities of capabilities.json, so a capability on one side only fails", () => {
        expect(fixture("capabilities.json")).toEqual({ capabilities: [...AGENT_CAPABILITIES] });
        expect([...AGENT_CAPABILITIES].sort()).toEqual([...AGENT_CAPABILITIES]);
    });

    it("has the kinds of kinds.json, so a kind on one side only fails", () => {
        const provisional = Object.entries(AGENT_WORK_KINDS)
            .filter(([, spec]) => spec.provisional)
            .map(([kind]) => kind);
        const capabilities = Object.fromEntries(
            Object.entries(AGENT_WORK_KINDS).map(([kind, spec]) => [kind, spec.capability]),
        );
        expect(fixture("kinds.json")).toEqual({ kinds: Object.keys(AGENT_WORK_KINDS), provisional, capabilities });
        expect(Object.keys(AGENT_WORK_KINDS).sort()).toEqual(Object.keys(AGENT_WORK_KINDS));
    });

    it("freezes exactly the kinds already built, and keeps the rest provisional", () => {
        const frozen = Object.entries(AGENT_WORK_KINDS).filter(([, spec]) => !spec.provisional);
        expect(frozen.map(([kind]) => kind)).toEqual([
            "bundle.apply",
            "cleanup",
            "security.desired",
            "security.keyRemoval",
            "security.operation",
            "security.report",
            "update",
        ]);
    });

    it("serves the protocol range the refusal names", () => {
        expect(agentRefusalZodModel.parse(fixture("refusal.json")).protocol).toEqual(AGENT_PROTOCOL);
    });
});

describe("a Server's times and measures", () => {
    const stats = fixture("proxy.stats.json") as { apps: Record<string, { totals: object }> };

    it("takes a time whose year in UTC has four digits, and no other", () => {
        const at = (startedAt: string) => agentProxyStatsZodModel.safeParse({ ...stats, startedAt }).success;
        // Go's zero time, and the last year in every time zone.
        for (const time of ["0001-01-01T00:00:00Z", "9998-12-31T23:59:59Z"]) expect(at(time)).toBe(true);
        for (const time of ["0000-12-31T23:59:59Z", "9999-12-31T23:59:59-14:00"]) expect(at(time)).toBe(false);
    });

    it("refuses response seconds whose sum could overflow", () => {
        const [[id, app]] = Object.entries(stats.apps) as [[string, { totals: object }]];
        const of = (durationSeconds: number) =>
            agentProxyStatsZodModel.safeParse({
                ...stats,
                apps: { [id]: { ...app, totals: { ...app.totals, durationSeconds } } },
            }).success;
        expect(of(812.5)).toBe(true);
        expect(of(1e308)).toBe(false);
    });
});

describe("the security report", () => {
    it("requires blockedDrops, which today's report leaves out when nothing was dropped", () => {
        const report = fixture("report.security.json") as { firewall: Record<string, unknown> };
        const { blockedDrops: _dropped, ...firewall } = report.firewall;
        expect(agentSecurityReportZodModel.safeParse({ ...report, firewall }).success).toBe(false);
    });
});

describe("work items", () => {
    const item = (kind: AgentWorkKind) => fixture(`work.${kind}.json`) as Record<string, unknown>;

    it("refuses a document without a revision and an operation with one", () => {
        expect(agentWorkZodModel.safeParse({ ...item("mesh.config"), revision: null }).success).toBe(false);
        expect(agentWorkZodModel.safeParse({ ...item("reboot"), revision: "r1" }).success).toBe(false);
    });

    it("refuses an unknown kind and a payload of another kind", () => {
        expect(agentWorkZodModel.safeParse({ ...item("reboot"), kind: "volumes.shrink" }).success).toBe(false);
        expect(agentWorkZodModel.safeParse({ ...item("volumes.copy"), payload: item("reboot").payload }).success).toBe(
            false,
        );
    });

    it("needs the capability of its kind, and what its payload uses beyond it", () => {
        const parse = (name: string, changes: object = {}) =>
            agentWorkZodModel.parse({ ...(fixture(name) as object), ...changes });
        const desired = fixture("work.security.desired.json") as { payload: Record<string, unknown> };
        const blocking = desired.payload.blocking as Record<string, unknown>;
        expect(requiredCapabilities(parse("work.security.desired.json"))).toEqual([
            "security.blocking",
            "security.countryRanges",
        ]);
        const noCountries = { payload: { ...desired.payload, blocking: { ...blocking, countries: [] } } };
        expect(requiredCapabilities(parse("work.security.desired.json", noCountries))).toEqual(["security.blocking"]);
        const noBlocking = { payload: { ...desired.payload, blocking: null } };
        expect(requiredCapabilities(parse("work.security.desired.json", noBlocking))).toEqual([]);
        expect(requiredCapabilities(parse("work.security.operation.json"))).toEqual(["kernel.choice"]);
        const updates = { payload: { action: "UPDATE_ALL", kernel: null } };
        expect(requiredCapabilities(parse("work.security.operation.json", updates))).toEqual([]);
        expect(requiredCapabilities(parse("work.update.json"))).toEqual(["update"]);
        expect(requiredCapabilities(parse("work.cleanup.json"))).toEqual(["cleanup"]);
        expect(requiredCapabilities(parse("work.registry.gc.json"))).toEqual(["registry"]);
        const credentials = fixture("work.storage.credentials.json") as { payload: Record<string, unknown> };
        expect(requiredCapabilities(parse("work.storage.credentials.json"))).toEqual([
            "storage.credentials",
            "registry",
        ]);
        const noRegistry = { payload: { ...credentials.payload, registry: null } };
        expect(requiredCapabilities(parse("work.storage.credentials.json", noRegistry))).toEqual([
            "storage.credentials",
        ]);
    });

    it("checks the data of a result against its kind's result", () => {
        const { data } = agentResultZodModel.parse(fixture("result.security.keyRemoval.json"));
        expect(AGENT_WORK_KINDS["security.keyRemoval"].result.parse(data)).toEqual({ removed: 1 });
        expect(AGENT_WORK_KINDS["security.desired"].result.safeParse(data).success).toBe(false);
    });
});
