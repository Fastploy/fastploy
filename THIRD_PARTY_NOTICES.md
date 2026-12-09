# Third-party notices

Fastploy uses the open-source software listed below. Each component is the property of its authors and is
distributed under its own license, named here; the full license texts ship with each package (its
`node_modules/<name>/LICENSE` file or its Go module's `LICENSE` file). Components that this repository
contains in source form keep their notices beside them:

- `proxy/`: a fork of kamal-proxy, MIT (`proxy/MIT-LICENSE`, `proxy/NOTICE`).
- `agent/third_party/remotedialer`: rancher/remotedialer, Apache-2.0 (`agent/third_party/remotedialer/LICENSE`).
- `backup-runner/`: code adapted from Databasus, Apache-2.0 (`backup-runner/LICENSE-DATABASUS`,
  `backup-runner/THIRD_PARTY_NOTICES.md`).

The container images and the Server bundle also carry third-party programs that keep their own licenses and
notices inside the image or archive: Node.js, PostgreSQL and the other database engines and their client tools,
containerd and runc. Platform-specific npm packages appear as installed where the audit ran; their builds
for other platforms carry the same license.

## npm packages in the application and the CLI

| Package | Version | License |
| --- | --- | --- |
| `@aws-sdk/checksums` | 3.1002.8 | Apache-2.0 |
| `@aws-sdk/client-s3` | 3.1185.0 | Apache-2.0 |
| `@aws-sdk/client-sts` | 3.1185.0 | Apache-2.0 |
| `@aws-sdk/core` | 3.981.3 | Apache-2.0 |
| `@aws-sdk/credential-provider-env` | 3.972.87 | Apache-2.0 |
| `@aws-sdk/credential-provider-http` | 3.972.90 | Apache-2.0 |
| `@aws-sdk/credential-provider-ini` | 3.973.34 | Apache-2.0 |
| `@aws-sdk/credential-provider-login` | 3.972.95 | Apache-2.0 |
| `@aws-sdk/credential-provider-node` | 3.972.101 | Apache-2.0 |
| `@aws-sdk/credential-provider-process` | 3.972.87 | Apache-2.0 |
| `@aws-sdk/credential-provider-sso` | 3.973.31 | Apache-2.0 |
| `@aws-sdk/credential-provider-web-identity` | 3.972.93 | Apache-2.0 |
| `@aws-sdk/middleware-sdk-s3` | 3.972.93 | Apache-2.0 |
| `@aws-sdk/nested-clients` | 3.998.6 | Apache-2.0 |
| `@aws-sdk/signature-v4-multi-region` | 3.996.53 | Apache-2.0 |
| `@aws-sdk/token-providers` | 3.1185.0 | Apache-2.0 |
| `@aws-sdk/types` | 3.975.2 | Apache-2.0 |
| `@aws-sdk/xml-builder` | 3.972.44 | Apache-2.0 |
| `@aws/lambda-invoke-store` | 0.3.0 | Apache-2.0 |
| `@babel/helper-string-parser` | 7.29.7 | MIT |
| `@babel/helper-validator-identifier` | 7.29.7 | MIT |
| `@babel/parser` | 7.29.9 | MIT |
| `@babel/runtime` | 7.29.15 | MIT |
| `@babel/types` | 7.29.8 | MIT |
| `@better-auth/core` | 1.7.29 | MIT |
| `@better-auth/drizzle-adapter` | 1.7.29 | MIT |
| `@better-auth/kysely-adapter` | 1.7.29 | MIT |
| `@better-auth/memory-adapter` | 1.7.29 | MIT |
| `@better-auth/mongo-adapter` | 1.7.29 | MIT |
| `@better-auth/prisma-adapter` | 1.7.29 | MIT |
| `@better-auth/telemetry` | 1.7.29 | MIT |
| `@better-auth/utils` | 0.5.1 | MIT |
| `@better-fetch/fetch` | 1.3.3 | MIT |
| `@codemirror/autocomplete` | 6.20.3 | MIT |
| `@codemirror/commands` | 6.10.4 | MIT |
| `@codemirror/lang-yaml` | 6.1.3 | MIT |
| `@codemirror/language` | 6.13.1 | MIT |
| `@codemirror/lint` | 6.9.7 | MIT |
| `@codemirror/search` | 6.7.1 | MIT |
| `@codemirror/state` | 6.7.1 | MIT |
| `@codemirror/streamparser` | 6.0.0 | MIT |
| `@codemirror/theme-one-dark` | 6.1.3 | MIT |
| `@codemirror/view` | 6.44.2 | MIT |
| `@corvu/utils` | 0.4.2 | MIT |
| `@electric-sql/pglite` | 0.4.3 | Apache-2.0 |
| `@electric-sql/pglite-socket` | 0.1.3 | Apache-2.0 |
| `@electric-sql/pglite-tools` | 0.3.3 | Apache-2.0 |
| `@esbuild/darwin-arm64` | 0.28.2 | MIT |
| `@exodus/bytes` | 1.16.0 | MIT |
| `@fastify/accept-negotiator` | 2.1.3 | MIT |
| `@fastify/ajv-compiler` | 4.0.8 | MIT |
| `@fastify/deepmerge` | 3.2.4 | MIT |
| `@fastify/error` | 4.3.0 | MIT |
| `@fastify/fast-json-stringify-compiler` | 5.2.0 | MIT |
| `@fastify/forwarded` | 3.1.2 | MIT |
| `@fastify/merge-json-schemas` | 0.2.2 | MIT |
| `@fastify/proxy-addr` | 5.1.3 | MIT |
| `@fastify/send` | 4.2.1 | MIT |
| `@fastify/static` | 11.0.0 | MIT |
| `@floating-ui/core` | 1.8.0 | MIT |
| `@floating-ui/dom` | 1.8.0 | MIT |
| `@floating-ui/react-dom` | 2.1.2 | MIT |
| `@floating-ui/utils` | 0.2.12 | MIT |
| `@fontsource-variable/geist` | 5.3.0 | OFL-1.1 |
| `@fontsource-variable/geist-mono` | 5.3.0 | OFL-1.1 |
| `@hookform/resolvers` | 7.0.12 | MIT |
| `@internationalized/number` | 3.6.9 | Apache-2.0 |
| `@istanbuljs/schema` | 0.1.6 | MIT |
| `@jridgewell/gen-mapping` | 0.3.13 | MIT |
| `@jridgewell/remapping` | 2.3.5 | MIT |
| `@jridgewell/resolve-uri` | 3.1.2 | MIT |
| `@jridgewell/sourcemap-codec` | 1.6.0 | MIT |
| `@jridgewell/trace-mapping` | 0.3.31 | MIT |
| `@kobalte/core` | 0.13.14 | MIT |
| `@kobalte/utils` | 0.9.2 | MIT |
| `@lezer/common` | 1.5.2 | MIT |
| `@lezer/highlight` | 1.2.5 | MIT |
| `@lezer/lr` | 1.4.10 | MIT |
| `@lezer/yaml` | 1.0.4 | MIT |
| `@lukeed/ms` | 2.0.2 | MIT |
| `@marijn/find-cluster-break` | 1.0.3 | MIT |
| `@napi-rs/keyring` | 2.1.2 | MIT |
| `@napi-rs/keyring-darwin-arm64` | 2.1.2 | MIT |
| `@noble/ciphers` | 2.4.0 | MIT |
| `@noble/hashes` | 2.4.0 | MIT |
| `@opentelemetry/api` | 1.9.1 | Apache-2.0 |
| `@oxc-project/types` | 0.160.0 | MIT |
| `@peculiar/asn1-cms` | 2.11.1 | MIT |
| `@peculiar/asn1-csr` | 2.11.1 | MIT |
| `@peculiar/asn1-ecc` | 2.11.1 | MIT |
| `@peculiar/asn1-pfx` | 2.11.1 | MIT |
| `@peculiar/asn1-pkcs8` | 2.11.1 | MIT |
| `@peculiar/asn1-pkcs9` | 2.11.1 | MIT |
| `@peculiar/asn1-rsa` | 2.11.1 | MIT |
| `@peculiar/asn1-schema` | 2.11.1 | MIT |
| `@peculiar/asn1-x509` | 2.11.1 | MIT |
| `@peculiar/asn1-x509-attr` | 2.11.1 | MIT |
| `@peculiar/utils` | 2.0.3 | MIT |
| `@peculiar/x509` | 1.14.3 | MIT |
| `@pinojs/redact` | 0.4.0 | MIT |
| `@polka/url` | 1.0.0-next.29 | MIT |
| `@prisma/adapter-pg` | 7.10.1 | Apache-2.0 |
| `@prisma/client` | 7.10.1 | Apache-2.0 |
| `@prisma/client-runtime-utils` | 7.10.1 | Apache-2.0 |
| `@prisma/config` | 7.10.1 | Apache-2.0 |
| `@prisma/debug` | 7.10.1 | Apache-2.0 |
| `@prisma/debug` | 7.2.0 | Apache-2.0 |
| `@prisma/dev` | 0.24.17 | ISC |
| `@prisma/driver-adapter-utils` | 7.10.1 | Apache-2.0 |
| `@prisma/engines` | 7.10.1 | Apache-2.0 |
| `@prisma/engines-version` | 8.1.0-1.d1b3f377ca835d73fd50954a5e22128b9ebdd6b8 | Apache-2.0 |
| `@prisma/fetch-engine` | 7.10.1 | Apache-2.0 |
| `@prisma/get-platform` | 7.10.1 | Apache-2.0 |
| `@prisma/get-platform` | 7.2.0 | Apache-2.0 |
| `@prisma/query-plan-executor` | 7.2.0 | Apache-2.0 |
| `@prisma/streams-local` | 0.1.11 | Apache-2.0 |
| `@prisma/studio-core` | 0.33.0 | Apache-2.0 |
| `@radix-ui/env-check` | 0.0.2 | MIT |
| `@radix-ui/number` | 1.1.4 | MIT |
| `@radix-ui/primitive` | 1.1.3 | MIT |
| `@radix-ui/primitive` | 1.2.1 | MIT |
| `@radix-ui/react-arrow` | 1.1.18 | MIT |
| `@radix-ui/react-checkbox` | 1.4.2 | MIT |
| `@radix-ui/react-collapsible` | 1.2.2 | MIT |
| `@radix-ui/react-collection` | 1.2.1 | MIT |
| `@radix-ui/react-compose-refs` | 1.1.2 | MIT |
| `@radix-ui/react-compose-refs` | 1.1.6 | MIT |
| `@radix-ui/react-context` | 1.3.1 | MIT |
| `@radix-ui/react-dialog` | 1.3.2 | MIT |
| `@radix-ui/react-direction` | 1.2.1 | MIT |
| `@radix-ui/react-dismissable-layer` | 1.2.2 | MIT |
| `@radix-ui/react-dropdown-menu` | 2.2.2 | MIT |
| `@radix-ui/react-focus-guards` | 1.2.1 | MIT |
| `@radix-ui/react-focus-scope` | 1.3.2 | MIT |
| `@radix-ui/react-id` | 1.1.5 | MIT |
| `@radix-ui/react-label` | 2.1.18 | MIT |
| `@radix-ui/react-menu` | 2.2.2 | MIT |
| `@radix-ui/react-popover` | 1.3.2 | MIT |
| `@radix-ui/react-popper` | 1.4.1 | MIT |
| `@radix-ui/react-portal` | 1.2.1 | MIT |
| `@radix-ui/react-presence` | 1.1.12 | MIT |
| `@radix-ui/react-primitive` | 2.1.3 | MIT |
| `@radix-ui/react-primitive` | 2.2.1 | MIT |
| `@radix-ui/react-progress` | 1.2.2 | MIT |
| `@radix-ui/react-roving-focus` | 1.2.2 | MIT |
| `@radix-ui/react-scroll-area` | 1.4.1 | MIT |
| `@radix-ui/react-select` | 2.4.2 | MIT |
| `@radix-ui/react-slot` | 1.2.3 | MIT |
| `@radix-ui/react-slot` | 1.5.1 | MIT |
| `@radix-ui/react-switch` | 1.4.2 | MIT |
| `@radix-ui/react-tabs` | 1.2.2 | MIT |
| `@radix-ui/react-toggle` | 1.1.10 | MIT |
| `@radix-ui/react-tooltip` | 1.4.2 | MIT |
| `@radix-ui/react-use-callback-ref` | 1.1.6 | MIT |
| `@radix-ui/react-use-controllable-state` | 1.2.2 | MIT |
| `@radix-ui/react-use-controllable-state` | 1.3.1 | MIT |
| `@radix-ui/react-use-effect-event` | 0.0.2 | MIT |
| `@radix-ui/react-use-effect-event` | 0.0.6 | MIT |
| `@radix-ui/react-use-is-hydrated` | 0.1.4 | MIT |
| `@radix-ui/react-use-layout-effect` | 1.1.1 | MIT |
| `@radix-ui/react-use-layout-effect` | 1.1.5 | MIT |
| `@radix-ui/react-use-rect` | 1.1.5 | MIT |
| `@radix-ui/react-use-size` | 1.1.6 | MIT |
| `@radix-ui/react-visually-hidden` | 1.2.14 | MIT |
| `@radix-ui/rect` | 1.1.4 | MIT |
| `@reduxjs/toolkit` | 2.12.0 | MIT |
| `@rolldown/binding-darwin-arm64` | 1.3.4 | MIT |
| `@rolldown/pluginutils` | 1.1.1 | MIT |
| `@smithy/core` | 3.42.0 | Apache-2.0 |
| `@smithy/credential-provider-imds` | 4.6.0 | Apache-2.0 |
| `@smithy/fetch-http-handler` | 5.8.1 | Apache-2.0 |
| `@smithy/node-http-handler` | 4.14.2 | Apache-2.0 |
| `@smithy/signature-v4` | 5.7.6 | Apache-2.0 |
| `@smithy/types` | 4.21.0 | Apache-2.0 |
| `@socket.io/component-emitter` | 3.1.2 | MIT |
| `@solid-primitives/event-listener` | 2.4.6 | MIT |
| `@solid-primitives/keyed` | 1.5.3 | MIT |
| `@solid-primitives/map` | 0.4.13 | MIT |
| `@solid-primitives/media` | 2.3.6 | MIT |
| `@solid-primitives/props` | 3.2.4 | MIT |
| `@solid-primitives/refs` | 1.1.4 | MIT |
| `@solid-primitives/resize-observer` | 2.2.0 | MIT |
| `@solid-primitives/rootless` | 1.5.4 | MIT |
| `@solid-primitives/static-store` | 0.1.4 | MIT |
| `@solid-primitives/storage` | 1.3.11 | MIT |
| `@solid-primitives/transition-group` | 1.1.2 | MIT |
| `@solid-primitives/trigger` | 1.2.4 | MIT |
| `@solid-primitives/utils` | 6.4.1 | MIT |
| `@standard-schema/spec` | 1.1.0 | MIT |
| `@standard-schema/utils` | 0.3.0 | MIT |
| `@swc/helpers` | 0.5.24 | Apache-2.0 |
| `@tabler/icons` | 3.55.0 | MIT |
| `@tabler/icons-react` | 3.55.0 | MIT |
| `@tanstack/history` | 1.162.5 | MIT |
| `@tanstack/match-sorter-utils` | 9.2.6 | MIT |
| `@tanstack/query-core` | 5.108.5 | MIT |
| `@tanstack/query-devtools` | 5.108.5 | MIT |
| `@tanstack/react-query` | 5.108.5 | MIT |
| `@tanstack/react-query-devtools` | 5.108.5 | MIT |
| `@tanstack/react-router` | 1.171.0 | MIT |
| `@tanstack/react-store` | 0.11.2 | MIT |
| `@tanstack/react-table` | 9.3.1 | MIT |
| `@tanstack/router-core` | 1.172.0 | MIT |
| `@tanstack/solid-virtual` | 3.13.53 | MIT |
| `@tanstack/store` | 0.11.2 | MIT |
| `@tanstack/table-core` | 9.3.1 | MIT |
| `@tanstack/virtual-core` | 3.19.11 | MIT |
| `@types/chai` | 5.2.3 | MIT |
| `@types/cors` | 2.8.19 | MIT |
| `@types/d3-array` | 3.0.3 | MIT |
| `@types/d3-array` | 3.2.1 | MIT |
| `@types/d3-color` | 3.1.0 | MIT |
| `@types/d3-color` | 3.1.3 | MIT |
| `@types/d3-delaunay` | 6.0.1 | MIT |
| `@types/d3-drag` | 3.0.7 | MIT |
| `@types/d3-ease` | 3.0.2 | MIT |
| `@types/d3-format` | 3.0.1 | MIT |
| `@types/d3-geo` | 3.1.0 | MIT |
| `@types/d3-interpolate` | 3.0.1 | MIT |
| `@types/d3-interpolate` | 3.0.4 | MIT |
| `@types/d3-path` | 3.1.1 | MIT |
| `@types/d3-scale` | 4.0.2 | MIT |
| `@types/d3-scale` | 4.0.8 | MIT |
| `@types/d3-selection` | 3.0.12 | MIT |
| `@types/d3-shape` | 3.1.7 | MIT |
| `@types/d3-time` | 3.0.0 | MIT |
| `@types/d3-time` | 3.0.4 | MIT |
| `@types/d3-time-format` | 2.1.0 | MIT |
| `@types/d3-timer` | 3.0.2 | MIT |
| `@types/d3-transition` | 3.0.9 | MIT |
| `@types/d3-zoom` | 3.0.8 | MIT |
| `@types/deep-eql` | 4.0.2 | MIT |
| `@types/estree` | 1.0.9 | MIT |
| `@types/geojson` | 7946.0.16 | MIT |
| `@types/lodash` | 4.17.24 | MIT |
| `@types/node` | 26.6.11 | MIT |
| `@types/pg` | 8.23.1 | MIT |
| `@types/react` | 19.3.3 | MIT |
| `@types/react-dom` | 19.3.0 | MIT |
| `@types/use-sync-external-store` | 0.0.6 | MIT |
| `@types/ws` | 8.18.2 | MIT |
| `@typescript/typescript-darwin-arm64` | 7.0.2 | Apache-2.0 |
| `@uiw/codemirror-extensions-basic-setup` | 4.25.14 | MIT |
| `@uiw/react-codemirror` | 4.25.14 | MIT |
| `@visx/curve` | 4.0.1-alpha.0 | MIT |
| `@visx/event` | 4.0.1-alpha.0 | MIT |
| `@visx/grid` | 4.0.1-alpha.0 | MIT |
| `@visx/group` | 4.0.1-alpha.0 | MIT |
| `@visx/point` | 4.0.1-alpha.0 | MIT |
| `@visx/responsive` | 4.0.1-alpha.0 | MIT |
| `@visx/scale` | 4.0.1-alpha.0 | MIT |
| `@visx/shape` | 4.0.1-alpha.0 | MIT |
| `@visx/vendor` | 4.0.0-alpha.0 | MIT and ISC |
| `@vitest/coverage-istanbul` | 5.1.2 | MIT |
| `@vitest/istanbul-lib-coverage` | 2.1.1 | MIT |
| `@vitest/istanbul-lib-instrument` | 2.1.1 | MIT |
| `@vitest/istanbul-lib-report` | 2.1.1 | MIT |
| `@vitest/istanbul-lib-source-maps` | 2.1.1 | MIT |
| `@vitest/mocker` | 5.1.2 | MIT |
| `@vitest/pretty-format` | 5.1.2 | MIT |
| `@vitest/spy` | 5.1.2 | MIT |
| `@vitest/ui` | 5.1.2 | MIT |
| `@vitest/utils` | 5.1.2 | MIT |
| `@xterm/addon-fit` | 0.11.0 | MIT |
| `@xterm/xterm` | 6.0.0 | MIT |
| `@xyflow/react` | 13.0.3 | MIT |
| `@xyflow/system` | 1.0.1 | MIT |
| `abstract-logging` | 2.0.1 | MIT |
| `accepts` | 1.3.8 | MIT |
| `acme-client` | 5.4.0 | MIT |
| `agent-base` | 6.0.2 | MIT |
| `ajv` | 8.20.0 | MIT |
| `ajv-formats` | 3.0.1 | MIT |
| `ansi-regex` | 5.0.1 | MIT |
| `ansi-styles` | 4.3.0 | MIT |
| `asn1js` | 3.1.0 | BSD-3-Clause |
| `assertion-error` | 2.0.1 | MIT |
| `async-function` | 1.0.0 | MIT |
| `async-generator-function` | 1.0.0 | MIT |
| `asynckit` | 0.4.0 | MIT |
| `atomic-sleep` | 1.0.0 | MIT |
| `avvio` | 9.3.1 | MIT |
| `aws-ssl-profiles` | 1.1.2 | MIT |
| `axios` | 1.22.0 | MIT |
| `balanced-match` | 4.0.4 | MIT |
| `bcp-47` | 2.1.2 | MIT |
| `bcp-47-match` | 2.0.3 | MIT |
| `bcrypt` | 6.0.0 | MIT |
| `better-auth` | 1.7.29 | MIT |
| `better-call` | 1.4.6 | MIT |
| `better-result` | 2.9.2 | MIT |
| `bowser` | 2.11.0 | MIT |
| `brace-expansion` | 5.0.13 | MIT |
| `bufferutil` | 4.2.0 | MIT |
| `c12` | 3.3.4 | MIT |
| `call-bind-apply-helpers` | 1.0.2 | MIT |
| `camelcase` | 5.3.1 | MIT |
| `chai` | 6.3.0 | MIT |
| `chokidar` | 5.0.0 | MIT |
| `class-variance-authority` | 0.7.1 | Apache-2.0 |
| `classcat` | 5.0.5 | MIT |
| `classnames` | 2.5.1 | MIT |
| `cliui` | 6.0.0 | ISC |
| `clsx` | 2.1.1 | MIT |
| `cmdk` | 1.1.1 | MIT |
| `codemirror` | 6.0.2 | MIT |
| `color-convert` | 2.0.1 | MIT |
| `color-name` | 1.1.4 | MIT |
| `combined-stream` | 1.0.8 | MIT |
| `confbox` | 0.2.4 | MIT |
| `content-disposition` | 3.1.0 | MIT |
| `convert-source-map` | 2.0.0 | MIT |
| `cookie` | 0.7.2 | MIT |
| `cookie` | 2.0.2 | MIT |
| `cookie-es` | 3.1.1 | MIT |
| `copy-anything` | 4.1.5 | MIT |
| `cors` | 2.8.6 | MIT |
| `crelt` | 1.0.7 | MIT |
| `cron-parser` | 4.9.0 | MIT |
| `cron-parser` | 5.10.7 | MIT |
| `cross-spawn` | 7.1.2 | MIT |
| `csstype` | 3.2.4 | MIT |
| `d3-array` | 3.2.1 | ISC |
| `d3-array` | 3.2.4 | ISC |
| `d3-color` | 3.1.0 | ISC |
| `d3-delaunay` | 6.0.2 | ISC |
| `d3-dispatch` | 3.0.1 | ISC |
| `d3-drag` | 3.0.0 | ISC |
| `d3-ease` | 3.0.1 | BSD-3-Clause |
| `d3-format` | 3.1.0 | ISC |
| `d3-geo` | 3.1.0 | ISC |
| `d3-interpolate` | 3.0.1 | ISC |
| `d3-path` | 3.1.0 | ISC |
| `d3-scale` | 4.0.2 | ISC |
| `d3-selection` | 3.0.0 | ISC |
| `d3-shape` | 3.2.0 | ISC |
| `d3-time` | 3.1.0 | ISC |
| `d3-time-format` | 4.1.0 | ISC |
| `d3-timer` | 3.0.1 | ISC |
| `d3-transition` | 3.0.1 | ISC |
| `d3-zoom` | 3.0.0 | ISC |
| `data-urls` | 8.0.0 | MIT |
| `debug` | 4.3.7 | MIT |
| `debug` | 4.4.3 | MIT |
| `decamelize` | 1.2.0 | MIT |
| `decimal.js` | 10.6.0 | MIT |
| `decimal.js-light` | 2.5.1 | MIT |
| `deepmerge-ts` | 8.0.2 | BSD-3-Clause |
| `defu` | 6.1.7 | MIT |
| `delaunator` | 5.1.0 | ISC |
| `delayed-stream` | 1.0.0 | MIT |
| `depd` | 2.0.0 | MIT |
| `dequal` | 2.0.3 | MIT |
| `destr` | 2.0.5 | MIT |
| `detect-libc` | 2.1.2 | Apache-2.0 |
| `detect-node-es` | 1.1.0 | MIT |
| `dijkstrajs` | 1.0.3 | MIT |
| `dotenv` | 17.4.2 | BSD-2-Clause |
| `dunder-proto` | 1.0.1 | MIT |
| `effect` | 3.22.5 | MIT |
| `elkjs` | 0.11.1 | EPL-2.0 |
| `emoji-regex` | 8.0.0 | MIT |
| `empathic` | 2.0.0 | MIT |
| `engine.io` | 6.6.12 | MIT |
| `engine.io-client` | 6.6.2 | MIT |
| `engine.io-parser` | 5.2.3 | MIT |
| `entities` | 9.0.0 | BSD-2-Clause |
| `env-paths` | 3.0.0 | MIT |
| `es-define-property` | 1.0.1 | MIT |
| `es-errors` | 1.3.0 | MIT |
| `es-module-lexer` | 2.3.2 | MIT |
| `es-object-atoms` | 1.1.2 | MIT |
| `es-set-tostringtag` | 2.1.0 | MIT |
| `es-toolkit` | 1.49.0 | MIT |
| `esbuild` | 0.28.2 | MIT |
| `escape-html` | 1.0.3 | MIT |
| `estree-walker` | 3.0.3 | MIT |
| `eventemitter3` | 5.0.4 | MIT |
| `expect-type` | 1.4.0 | Apache-2.0 |
| `exsolve` | 1.1.0 | MIT |
| `fast-check` | 3.23.2 | MIT |
| `fast-decode-uri-component` | 1.0.1 | MIT |
| `fast-deep-equal` | 3.1.3 | MIT |
| `fast-json-stringify` | 7.3.12 | MIT |
| `fast-querystring` | 1.1.2 | MIT |
| `fast-uri` | 3.1.9 | BSD-3-Clause |
| `fastify` | 5.12.8 | MIT |
| `fastify-plugin` | 6.0.1 | MIT |
| `fastq` | 1.20.3 | ISC |
| `fdir` | 6.5.0 | MIT |
| `fflate` | 0.8.3 | MIT |
| `find-my-way` | 9.10.2 | MIT |
| `find-up` | 4.1.0 | MIT |
| `flag-icons` | 7.6.0 | MIT |
| `flatted` | 3.4.4 | ISC |
| `follow-redirects` | 1.16.3 | MIT |
| `foreground-child` | 3.3.1 | ISC |
| `form-data` | 4.0.6 | MIT |
| `fsevents` | 2.3.3 | MIT |
| `function-bind` | 1.1.2 | MIT |
| `generate-function` | 2.3.1 | MIT |
| `generator-function` | 2.0.1 | MIT |
| `get-caller-file` | 2.0.5 | ISC |
| `get-intrinsic` | 1.3.1 | MIT |
| `get-nonce` | 1.0.1 | MIT |
| `get-port-please` | 3.2.0 | MIT |
| `get-proto` | 1.0.1 | MIT |
| `giget` | 3.3.0 | MIT |
| `glob` | 13.0.7 | BlueOak-1.0.0 |
| `gopd` | 1.2.0 | MIT |
| `graceful-fs` | 4.2.11 | ISC |
| `grammex` | 3.1.13 | MIT |
| `graphmatch` | 1.1.1 | MIT |
| `has-symbols` | 1.1.0 | MIT |
| `has-tostringtag` | 1.0.2 | MIT |
| `hasown` | 2.0.4 | MIT |
| `html-encoding-sniffer` | 7.0.0 | MIT |
| `http-errors` | 2.0.1 | MIT |
| `https-proxy-agent` | 5.0.1 | MIT |
| `iconv-lite` | 0.7.3 | MIT |
| `immer` | 11.1.11 | MIT |
| `inherits` | 2.0.4 | ISC |
| `internmap` | 2.0.3 | ISC |
| `ipaddr.js` | 2.5.0 | MIT |
| `is-alphabetical` | 2.0.1 | MIT |
| `is-alphanumerical` | 2.0.1 | MIT |
| `is-decimal` | 2.0.1 | MIT |
| `is-fullwidth-code-point` | 3.0.0 | MIT |
| `is-potential-custom-element-name` | 1.0.1 | MIT |
| `is-property` | 1.0.2 | MIT |
| `isbot` | 5.2.5 | Unlicense |
| `isexe` | 2.0.0 | ISC |
| `jiti` | 2.7.0 | MIT |
| `jose` | 6.2.12 | MIT |
| `jsdom` | 31.0.1 | MIT |
| `json-schema-ref-resolver` | 3.0.1 | MIT |
| `json-schema-traverse` | 1.0.0 | MIT |
| `kysely` | 0.29.3 | MIT |
| `light-my-request` | 6.8.1 | BSD-3-Clause |
| `lightningcss` | 1.33.0 | MPL-2.0 |
| `lightningcss-darwin-arm64` | 1.33.0 | MPL-2.0 |
| `locate-path` | 5.0.0 | MIT |
| `lodash` | 4.18.1 | MIT |
| `long` | 5.3.2 | Apache-2.0 |
| `long-timeout` | 0.1.1 | MIT |
| `lru-cache` | 11.5.3 | BlueOak-1.0.0 |
| `lru.min` | 1.1.5 | MIT |
| `luxon` | 3.7.2 | MIT |
| `magic-string` | 1.4.5 | MIT |
| `magicast` | 0.5.5 | MIT |
| `marked` | 18.4.0 | MIT |
| `math-intrinsics` | 1.1.0 | MIT |
| `mime` | 3.0.0 | MIT |
| `mime-db` | 1.52.0 | MIT |
| `mime-types` | 2.1.35 | MIT |
| `minimatch` | 10.2.5 | BlueOak-1.0.0 |
| `minipass` | 7.1.3 | BlueOak-1.0.0 |
| `mrmime` | 2.0.1 | MIT |
| `ms` | 2.1.3 | MIT |
| `mysql2` | 3.26.1 | MIT |
| `nanoid` | 3.3.20 | MIT |
| `nanostores` | 1.5.3 | MIT |
| `negotiator` | 0.6.3 | MIT |
| `node-addon-api` | 8.9.0 | MIT |
| `node-forge` | 1.4.4 | (BSD-3-Clause OR GPL-2.0) |
| `node-gyp-build` | 4.8.4 | MIT |
| `node-schedule` | 2.1.2 | MIT |
| `nodemailer` | 10.6.3 | MIT-0 |
| `object-assign` | 4.1.1 | MIT |
| `obug` | 3.0.0 | MIT |
| `ohash` | 2.0.11 | MIT |
| `on-exit-leak-free` | 2.1.2 | MIT |
| `p-limit` | 2.3.0 | MIT |
| `p-locate` | 4.1.0 | MIT |
| `p-try` | 2.2.0 | MIT |
| `parse5` | 8.1.1 | MIT |
| `parse5-parser-stream` | 8.1.1 | MIT |
| `path-exists` | 4.0.0 | MIT |
| `path-key` | 3.1.1 | MIT |
| `path-scurry` | 2.0.2 | BlueOak-1.0.0 |
| `pathe` | 2.0.3 | MIT |
| `perfect-debounce` | 2.1.0 | MIT |
| `pg` | 8.23.1 | MIT |
| `pg-cloudflare` | 1.4.1 | MIT |
| `pg-connection-string` | 2.14.1 | MIT |
| `pg-int8` | 1.0.1 | ISC |
| `pg-pool` | 3.14.0 | MIT |
| `pg-protocol` | 1.16.1 | MIT |
| `pg-types` | 2.2.0 | MIT |
| `pgpass` | 1.0.5 | MIT |
| `picocolors` | 1.1.1 | ISC |
| `picomatch` | 4.0.7 | MIT |
| `pino` | 10.4.0 | MIT |
| `pino-abstract-transport` | 3.0.0 | MIT |
| `pino-std-serializers` | 7.1.0 | MIT |
| `pkg-types` | 2.3.0 | MIT |
| `pngjs` | 5.0.0 | MIT |
| `postcss` | 8.5.34 | MIT |
| `postgres` | 3.4.7 | Unlicense |
| `postgres-array` | 2.0.0 | MIT |
| `postgres-array` | 3.0.4 | MIT |
| `postgres-bytea` | 1.0.1 | MIT |
| `postgres-date` | 1.0.7 | MIT |
| `postgres-interval` | 1.2.0 | MIT |
| `prisma` | 7.10.1 | Apache-2.0 |
| `process-warning` | 5.1.1 | MIT |
| `proper-lockfile` | 4.1.2 | MIT |
| `punycode` | 2.3.1 | MIT |
| `pure-rand` | 6.1.0 | MIT |
| `pvtsutils` | 1.3.6 | MIT |
| `pvutils` | 1.2.0 | MIT |
| `qrcode` | 1.5.4 | MIT |
| `quick-format-unescaped` | 4.0.4 | MIT |
| `rc9` | 3.0.1 | MIT |
| `react` | 19.3.1 | MIT |
| `react-compiler-runtime` | 1.0.0 | MIT |
| `react-dom` | 19.3.1 | MIT |
| `react-hook-form` | 7.93.0 | MIT |
| `react-is` | 19.3.1 | MIT |
| `react-redux` | 9.3.0 | MIT |
| `react-remove-scroll` | 2.7.2 | MIT |
| `react-remove-scroll-bar` | 2.3.8 | MIT |
| `react-style-singleton` | 2.2.3 | MIT |
| `readdirp` | 5.0.0 | MIT |
| `real-require` | 1.0.0 | MIT |
| `recharts` | 3.11.3 | MIT |
| `redux` | 5.0.1 | MIT |
| `redux-thunk` | 3.1.0 | MIT |
| `reflect-metadata` | 0.2.2 | Apache-2.0 |
| `remeda` | 2.33.4 | MIT |
| `remove-accents` | 0.5.0 | MIT |
| `require-directory` | 2.1.1 | MIT |
| `require-from-string` | 2.0.2 | MIT |
| `require-main-filename` | 2.0.0 | ISC |
| `reselect` | 5.2.0 | MIT |
| `ret` | 0.5.0 | MIT |
| `retry` | 0.12.0 | MIT |
| `reusify` | 1.0.4 | MIT |
| `rfdc` | 1.4.1 | MIT |
| `robust-predicates` | 3.0.3 | Unlicense |
| `rolldown` | 1.3.4 | MIT |
| `rou3` | 0.9.2 | MIT |
| `safe-regex2` | 5.1.1 | MIT |
| `safe-stable-stringify` | 2.5.0 | MIT |
| `safer-buffer` | 2.1.2 | MIT |
| `saxes` | 6.0.0 | ISC |
| `scheduler` | 0.28.0 | MIT |
| `secure-json-parse` | 4.1.1 | BSD-3-Clause |
| `semver` | 7.8.6 | ISC |
| `seroval` | 1.6.12 | MIT |
| `seroval` | 1.8.5 | MIT |
| `seroval-plugins` | 1.6.12 | MIT |
| `seroval-plugins` | 1.8.1 | MIT |
| `set-blocking` | 2.0.0 | ISC |
| `set-cookie-parser` | 3.2.3 | MIT |
| `setprototypeof` | 1.2.0 | ISC |
| `shebang-command` | 2.0.0 | MIT |
| `shebang-regex` | 3.0.0 | MIT |
| `signal-exit` | 3.0.7 | ISC |
| `signal-exit` | 4.1.0 | ISC |
| `sirv` | 3.0.2 | MIT |
| `socket.io` | 4.8.4 | MIT |
| `socket.io-adapter` | 2.5.5 | MIT |
| `socket.io-client` | 4.8.4 | MIT |
| `socket.io-parser` | 4.2.7 | MIT |
| `solid-js` | 1.9.20 | MIT |
| `solid-presence` | 0.2.0 | MIT |
| `solid-prevent-scroll` | 0.1.11 | MIT |
| `solid-transition-group` | 0.2.3 | MIT |
| `sonic-boom` | 4.2.1 | MIT |
| `sonner` | 2.0.8 | MIT |
| `sorted-array-functions` | 1.3.0 | MIT |
| `source-map-js` | 1.3.0 | BSD-3-Clause |
| `split2` | 4.2.0 | ISC |
| `sql-escaper` | 1.10.3 | MIT |
| `statuses` | 2.0.2 | MIT |
| `std-env` | 3.10.0 | MIT |
| `std-env` | 4.3.0 | MIT |
| `string-width` | 4.2.3 | MIT |
| `strip-ansi` | 6.0.1 | MIT |
| `style-mod` | 4.1.3 | MIT |
| `superjson` | 2.2.7 | MIT |
| `tailwind-merge` | 3.7.3 | MIT |
| `tailwindcss` | 4.3.5 | MIT |
| `tailwindcss-animate` | 1.0.7 | MIT |
| `tar` | 8.1.3 | BlueOak-1.0.0 |
| `thread-stream` | 4.2.1 | MIT |
| `tiny-invariant` | 1.3.3 | MIT |
| `tinybench` | 6.2.4 | MIT |
| `tinyexec` | 1.3.1 | MIT |
| `tinyglobby` | 0.2.17 | MIT |
| `tinyrainbow` | 3.2.0 | MIT |
| `tldts` | 7.6.5 | MIT |
| `tldts-core` | 7.6.5 | MIT |
| `toad-cache` | 3.7.4 | MIT |
| `toidentifier` | 1.0.1 | MIT |
| `totalist` | 3.0.1 | MIT |
| `tough-cookie` | 6.0.2 | BSD-3-Clause |
| `tr46` | 7.0.0 | MIT |
| `tslib` | 1.14.1 | 0BSD |
| `tslib` | 2.8.1 | 0BSD |
| `tsx` | 4.23.15 | MIT |
| `tsyringe` | 4.10.0 | MIT |
| `typescript` | 7.0.2 | Apache-2.0 |
| `undici` | 8.14.1 | MIT |
| `undici-types` | 8.9.0 | MIT |
| `use-callback-ref` | 1.3.3 | MIT |
| `use-sidecar` | 1.1.3 | MIT |
| `use-sync-external-store` | 1.6.0 | MIT |
| `valibot` | 1.4.2 | MIT |
| `vary` | 1.1.2 | MIT |
| `victory-vendor` | 38.1.1 | MIT AND ISC AND BSD-3-Clause |
| `vite` | 8.4.1 | MIT |
| `vitest` | 5.1.2 | MIT |
| `w3c-keyname` | 2.2.8 | MIT |
| `w3c-xmlserializer` | 6.0.0 | MIT |
| `webidl-conversions` | 8.0.1 | BSD-2-Clause |
| `whatwg-mimetype` | 5.0.0 | MIT |
| `whatwg-url` | 17.3.0 | MIT |
| `which` | 2.0.2 | ISC |
| `which-module` | 2.0.1 | ISC |
| `why-is-node-running` | 3.2.1 | MIT |
| `wrap-ansi` | 6.2.0 | MIT |
| `ws` | 8.23.0 | MIT |
| `ws` | 8.23.1 | MIT |
| `xml-name-validator` | 5.0.0 | Apache-2.0 |
| `xmlchars` | 2.2.0 | MIT |
| `xmlhttprequest-ssl` | 2.1.2 | MIT |
| `xtend` | 4.0.2 | MIT |
| `y18n` | 4.0.3 | ISC |
| `yaml` | 2.9.1 | ISC |
| `yargs` | 15.4.1 | MIT |
| `yargs-parser` | 18.1.3 | ISC |
| `zeptomatch` | 2.1.0 | MIT |
| `zod` | 4.6.7 | MIT |
| `zustand` | 5.1.0 | MIT |

## Go modules in the Agent, the backup runner and the proxy

| Module | License |
| --- | --- |
| `filippo.io/age` | BSD-3-Clause |
| `filippo.io/hpke` | BSD-3-Clause |
| `github.com/beorn7/perks/quantile` | MIT |
| `github.com/cespare/xxhash/v2` | MIT |
| `github.com/containerd/containerd/api` | Apache-2.0 |
| `github.com/containerd/containerd/v2` | Apache-2.0 |
| `github.com/containerd/continuity` | Apache-2.0 |
| `github.com/containerd/errdefs` | Apache-2.0 |
| `github.com/containerd/errdefs/pkg` | Apache-2.0 |
| `github.com/containerd/fifo` | Apache-2.0 |
| `github.com/containerd/log` | Apache-2.0 |
| `github.com/containerd/log/otel` | Apache-2.0 |
| `github.com/containerd/platforms` | Apache-2.0 |
| `github.com/containerd/plugin` | Apache-2.0 |
| `github.com/containerd/ttrpc` | Apache-2.0 |
| `github.com/containerd/typeurl/v2` | Apache-2.0 |
| `github.com/distribution/reference` | Apache-2.0 |
| `github.com/dustin/go-humanize` | MIT |
| `github.com/felixge/httpsnoop` | MIT |
| `github.com/florianl/go-nflog/v2` | MIT |
| `github.com/go-logr/logr` | Apache-2.0 |
| `github.com/go-logr/stdr` | Apache-2.0 |
| `github.com/google/uuid` | BSD-3-Clause |
| `github.com/gorilla/websocket` | BSD-2-Clause |
| `github.com/klauspost/compress` | MIT |
| `github.com/klauspost/compress` | Apache-2.0 |
| `github.com/klauspost/compress` | BSD-3-Clause |
| `github.com/klauspost/compress/internal/snapref` | BSD-3-Clause |
| `github.com/klauspost/compress/s2` | BSD-3-Clause |
| `github.com/klauspost/compress/zstd/internal/xxhash` | MIT |
| `github.com/klauspost/cpuid/v2` | MIT |
| `github.com/klauspost/crc32` | BSD-3-Clause |
| `github.com/mdlayher/genetlink` | MIT |
| `github.com/mdlayher/netlink` | MIT |
| `github.com/mdlayher/socket` | MIT |
| `github.com/miekg/dns` | BSD-3-Clause |
| `github.com/minio/crc64nvme` | Apache-2.0 |
| `github.com/minio/md5-simd` | Apache-2.0 |
| `github.com/minio/minio-go/v7` | Apache-2.0 |
| `github.com/moby/locker` | Apache-2.0 |
| `github.com/moby/sys/mountinfo` | Apache-2.0 |
| `github.com/moby/sys/signal` | Apache-2.0 |
| `github.com/moby/sys/user` | Apache-2.0 |
| `github.com/moby/sys/userns` | Apache-2.0 |
| `github.com/munnerz/goautoneg` | BSD-3-Clause |
| `github.com/opencontainers/go-digest` | Apache-2.0 |
| `github.com/opencontainers/image-spec` | Apache-2.0 |
| `github.com/opencontainers/runtime-spec/specs-go` | Apache-2.0 |
| `github.com/pandatix/go-abnf` | MIT |
| `github.com/philhofer/fwd` | MIT |
| `github.com/pkg/errors` | BSD-2-Clause |
| `github.com/prometheus/client_golang/internal/github.com/golang/gddo/httputil` | BSD-3-Clause |
| `github.com/prometheus/client_golang/prometheus` | Apache-2.0 |
| `github.com/prometheus/client_model/go` | Apache-2.0 |
| `github.com/prometheus/common` | Apache-2.0 |
| `github.com/prometheus/procfs` | Apache-2.0 |
| `github.com/rancher/remotedialer` | Apache-2.0 |
| `github.com/rs/xid` | MIT |
| `github.com/sirupsen/logrus` | MIT |
| `github.com/stretchr/testify/assert` | MIT |
| `github.com/stretchr/testify/internal/difflib` | BSD-3-Clause |
| `github.com/stretchr/testify/internal/spew` | ISC |
| `github.com/ti-mo/conntrack` | MIT |
| `github.com/ti-mo/netfilter` | MIT |
| `github.com/tinylib/msgp/msgp` | MIT |
| `github.com/vishvananda/netlink` | Apache-2.0 |
| `github.com/vishvananda/netns` | Apache-2.0 |
| `github.com/zeebo/xxh3` | BSD-2-Clause |
| `go.opentelemetry.io/auto/sdk` | Apache-2.0 |
| `go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp` | Apache-2.0 |
| `go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp` | BSD-3-Clause |
| `go.opentelemetry.io/otel` | Apache-2.0 |
| `go.opentelemetry.io/otel` | BSD-3-Clause |
| `go.opentelemetry.io/otel/log` | Apache-2.0 |
| `go.opentelemetry.io/otel/log` | BSD-3-Clause |
| `go.opentelemetry.io/otel/metric` | Apache-2.0 |
| `go.opentelemetry.io/otel/metric` | BSD-3-Clause |
| `go.opentelemetry.io/otel/trace` | Apache-2.0 |
| `go.opentelemetry.io/otel/trace` | BSD-3-Clause |
| `go.yaml.in/yaml/v3` | MIT |
| `golang.org/x/crypto` | BSD-3-Clause |
| `golang.org/x/net` | BSD-3-Clause |
| `golang.org/x/sync` | BSD-3-Clause |
| `golang.org/x/sys` | BSD-3-Clause |
| `golang.org/x/sys/unix` | BSD-3-Clause |
| `golang.org/x/text` | BSD-3-Clause |
| `golang.zx2c4.com/wireguard/wgctrl` | MIT |
| `google.golang.org/genproto/googleapis/rpc/status` | Apache-2.0 |
| `google.golang.org/grpc` | Apache-2.0 |
| `google.golang.org/protobuf` | BSD-3-Clause |
| `gopkg.in/ini.v1` | Apache-2.0 |
