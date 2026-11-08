<p align="center">
  <a href="https://coralogix.com/?utm_source=oss_platforms&utm_medium=referral&utm_campaign=oss_presence&utm_content=readme_badge">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/coralogix-logo-dark.svg">
      <img alt="Coralogix" src=".github/assets/coralogix-logo-light.svg" width="180">
    </picture>
  </a>
</p>

# OpenTelemetry Node SDK Extensions

[![CI](https://github.com/coralogix/coralogix-opentelemetry-js/actions/workflows/ci.yml/badge.svg)](https://github.com/coralogix/coralogix-opentelemetry-js/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@coralogix/opentelemetry.svg)](https://www.npmjs.com/package/@coralogix/opentelemetry)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

-----

Coralogix extensions for the [OpenTelemetry Node SDK](https://github.com/open-telemetry/opentelemetry-js). This package adds Coralogix-specific behavior on top of a standard OpenTelemetry tracing setup — transaction tagging via a sampler and/or a `SpanProcessor`, including exclusive self duration on the processor path.

```bash
npm install --save @coralogix/opentelemetry
```

## Requirements

This package relies on your application's existing OpenTelemetry setup. The following are `peerDependencies` and must be installed alongside it:

| Package | Version |
| --- | --- |
| `@opentelemetry/api` | `^1.7.0` |
| `@opentelemetry/sdk-trace-base` | `^2.8.0` |

`cxLogger` brings its own pinned `@opentelemetry/sdk-logs` and OTLP log exporter, so your application's OpenTelemetry logs version does not affect it.

The examples below also use `@opentelemetry/resources` and `@opentelemetry/semantic-conventions`, which are part of a typical OpenTelemetry Node setup.

> **Note:** This package targets OpenTelemetry JS SDK **2.x**. The resource/provider APIs shown below (`resourceFromAttributes`, `ATTR_SERVICE_NAME`) are the 2.x APIs; if you are still on SDK 1.x, adapt the setup accordingly (`new Resource(...)`, `SemanticResourceAttributes`).

## CoralogixTransactionSampler

`CoralogixTransactionSampler` wraps an existing OpenTelemetry sampler to define, report, and monitor Coralogix [transactions](https://coralogix.com/docs/user-guides/apm/features/transactions/). It sets Coralogix transaction attributes on sampled spans and propagates the transaction identity across the trace.

```js
import { CoralogixTransactionSampler } from "@coralogix/opentelemetry";
import { AlwaysOnSampler } from "@opentelemetry/sdk-trace-base";

// Wrap your existing sampler...
const sampler = new CoralogixTransactionSampler(new AlwaysOnSampler());

// ...or omit the argument to default to a ParentBased(AlwaysOn) sampler.
const defaultSampler = new CoralogixTransactionSampler();
```

Pass the sampler to your tracer provider like any other OpenTelemetry sampler:

```js
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";

const tracerProvider = new BasicTracerProvider({
    resource: resourceFromAttributes({
        [ATTR_SERVICE_NAME]: "<your-service-name>",
    }),
    sampler: new CoralogixTransactionSampler(),
});
```

### Supported instrumentation

It works with [individual auto-instrumentation](https://coralogix.com/docs/opentelemetry/instrumentation-options/nodejs-opentelemetry-instrumentation/#individual-auto-instrumentation) and [manual instrumentation](https://coralogix.com/docs/opentelemetry/instrumentation-options/nodejs-opentelemetry-instrumentation/#manual-instrumentation). The bundled auto-instrumentation method is **not** supported.

### Emitted attributes

When a span starts a transaction, the sampler adds the following attributes:

| Attribute | Description |
| --- | --- |
| `cgx.transaction` | The transaction name (e.g. `GET /users/:id`). |
| `cgx.transaction.distributed` | The distributed transaction name propagated across services. |
| `cgx.transaction.root` | Whether this span is the root of the transaction. |

## TransactionSpanProcessor

`TransactionSpanProcessor` wraps a `SpanExporter` to tag Coralogix transactions, stamp exclusive self duration (`cgx.transaction.self_duration`, seconds) on completed local traces, and record the matching histogram (unit `s`). It works with any sampler.

### How naming works

Transaction **membership** (new vs inherit, and `cgx.transaction.root`) is decided on span start. The display name `cgx.transaction` is stamped only when a completed local trace is finalized for export, using `overrideName ?? rootSpan.name`. That matters for Express: the HTTP span often starts as `GET` and is later renamed to `GET /myroute` by middleware — the exported transaction name is the final root span name.

Every completed local trace is exported immediately. The processor buffers up
to `CORALOGIX_MAX_SPANS_PER_TRACE` completed spans for transaction enrichment
(default: 256), and up to `CORALOGIX_MAX_TRANSACTION_TRACES` transactions retained in memory at once (default: unlimited).
When a positive span limit is exceeded, it immediately exports that trace's buffer
and streams later spans unchanged. `CORALOGIX_MAX_SPANS_PER_TRACE=0` is unlimited.
When the trace limit is reached, later traces
stream unchanged. The trace limit applies only while transactions are retained in memory; `0` is unlimited, and once a buffered transaction finishes, capacity is available again. Those traces receive no processor transaction tags,
self-duration, or metrics.

```js
import { BasicTracerProvider, ConsoleSpanExporter } from "@opentelemetry/sdk-trace-base";
import { TransactionSpanProcessor } from "@coralogix/opentelemetry";

const tracerProvider = new BasicTracerProvider({
    spanProcessors: [
        new TransactionSpanProcessor(new ConsoleSpanExporter(), {
            // Optional MeterProvider for the self-duration histogram; defaults to the global one.
        }),
    ],
});
```

### Options

Constructor options win over environment variables. Invalid env values fall back to the default.

| Option | Type | Default | Env var | Meaning |
| --- | --- | --- | --- | --- |
| `completionHoldbackMillis` | `number` | `100` | `OTEL_CX_TRANSACTION_COMPLETION_HOLDBACK_MILLIS` | After the last live span ends, wait this long before finalize so late siblings can join. `0` = finalize immediately. |
| `shutdownIdleWaitMillis` | `number` | `30000` | — | How long shutdown waits for in-flight spans. |
| `meterProvider` | `MeterProvider` | global | — | MeterProvider for the self-duration histogram. |

## Capturing exceptions with cxLogger

`cxLogger` sends caught exceptions to Coralogix Error Tracking. Call `init` once at startup, next to your tracing setup, then call `captureException` wherever you handle an error:

```js
import { cxLogger } from "@coralogix/opentelemetry";

cxLogger.init();

try {
    await chargeOrder(order);
} catch (err) {
    cxLogger.captureException(err, { "order.id": order.id });
}
```

Each call produces one OpenTelemetry log record:

- severity `ERROR`, body = the error message, instrumentation scope `cx-logger`;
- `exception.type`, `exception.message` and `exception.stacktrace`;
- `cx.exception.context_lines` with the source lines around each in-app frame (see below);
- your attributes, if you pass any;
- the trace and span ids of the active span;
- the resource detected from the standard OpenTelemetry environment variables (`OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`) plus host and process attributes.

Records are batched and exported over OTLP http/protobuf by `cxLogger`'s own `LoggerProvider`. Nothing is registered on your application's global logger provider.

`captureException` accepts the `unknown` value from `catch (e)`. A value with a string `stack` (an `Error`, an error from another realm, an error-like object) is used as is. Any other value (`"payment declined"`, `42`, `{}`, `null`) is wrapped as `new Error(String(value))`, so it gets a stack trace from the call site. An object therefore gets the message `[object Object]`.

`flush()` exports pending records, and `shutdown()` flushes and stops the logger. Both return promises; await `flush()` before you exit the process yourself, for example after a fatal error. Pending records are also exported on `beforeExit`. `cxLogger` installs no `uncaughtException` or `unhandledRejection` handlers.

Calls made before `init` do nothing and print one warning. A second `init` prints a warning and is ignored. If `service.name` resolves to `unknown_service...`, `init` prints a warning: set `OTEL_SERVICE_NAME` so errors are grouped under your service.

### Options

A value passed in code wins over the environment variable, so operators cannot override it. The default applies when neither is set.

| Option | Type | Default | Env var | Meaning |
| --- | --- | --- | --- | --- |
| `endpoint` | `string` | `http://localhost:4320/v1/errors` | `CX_LOGGER_ENDPOINT` | OTLP http/protobuf URL for the error records. Used as is: no path is appended. |
| `captureSource` | `boolean` | `true` | `CX_LOGGER_CAPTURE_SOURCE` (`true` or `false`) | Attach `cx.exception.context_lines`. |

In Kubernetes, point each pod at the collector agent on its node:

```yaml
env:
  - name: NODE_IP
    valueFrom:
      fieldRef:
        fieldPath: status.hostIP
  - name: CX_LOGGER_ENDPOINT
    value: http://$(NODE_IP):4320/v1/errors
```

> **Note:** with `captureSource` on, lines of your source code leave the process as part of each error record. Set `CX_LOGGER_CAPTURE_SOURCE=false` (or `captureSource: false`) if that is not acceptable.

### exception.type for custom errors

`exception.type` is the error's `code` if it is truthy, otherwise its `name`. This follows the OpenTelemetry JS logs SDK and is deliberate. Two consequences:

- A subclass that does not set `name` inherits `"Error"`. `class DeadlockError extends Error {}` arrives as `exception.type = "Error"`. Set `name` in your custom error classes:

  ```js
  class DeadlockError extends Error {
      constructor(message) {
          super(message);
          this.name = "DeadlockError";
      }
  }
  ```

  `cxLogger` does not fall back to `constructor.name`, because minifiers rename classes and the type would change with every build.

- A truthy `code` wins over `name`. A database driver error with `code = "40P01"` arrives as `exception.type = "40P01"`, whatever its class. To set the type for one call, pass it as an attribute; your attributes win over the mapping:

  ```js
  cxLogger.captureException(err, { "exception.type": "DeadlockError" });
  ```

### Source context lines

`cx.exception.context_lines` is a JSON string with one element per in-app frame of `exception.stacktrace`:

```json
{
  "index": 0,
  "filename": "/app/src/handler.ts",
  "function": "handle",
  "lineno": 42,
  "colno": 11,
  "in_app": true,
  "pre_context": ["..."],
  "context_line": "throw new Error(reason);",
  "post_context": ["}"]
}
```

When the frame was mapped through a source map, `filename`, `lineno` and `colno` point at the original source and `generated` holds the position in the executed file.

#### Requirements and limits

- The process must be able to read the source files named in the stacktrace, or a source map with `sourcesContent`, from disk at runtime. Containers that ship only compiled output without sources or maps get no context.
- Frames under `node_modules`, `node:` internals and non-absolute paths are skipped.
- Minified files (line number over 10,000 or column over 1,000) are skipped.
- With `--enable-source-maps` the runtime already reports original positions and they are used as is. Without it, compiled JavaScript frames are mapped through the file's `sourceMappingURL` (external or inline map). Frames in `.ts` files, such as under `tsx`, are used as is.
- Source capture is Node.js only. Output is bounded: 50 frames, 7 lines of context, 150 characters per line, 32 KiB for the attribute, files over 1 MiB ignored. Reading a source file never makes `captureException` throw.

## Transactions with Express

To resolve stable, low-cardinality transaction names for Express routes (e.g. `GET /users/:id` instead of a per-request path), call `setExpressApp` so the sampler can learn your app's routes and endpoints.

> **Important:** Call `setExpressApp` **after all routes and routers have been registered**. The sampler reads the Express router stack at the moment you call it, so any routes added afterwards will not be resolved.

```javascript
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { CoralogixTransactionSampler } from "@coralogix/opentelemetry";
import express from "express";
import router from "./router";

const sampler = new CoralogixTransactionSampler();

const tracerProvider = new BasicTracerProvider({
    resource: resourceFromAttributes({
        [ATTR_SERVICE_NAME]: "<your-service-name>",
    }),
    sampler,
});

const app = express();
app.use("/", router);

// Register routes first, then hand the app to the sampler.
sampler.setExpressApp(app);

app.listen(3000, () => {
    console.log("Server is running");
});
```

### Prefixed and nested routers

`setExpressApp` resolves the **full** route template, including mount prefixes and arbitrarily nested routers. For example, given:

```javascript
const orders = express.Router();
orders.get("/orders/:oid", handler);

const api = express.Router();
api.use("/deep", orders);

app.use("/api", api);
```

a request to `/api/deep/orders/9` resolves to the transaction `GET /api/deep/orders/:oid`.

### Express version support

Both **Express 4** and **Express 5** are supported.

Parameters are templatized correctly on both versions, including a parameter used in a *mount prefix* (`app.use("/v/:ver", router)`): a request to `/v/2/things/abc` resolves to `GET /v/:ver/things/:t`.

## Changelog

See [CHANGELOG.md](./CHANGELOG.md) for release notes. Note that route-template resolution for prefixed and nested routers is a **breaking output change**: transaction names for affected apps change, so update any dashboards, alerts, or saved views keyed on the previous names.

## License

Licensed under the [Apache License 2.0](./LICENSE).
