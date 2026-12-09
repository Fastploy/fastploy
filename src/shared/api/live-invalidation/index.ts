import type { KeyPrefix } from "../keys";
import type { LiveChange, LiveTopic } from "../live";
import { alert } from "./alert";
import { app } from "./app";
import { backup } from "./backup";
import { build } from "./build";
import type { Change } from "./change";
import { compute } from "./compute";
import { domain } from "./domain";
import { organization } from "./organization";
import { run } from "./run";
import { stack } from "./stack";

/** Exhaustive: a new topic does not compile until it says what it invalidates. */
const INVALIDATION: { [T in LiveTopic]: (change: Change<T>) => KeyPrefix[] } = {
    app,
    build,
    run,
    stack,
    compute,
    backup,
    domain,
    alert,
    organization,
};

export function invalidatedBy(change: LiveChange): KeyPrefix[] {
    return (INVALIDATION[change.topic] as (change: LiveChange) => KeyPrefix[])(change);
}
