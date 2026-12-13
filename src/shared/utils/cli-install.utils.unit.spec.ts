import { cliSetupCommands, DEFAULT_ORIGIN } from "./cli-install.utils";

describe("cliSetupCommands", () => {
    it("installs from and logs in to Fastploy's own address with the plain commands", () => {
        expect(cliSetupCommands(DEFAULT_ORIGIN)).toEqual({
            install: "curl -fsSL https://app.fastploy.com/cli/install.sh | sh",
            login: "fastploy login",
        });
    });

    it("names any other Fastploy to the install script and the login", () => {
        expect(cliSetupCommands("https://deploy.example.com")).toEqual({
            install:
                "curl -fsSL https://deploy.example.com/cli/install.sh | FASTPLOY_URL=https://deploy.example.com sh",
            login: "fastploy login --url https://deploy.example.com",
        });
    });
});
