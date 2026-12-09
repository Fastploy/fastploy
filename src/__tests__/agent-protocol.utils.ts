import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Shared with the Go Agent's protocol tests. */
const PROTOCOL_V1_TESTDATA = path.join(process.cwd(), "agent/protocol/v1/testdata");

export function protocolV1Fixture<T = unknown>(name: string): T {
    return JSON.parse(readFileSync(path.join(PROTOCOL_V1_TESTDATA, name), "utf8")) as T;
}

export const protocolV1FixtureNames = () => readdirSync(PROTOCOL_V1_TESTDATA).filter((name) => name.endsWith(".json"));
