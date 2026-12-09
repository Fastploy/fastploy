import type { LiveChange, LiveTopic } from "../live";

/** The change of one topic. */
export type Change<T extends LiveTopic> = Extract<LiveChange, { topic: T }>;
