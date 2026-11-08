import type { Attributes } from "@opentelemetry/api";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import {
  defaultResource,
  detectResources,
  envDetector,
  hostDetector,
  processDetector,
} from "@opentelemetry/resources";
import type { Resource } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import type { LogRecordProcessor } from "@opentelemetry/sdk-logs";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { ContextLinesProcessor } from "./context-lines-processor";

const ENV_CX_LOGGER_ENDPOINT = "CX_LOGGER_ENDPOINT";
const ENV_CX_LOGGER_CAPTURE_SOURCE = "CX_LOGGER_CAPTURE_SOURCE";
const DEFAULT_ENDPOINT = "http://localhost:4320/v1/errors";
const DEFAULT_CAPTURE_SOURCE = true;

const SCOPE_NAME = "cx-logger";
const SEVERITY_NUMBER_ERROR = 17;
const SEVERITY_TEXT_ERROR = "ERROR";

export interface CxLoggerOptions {
  endpoint?: string;
  captureSource?: boolean;
}

interface ErrorLike {
  stack: string;
  message?: unknown;
}

function resolveOptions(options: CxLoggerOptions, env: NodeJS.ProcessEnv): Required<CxLoggerOptions> {
  return {
    endpoint: options.endpoint ?? parseEnvString(env[ENV_CX_LOGGER_ENDPOINT]) ?? DEFAULT_ENDPOINT,
    captureSource: options.captureSource ?? parseEnvBoolean(env[ENV_CX_LOGGER_CAPTURE_SOURCE], DEFAULT_CAPTURE_SOURCE),
  };
}

function parseEnvString(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  return value === "" ? undefined : value;
}

function parseEnvBoolean(raw: string | undefined, fallback: boolean): boolean {
  switch (raw?.trim().toLowerCase()) {
    case "true":
      return true;
    case "false":
      return false;
    default:
      return fallback;
  }
}

function warn(message: string): void {
  console.warn(`cxLogger: ${message}`);
}

function detectAppResource(): Resource {
  return defaultResource().merge(detectResources({ detectors: [envDetector, hostDetector, processDetector] }));
}

function warnIfServiceNameUnknown(resource: Resource): void {
  const serviceName = resource.attributes[ATTR_SERVICE_NAME];
  if (typeof serviceName === "string" && serviceName.startsWith("unknown_service")) {
    warn(`service.name is "${serviceName}"; set OTEL_SERVICE_NAME so errors are grouped under your service`);
  }
}

function exportPipeline(endpoint: string, captureSource: boolean): LogRecordProcessor[] {
  const exporting = new BatchLogRecordProcessor({ exporter: new OTLPLogExporter({ url: endpoint }) });
  return captureSource ? [new ContextLinesProcessor(), exporting] : [exporting];
}

function isErrorLike(value: unknown): value is ErrorLike {
  return typeof (value as ErrorLike | null)?.stack === "string";
}

function messageOf(value: unknown): string {
  try {
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return "[object Unknown]";
    }
  }
}

export class CxLogger {
  private provider?: LoggerProvider;
  private warnedNotInitialized = false;
  private warnedCaptureFailed = false;
  private readonly shutdownOnExit = (): void => {
    void this.shutdown();
  };

  init(options: CxLoggerOptions = {}): void {
    if (this.provider) {
      warn("init was already called; ignoring this call");
      return;
    }
    const { endpoint, captureSource } = resolveOptions(options, process.env);
    const resource = detectAppResource();
    void resource.waitForAsyncAttributes?.().then(() => warnIfServiceNameUnknown(resource));
    this.provider = new LoggerProvider({ resource, processors: exportPipeline(endpoint, captureSource) });
    process.once("beforeExit", this.shutdownOnExit);
  }

  captureException(err: unknown, attributes?: Attributes): void {
    if (!this.provider) return this.warnNotInitialized();
    try {
      const exception = isErrorLike(err) ? err : this.wrapAtCaller(err);
      this.provider.getLogger(SCOPE_NAME).emit({
        severityNumber: SEVERITY_NUMBER_ERROR,
        severityText: SEVERITY_TEXT_ERROR,
        body: typeof exception.message === "string" ? exception.message : undefined,
        attributes,
        exception,
      });
    } catch (error) {
      this.warnCaptureFailed(error);
    }
  }

  async flush(): Promise<void> {
    if (!this.provider) return this.warnNotInitialized();
    await this.provider.forceFlush();
  }

  async shutdown(): Promise<void> {
    if (!this.provider) return this.warnNotInitialized();
    process.off("beforeExit", this.shutdownOnExit);
    await this.provider.shutdown();
  }

  private wrapAtCaller(value: unknown): Error {
    const error = new Error(messageOf(value));
    Error.captureStackTrace?.(error, this.captureException);
    return error;
  }

  private warnCaptureFailed(error: unknown): void {
    if (this.warnedCaptureFailed) return;
    this.warnedCaptureFailed = true;
    warn(`failed to capture an exception: ${messageOf(error)}`);
  }

  private warnNotInitialized(): void {
    if (this.warnedNotInitialized) return;
    this.warnedNotInitialized = true;
    warn("called before init; ignoring");
  }
}

export const cxLogger = new CxLogger();
