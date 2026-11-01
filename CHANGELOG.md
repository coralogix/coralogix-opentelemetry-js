# Changelog

## [Unreleased]

### Added

- `cxLogger` (and the `CxLogger` class): captures exceptions as OpenTelemetry log records for
  Coralogix Error Tracking. `init({ endpoint?, captureSource? })` once, then
  `captureException(err, attributes?)`; `flush()` and `shutdown()` export pending records,
  which are also exported on `beforeExit`. Records have severity `ERROR`, the scope `cx-logger`,
  semconv `exception.*` attributes, the detected resource and the active trace context, and
  are exported over OTLP http/protobuf to `CX_LOGGER_ENDPOINT` (default
  `http://localhost:4320/v1/errors`). Values without a stack are wrapped in an `Error`. With
  `captureSource` on (the default; `CX_LOGGER_CAPTURE_SOURCE=false` turns it off) each record
  carries `cx.exception.context_lines`, the source lines around each in-app frame.

### Changed

- `@opentelemetry/sdk-logs`, `@opentelemetry/exporter-logs-otlp-proto` (both `~0.223.0`) and
  `@opentelemetry/resources` (`~2.12.0`) are now dependencies. `@opentelemetry/sdk-logs` is no
  longer a peer dependency.

## [0.5.1] - 2026-11-02

### Fixed

- `TransactionSpanProcessor` now exports with tracing suppressed and detached from the caller's
  context. Previously an instrumented exporter (e.g. OTLP gRPC under `instrumentation-grpc`)
  traced its own `Export` calls into the trace being exported, which re-triggered export in an
  unbounded loop and drove CPU up linearly. `@opentelemetry/core` is now a peer dependency.

## [0.5.0] - 2026-08-26

### Added

- `TransactionSpanProcessor`: tags Coralogix transactions (`cgx.transaction`,
  `cgx.transaction.root`), stamps exclusive self duration
  (`cgx.transaction.self_duration`, seconds), records the matching histogram, and by default
  exports only the slowest completed local trace per harvest window (metrics are still
  recorded for all traces). It works with any sampler and, unlike
  `CoralogixTransactionSampler`, starts a new local transaction on nested `SERVER` /
  `CONSUMER` spans, matching the Go and Java implementations. Prefer it over
  `CoralogixTransactionSampler` for new integrations. (#36)

## [0.4.0] - 2026-07-08

### Changed

- **Breaking (transaction naming output):** `CoralogixTransactionSampler` now resolves the
  **full** route template for prefix-mounted (`app.use('/api', router)`) and arbitrarily
  nested Express routers. Previously the mount prefix was dropped (e.g. `/users/:id`) or the
  route failed to resolve at all (falling back to the bare span name); routes now resolve
  with the full prefix (e.g. `GET /api/deep/orders/:oid`). Works on both Express 4 and
  Express 5. This changes the emitted transaction names for affected applications —
  dashboards, alerts, and saved views keyed on the previous names must be updated. The
  TypeScript public API is unchanged.

## [0.3.0] - 2026-07-07

### Fixed

- Restore Express 4 boot: on Express 4, `app.router` is a getter that throws
  (`'app.router' is deprecated!`), so `setExpressApp` threw during app startup (crashing
  NestJS 11 / Express 4 apps). `setExpressApp` now reads `app._router` first and falls back
  to the public `app.router` getter on Express 5. (#34)

### Changed

- Move `@opentelemetry/api` and `@opentelemetry/sdk-trace-base` to `peerDependencies`. These
  packages carry global state (TracerProvider, context manager); shipping them as direct
  dependencies risked duplicate installs that break the global context for OpenTelemetry v2
  consumers. (#34)

## [0.2.1] - 2026-07-01

### Fixed

- Sampler route resolution now reads the stable `url.path` attribute first and falls back to
  the legacy `http.target`, so Express route-template transaction naming works across all
  HTTP semantic-convention modes (legacy, stable, and dup). `http.target` was removed from
  the stable `@opentelemetry/semantic-conventions` entry point, and which attribute an
  instrumentation emits depends on `OTEL_SEMCONV_STABILITY_OPT_IN`. (#33)

## [0.2.0] - 2026-06-30

### Changed

- **Breaking:** bump `@opentelemetry/sdk-trace-base` to 2.x, dropping the vulnerable OpenTelemetry
  core `<2.8.0`. (#32)

## [0.1.4] - 2026-06-22

### Added

- Support for Express 5 / NestJS 11 in `setExpressApp` (transaction sampler route
  resolution). (#27)

### Documentation

- Expanded the README with more information about the module. (#26)

## [0.1.3] - 2024-07-29

### Changed

- Express-related updates to the transaction sampler. (#19)
- README fix and version update. (#21)

## [0.1.2] - 2023-12-04

### Added

- `transaction root` attribute on the transaction sampler. (#16)

## [0.1.1] - 2023-11-22

### Fixed

- Fix a broken import. (#15)

### Changed

- Set up publishing to the private repository. (#13, #14)

## [0.1.0] - 2023-11-22

### Added

- Initial release: `CoralogixTransactionSampler`. (#6)

[0.5.0]: https://github.com/coralogix/coralogix-opentelemetry-js/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/coralogix/coralogix-opentelemetry-js/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/coralogix/coralogix-opentelemetry-js/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/coralogix/coralogix-opentelemetry-js/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/coralogix/coralogix-opentelemetry-js/compare/v0.1.4...v0.2.0
[0.1.4]: https://github.com/coralogix/coralogix-opentelemetry-js/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/coralogix/coralogix-opentelemetry-js/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/coralogix/coralogix-opentelemetry-js/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/coralogix/coralogix-opentelemetry-js/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/coralogix/coralogix-opentelemetry-js/releases/tag/v0.1.0
