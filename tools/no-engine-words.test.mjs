/**
 * Holds the no-engine-words rule over the repository, and proves the rules of tools/no-engine-words.mjs on fixtures:
 * each banned word fails, and the operator console, "Technical details" and the words that only look alike pass.
 */
import { globSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fastployFileJsonSchema } from "../src/shared/utils/fastploy-file.utils";
import {
    bannedTerms,
    engineFindings,
    engineLines,
    NOT_SCANNED,
    SCANNED,
    scanFile,
    scanLines,
    scanRepository,
} from "./no-engine-words.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("the product's copy", () => {
    it("names no Kubernetes word outside the operator console and Technical details", () => {
        const schema = JSON.stringify(fastployFileJsonSchema("https://app.fastploy.com/schema/v1.json"), null, 2);
        const found = [...scanRepository(), ...scanLines("/schema/v1.json", schema)].map(
            ({ file, line, term, text }) => `${file}:${line} ${term}: ${text}`,
        );
        expect(found).toEqual([]);
    });
});

describe("the engine rule", () => {
    it("finds no engine named in the repository outside its history and the docs still to clean", () => {
        const { refused, cleanDocs } = engineFindings();
        expect(refused.map(({ file, line, text }) => `${file}:${line} ${text}`)).toEqual([]);
        // A doc that is clean leaves DOCS_TO_CLEAN, so nothing can name an engine there again.
        expect(cleanDocs).toEqual([]);
    });

    it.each([
        "runs on k3s",
        "the Kubernetes API",
        "kubectl get pods",
        "the kubelet's backoff",
        "a K8S cluster",
        "Longhorn volumes",
        "Traefik's middleware",
        "cert-manager's solver",
        "the Netmaker network",
        "netclient-linux-amd64",
        "the CloudNativePG image",
        "a CSI driver",
        "kube-config.config",
    ])("refuses %j", (text) => {
        expect(engineLines("file.ts", text)).toHaveLength(1);
    });

    it.each(["physics", "the runtime's backoff", "containerd", "fastploy-proxy", "a Replica"])("allows %j", (text) => {
        expect(engineLines("file.ts", text)).toEqual([]);
    });
});

describe("the word rule", () => {
    it.each([
        ["Kubernetes refused this deployment", "Kubernetes"],
        ["Install the k8s add-on", "Kubernetes"],
        ["The k3s version", "k3s"],
        ["upgrading k3sServer", "k3s"],
        ["Longhorn keeps a replica", "Longhorn"],
        ["checked by each Server's Traefik", "Traefik"],
        ["through a Kubernetes NodePort", "Kubernetes"],
        ["a NodePort service", "NodePort"],
        ["the node port 30080", "NodePort"],
        ["kind: CronJob", "CronJob"],
        ["three CronJobs ran", "CronJob"],
        ["from its pod network", "pod"],
        ["2 Pods are ready", "pod"],
        ["podName", "pod"],
        ["the Environment's namespace", "namespace"],
        ["kubeNamespace", "namespace"],
        ["applies the manifest", "manifest"],
        ["0/3 nodes are available", "node"],
        ["Runs on every node.", "node"],
        ["The Node is NotReady", "node"],
        ["(node) restarted", "node"],
    ])("refuses %j as %s", (text, term) => {
        expect(bannedTerms(text)).toContain(term);
    });

    it("cuts field names at camelCase humps", () => {
        for (const field of ["nodeName", "ComputeNode", "nodes"])
            expect(bannedTerms(field, { fields: true })).toEqual(["node"]);
        expect(bannedTerms("podName", { fields: true })).toEqual(["pod"]);
        expect(bannedTerms("cronJobs", { fields: true })).toEqual([]);
        expect(bannedTerms("nodeName")).toEqual([]);
    });

    it.each([
        "Cron jobs run on a UTC schedule",
        "cronJobs:",
        "listCronJobs",
        "Requires Node.js 22 or later",
        "Install it with nodejs from your package manager",
        "FROM node:22-alpine",
        'import { readFile } from "node:fs/promises"',
        "Delete node_modules and install again",
        "Fastploy runs on Node 26",
        "Use Node v22 or later",
        "fastploy run web -- node scripts/backfill.js --since 2026-09-01",
        "- uses: actions/setup-node@v7",
        "node-version: 22",
        "NODE_ENV: production",
        "/home/node/.n8n",
        "node",
        "appNode",
        "a DOM node, a tree node, a graph node or a canvas node",
        "Every Replica of the App is ready",
        "a podcast, a nodule, a manifesto",
        "The Server lost it before Fastploy saw how it ended",
    ])("allows %j", (text) => {
        expect(bannedTerms(text)).toEqual([]);
    });
});

