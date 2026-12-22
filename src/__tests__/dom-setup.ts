import { configure } from "@testing-library/react";

// Parts of the UI load with a dynamic import, such as the YAML editor and the command palette's entries. On a CI
// runner with six jobs at once and no warm transform cache, that took longer than Testing Library's default second,
// so findBy queries and waitFor wait up to five.
configure({ asyncUtilTimeout: 5_000 });

// jsdom lays nothing out and has no ResizeObserver. This one never reports; a spec about sizes stubs its own.
globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
};
