import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { createTestApi } from "./api-test-client";

/** What a spec's lookup mock answers: `{ status: "success", data }`, or `{ status: "error", message }`. */
type Answer = { status: string; data?: unknown; message?: string } | undefined;
type Lookup = (...args: never[]) => unknown;

/** The image picker's lookups (`use-image-picker.ts`), each answered by a mock called as the picker asks. */
type LookupMocks = {
    choices?: Lookup;
    inspect?: Lookup;
    repositories?: Lookup;
    tags?: Lookup;
};

/** A mock's answer as the API sends it: the data, or a problem carrying the message. */
async function answerOf(result: unknown) {
    const answer = (await result) as Answer;
    return answer?.status === "success" ? answer.data : new ApiProblem(400, { detail: answer?.message });
}

/**
 * Wires the image picker's routes on a test API to mocks called with the image or repository and the chosen
 * connection (null for none), and the connection whose repositories are listed.
 */
export function answerImageLookups(api: ReturnType<typeof createTestApi>, mocks: LookupMocks) {
    const call = (mock: Lookup | undefined, ...args: unknown[]) =>
        answerOf((mock as (...a: unknown[]) => unknown)?.(...args));
    api.answer(appContracts.listRegistryConnectionChoices, () => call(mocks.choices));
    api.answer(appContracts.inspectImage, ({ query }) => call(mocks.inspect, query.image, query.connectionId ?? null));
    api.answer(appContracts.listImageTags, ({ query }) => call(mocks.tags, query.image, query.connectionId ?? null));
    api.answer(appContracts.listRegistryRepositories, ({ query }) => call(mocks.repositories, query.connectionId));
}
