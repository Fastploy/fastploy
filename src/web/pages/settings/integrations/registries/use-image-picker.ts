import { useEffect, useState } from "react";
import type { ApiClient } from "@/shared/api/client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type {
    ImageInspectionModel,
    RegistryConnectionChoice,
} from "@/shared/model/container-registry-connection-edit.model";
import { useApiContext } from "@/web/lib/api/api-provider";

/** What a lookup has for its current key: nothing yet, its value, or why it failed. */
export type Lookup<T> = { loading: boolean; value?: T; error?: string };

const FAILED = "Fastploy could not look this up.";

/**
 * Runs a lookup through the API for the key after a pause, and again whenever the key changes; only the latest
 * key's answer counts. No key, no lookup.
 */
function useLookup<T>(
    key: string | undefined,
    load: (client: ApiClient, key: string) => Promise<T>,
    delayMs: number,
): Lookup<T> {
    const { client } = useApiContext();
    // Holds the latest answer only; the key it answers says whether a lookup for the current key is still running.
    const [answer, setAnswer] = useState<Lookup<T> & { key?: string }>({ loading: false });
    useEffect(() => {
        if (!key) return;
        let current = true;
        const timer = setTimeout(() => {
            load(client, key).then(
                (value) => current && setAnswer({ key, loading: false, value }),
                (error: unknown) =>
                    current &&
                    setAnswer({ key, loading: false, error: (error instanceof ApiProblem && error.detail) || FAILED }),
            );
        }, delayMs);
        return () => {
            current = false;
            clearTimeout(timer);
        };
    }, [key, load, client, delayMs]);
    if (!key) return { loading: false };
    return answer.key === key ? answer : { loading: true };
}

const TYPING_PAUSE_MS = 400;
/** An image and the chosen connection as one key; an image reference never holds a space. */
const lookupKey = (image: string, connectionId: string | null) => `${image} ${connectionId ?? ""}`;
/** The image and the chosen connection, if any, a lookup key holds. */
const imageQuery = (key: string) => {
    const [image = "", connectionId] = key.split(" ");
    return { image, connectionId: connectionId || undefined };
};

const inspect = (client: ApiClient, key: string) => client.call(appContracts.inspectImage, { query: imageQuery(key) });
const tags = (client: ApiClient, key: string) => client.call(appContracts.listImageTags, { query: imageQuery(key) });
const choices = (client: ApiClient) => client.call(appContracts.listRegistryConnectionChoices, {});
const repositories = (client: ApiClient, connectionId: string) =>
    client.call(appContracts.listRegistryRepositories, { query: { connectionId } });

/** Who pulls the image, the ports it exposes, or why a Server could not pull it; checked once typing pauses. */
export function useImageInspection(image: string, connectionId: string | null) {
    const reference = image.trim();
    return useLookup<ImageInspectionModel>(
        reference ? lookupKey(reference, connectionId) : undefined,
        inspect,
        TYPING_PAUSE_MS,
    );
}

/** The Organization's Registry connections, read again whenever `reads` changes, as after one is added. */
export function useRegistryConnectionChoices(reads = 0) {
    return useLookup<RegistryConnectionChoice[]>(`all:${reads}`, choices, 0);
}

/** The images a Registry connection can pull. */
export function useRegistryRepositories(connectionId: string | undefined) {
    return useLookup<string[]>(connectionId, repositories, 0);
}

/** A repository's tags, newest first, read with the chosen connection or the one that would pull it. */
export function useImageTags(repository: string | undefined, connectionId: string | null) {
    return useLookup<string[]>(repository ? lookupKey(repository, connectionId) : undefined, tags, 0);
}
