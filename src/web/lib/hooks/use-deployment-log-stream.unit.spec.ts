// @vitest-environment jsdom

import { renderHook, waitFor } from "@testing-library/react";
import { MAX_BUILD_LOG_LINES, useDeploymentLogStream } from "./use-deployment-log-stream";

afterEach(() => vi.unstubAllGlobals());

const deploymentId = "11111111-1111-4111-8111-111111111111";
const numbered = (count: number) => Array.from({ length: count }, (_, at) => `line ${at}\n`).join("");
const frame = (text: string) => `data: ${JSON.stringify({ text, offset: text.length })}\n\n`;

it("keeps a long log's newest lines and says it no longer holds all of them", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(frame(numbered(MAX_BUILD_LOG_LINES + 2)))));
    const { result, unmount } = renderHook(() => useDeploymentLogStream(deploymentId));
    await waitFor(() => expect(result.current.log.trimmed).toBe(true));
    expect(result.current.log.lines).toHaveLength(MAX_BUILD_LOG_LINES);
    expect(result.current.log.lines[0]?.message).toBe("line 2");
    unmount();
});

it("says a log within the limit holds every line", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(frame(numbered(3)))));
    const { result, unmount } = renderHook(() => useDeploymentLogStream(deploymentId));
    await waitFor(() => expect(result.current.log.lines).toHaveLength(3));
    expect(result.current.log.trimmed).toBe(false);
    unmount();
});
