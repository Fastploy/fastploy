import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Browser, TestInfo } from "@playwright/test";
import { BROWSER_IMAGE, pinnedBrowser } from "./browser-server";
import { ROOT } from "./environment";
import { test as base, expect } from "./fixtures";

/** What the committed baselines were made with, written when they are updated and compared on every other run. */
const BASELINE_METADATA = path.join(ROOT, "e2e/visual.spec.ts-snapshots/baseline.json");
type BaselineMetadata = { image: string; browser: string; userAgent: string };

/**
 * Refuses baselines made in any other browser. An update records the browser it ran in; every other run compares
 * that record with the pinned image and its Chromium, so a baseline made on a laptop's own browser, or left from
 * before a Playwright upgrade, fails instead of being compared.
 */
export async function expectPinnedBaselines(browser: Browser, testInfo: TestInfo) {
    // The browser's own user agent: pages get the one the project's device emulates.
    const session = await browser.newBrowserCDPSession();
    const { userAgent } = await session.send("Browser.getVersion");
    await session.detach();
    const current: BaselineMetadata = { image: BROWSER_IMAGE, browser: browser.version(), userAgent };
    expect(current.userAgent, "The visual tests run only in the pinned Linux image's browser.").toContain(
        "X11; Linux x86_64",
    );
    const updating = testInfo.config.updateSnapshots === "all" || testInfo.config.updateSnapshots === "changed";
    if (updating) {
        await mkdir(path.dirname(BASELINE_METADATA), { recursive: true });
        await writeFile(BASELINE_METADATA, `${JSON.stringify(current, null, 4)}\n`);
        return;
    }
    const recorded = JSON.parse(await readFile(BASELINE_METADATA, "utf8").catch(() => "{}"));
    expect(recorded, "The baselines were made in another browser: update them with yarn e2e:visual:update.").toEqual(
        current,
    );
}

/**
 * The suite's fixtures, with every page opened in the pinned image's browser (e2e/support/browser-server.ts), the one
 * the baselines are made in.
 */
export const visualTest = base.extend({ connectOptions: pinnedBrowser });
