import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type TestInfo } from "@playwright/test";

/** WCAG 2.0, 2.1 and 2.2 at levels A and AA. */
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa"];

/**
 * Fails on any violation, so a page that is clean stays clean. The full results are attached to the report, and the
 * failure names each rule with the elements that break it.
 */
export async function expectNoViolations(page: Page, testInfo: TestInfo) {
    // Colour contrast is measured as painted: a panel still fading in would fail it. Spinners never finish, so only
    // animations that end are awaited.
    await page.evaluate(() =>
        Promise.all(
            document
                .getAnimations()
                .filter((animation) => animation.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY)
                .map((animation) => animation.finished.catch(() => undefined)),
        ),
    );
    const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
    await testInfo.attach("axe-results.json", {
        body: JSON.stringify(results.violations, null, 2),
        contentType: "application/json",
    });
    const found = results.violations.map(({ id, help, nodes }) => ({
        id,
        help,
        targets: nodes.map(({ target }) => target.join(" ")),
    }));
    expect(found).toEqual([]);
}
