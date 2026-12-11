import { exposedPort, looksLikeWebService } from "./quick-source.utils";

describe("exposedPort", () => {
    it.each([
        ["FROM node:24\nEXPOSE 3000\n", 3000],
        ["FROM node:24\nexpose 8080/tcp 9090\n", 8080],
        ["FROM node:24 AS build\nEXPOSE 9229\nFROM nginx:1.27\nCOPY . /usr/share/nginx/html\n", undefined],
        ["FROM node:24\nEXPOSE $PORT\n", undefined],
        ["FROM coredns/coredns\nEXPOSE 53/udp\n", undefined],
        ["FROM node:24\nEXPOSE 70000\n", undefined],
        ["FROM node:24\nCMD node server.js\n", undefined],
    ])("reads %j as %s", (dockerfile, port) => {
        expect(exposedPort(dockerfile)).toBe(port);
    });
});

describe("looksLikeWebService", () => {
    it.each([
        [[], false],
        [[80], true],
        [[3000, 9229], true],
        [[8123, 9000, 9009], true],
        [[4369, 5671, 5672, 15671, 15672, 25672], true],
        [[6379], false],
        [[5432], false],
        [[3306, 33060], false],
        [[4369, 5671, 5672, 15691, 15692, 25672], false],
    ])("reads an image exposing %j as a web service: %s", (ports, web) => {
        expect(looksLikeWebService(ports)).toBe(web);
    });
});
