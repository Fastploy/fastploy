import { ServiceException } from "@/shared/model/service.exception.model";
import { recordedErrorMessage } from "./api-response.utils";

// How the API answers errors is in src/api/problem.unit.spec.ts.
describe("api-response.utils", () => {
    it("records an error's own message, and anything else as text", () => {
        expect(recordedErrorMessage(new ServiceException("Start web and try again."))).toBe("Start web and try again.");
        expect(recordedErrorMessage("lost")).toBe("lost");
    });
});