describe("the scanned text", () => {
    const terms = (file, source) => scanFile(file, source).map(({ term }) => term);

    it("reads strings, template text and JSX text, not comments, identifiers or import paths", () => {
        const source = [
            'import { SizeConverter } from "@/shared/utils/size-converter.utils";',
            "// Kubernetes says pods here, in a comment",
            "const podCount = 1;",
            "export const Leaks = () => (",
            "    <p title={`two nodes left`}>",
            "        Traefik routes it <span>{'to a pod'}</span>",
            "    </p>",
            ");",
        ].join("\n");
        expect(scanFile("src/web/pages/example/example.tsx", source)).toEqual([
            { file: "src/web/pages/example/example.tsx", line: 5, term: "node", text: "two nodes left" },
            {
                file: "src/web/pages/example/example.tsx",
                line: 5,
                term: "Traefik",
                text: "Traefik routes it",
            },
            { file: "src/web/pages/example/example.tsx", line: 6, term: "pod", text: "to a pod" },
        ]);
    });

    it("reads object keys in the contracts and the CLI, where they become fields", () => {
        const source = "export const entry = z.object({ podName: z.string(), replica: z.string() });";
        expect(terms("src/shared/contracts/v1/example.ts", source)).toEqual(["pod"]);
        expect(terms("src/cli/commands/example.ts", source)).toEqual(["pod"]);
        expect(terms("src/web/pages/example/example.ts", source)).toEqual([]);
    });

    it("allows the runtime's words under Technical details", () => {
        const source = [
            "export const Failure = ({ raw }: { raw: string }) => (",
            "    <div>",
            "        <p>The Compute refused this deployment.</p>",
            "        <TechnicalDetails>{`Kubernetes said: ` + raw}</TechnicalDetails>",
            "        <details>",
            "            <summary>Technical details</summary>",
            "            <pre>0/3 nodes are available, pod pending</pre>",
            "        </details>",
            "        <details>",
            "            <summary>More</summary>",
            "            <pre>Traefik</pre>",
            "        </details>",
            "    </div>",
            ");",
        ].join("\n");
        expect(terms("src/web/components/example.tsx", source)).toEqual(["Traefik"]);
        const markdown = [
            "The Compute refused one of the App's settings.",
            "<details><summary>Technical details</summary>",
            "Kubernetes said: admission webhook denied the pod",
            "</details>",
            "Then the namespace leaks.",
        ].join("\n");
        expect(scanFile("public/docs/example.md", markdown)).toEqual([
            { file: "public/docs/example.md", line: 5, term: "namespace", text: "Then the namespace leaks." },
        ]);
    });

    it("leaves the operator console out", () => {
        const operator = (file) => file.startsWith("src/web/pages/operator/");
        expect(globSync(SCANNED, { cwd: ROOT }).some(operator)).toBe(true);
        const scanned = globSync(SCANNED, { cwd: ROOT, exclude: NOT_SCANNED });
        expect(scanned.some(operator)).toBe(false);
        expect(scanned).toEqual(
            expect.arrayContaining([
                "src/web/pages/domains/domain-sheet.tsx",
                "src/cli/skills/fastploy/SKILL.md",
                "src/api/v1/openapi.yaml",
                "public/docs/troubleshooting.md",
            ]),
        );
    });

    it("reads every line of the API document and the JSON Schema, keys included", () => {
        const yaml = [
            "components:",
            "  schemas:",
            "    Run:",
            "      properties:",
            "        podName:",
            "        nodeName:",
        ];
        expect(scanFile("src/api/v1/openapi.yaml", yaml.join("\n"))).toEqual([
            { file: "src/api/v1/openapi.yaml", line: 5, term: "pod", text: "podName:" },
            { file: "src/api/v1/openapi.yaml", line: 6, term: "node", text: "nodeName:" },
        ]);
    });
});
