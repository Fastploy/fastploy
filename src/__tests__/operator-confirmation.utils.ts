import type { OperatorConfirmation } from "@/server/platform/platform-step-up.service";

/** An operator's two-factor confirmation whose `spend` a test can inspect; spending it always succeeds. */
export function testConfirmation(request: OperatorConfirmation["request"] = {}) {
    return { request, spend: vi.fn(async () => {}) } satisfies OperatorConfirmation;
}
