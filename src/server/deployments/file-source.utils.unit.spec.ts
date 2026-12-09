import { serviceBlock } from "./file-source.utils";

const file = `# comment
version: 1
services:
  web:
    port: 3000
    env:
      A: b
  db: { database: postgres, volume: 20GB }
`;

describe("serviceBlock", () => {
    it("finds a service's line and the keys it sets, in block or flow style", () => {
        expect(serviceBlock(file, "web")).toEqual({ line: 4, keys: ["port", "env"] });
        expect(serviceBlock(file, "db")).toEqual({ line: 8, keys: ["database", "volume"] });
    });

    it("says nothing for a service or a file without one", () => {
        expect(serviceBlock(file, "cache")).toBeUndefined();
        expect(serviceBlock("version: 1\n", "web")).toBeUndefined();
        expect(serviceBlock("services:\n  web:\n", "web")).toEqual({ line: 2, keys: [] });
    });
});
