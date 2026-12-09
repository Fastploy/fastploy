import { privateGatewayUrl } from "./gateway-url.utils";

describe("privateGatewayUrl", () => {
    it("takes a gateway URL only as a private http:// host and port, which the gateway key may be sent to", () => {
        for (const url of ["http://127.0.0.1:3901", "http://127.0.0.1:3901/", "http://fastploy-agent-gateway:3901"]) {
            expect(privateGatewayUrl(url)).toBe(url.replace(/\/$/, ""));
        }
        for (const url of [
            "http://127.0.0.1:3901/elsewhere",
            "http://127.0.0.1:3901?x=1",
            "http://user:pw@127.0.0.1:3901",
            "https://127.0.0.1:3901",
            "http://169.254.169.254",
            "http://gateway.example.com",
            "not a url",
        ]) {
            expect(privateGatewayUrl(url)).toBeUndefined();
        }
    });
});
