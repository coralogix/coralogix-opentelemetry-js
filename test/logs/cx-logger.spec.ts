import {afterEach, beforeEach, describe, it, mock} from "node:test";
import type {TestContext} from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {createServer} from "node:http";
import type {Server} from "node:http";
import type {AddressInfo} from "node:net";
import {join} from "node:path";
import {promisify} from "node:util";
import {context, trace, TraceFlags} from "@opentelemetry/api";
import type {Attributes} from "@opentelemetry/api";
import {AsyncLocalStorageContextManager} from "@opentelemetry/context-async-hooks";
import protobuf from "protobufjs";
import * as pkg from "../../src";
import {CxLogger, cxLogger} from "../../src";
import type {CxLoggerOptions} from "../../src";

const SERVICE_NAME = "cx-logger-test";
const DEFAULT_PORT = 4320;
const CONTEXT_LINES = "cx.exception.context_lines";
const EXCEPTION_KEYS = ["exception.message", "exception.stacktrace", "exception.type"];
const ENV_KEYS = ["CX_LOGGER_ENDPOINT", "CX_LOGGER_CAPTURE_SOURCE", "OTEL_SERVICE_NAME", "OTEL_RESOURCE_ATTRIBUTES"];

const OTLP_LOGS_SERVICE_PROTO_SUBSET = `
syntax = "proto3";
message ExportLogsServiceRequest { repeated ResourceLogs resource_logs = 1; }
message ResourceLogs { Resource resource = 1; repeated ScopeLogs scope_logs = 2; }
message Resource { repeated KeyValue attributes = 1; }
message ScopeLogs { InstrumentationScope scope = 1; repeated LogRecord log_records = 2; }
message InstrumentationScope { string name = 1; }
message LogRecord {
  int32 severity_number = 2;
  string severity_text = 3;
  AnyValue body = 5;
  repeated KeyValue attributes = 6;
  bytes trace_id = 9;
  bytes span_id = 10;
}
message KeyValue { string key = 1; AnyValue value = 2; }
message AnyValue {
  oneof value { string string_value = 1; bool bool_value = 2; int64 int_value = 3; double double_value = 4; }
}
`;
const ExportLogsServiceRequest = protobuf.parse(OTLP_LOGS_SERVICE_PROTO_SUBSET).root.lookupType("ExportLogsServiceRequest");

interface DecodedAnyValue {
    stringValue?: string;
    boolValue?: boolean;
    intValue?: number;
    doubleValue?: number;
}

interface DecodedKeyValue {
    key: string;
    value?: DecodedAnyValue;
}

interface DecodedLogRecord {
    severityNumber: number;
    severityText: string;
    body?: DecodedAnyValue;
    attributes: DecodedKeyValue[];
    traceId: Uint8Array;
    spanId: Uint8Array;
}

interface DecodedRequest {
    resourceLogs: {
        resource: { attributes: DecodedKeyValue[] };
        scopeLogs: { scope: { name: string }; logRecords: DecodedLogRecord[] }[];
    }[];
}

interface ExportedRecord {
    path: string;
    resource: Record<string, unknown>;
    scope: string;
    severityNumber: number;
    severityText: string;
    body: unknown;
    traceId: string;
    spanId: string;
    attributes: Record<string, unknown>;
}

function anyValue(value: DecodedAnyValue | undefined): unknown {
    return value?.stringValue ?? value?.intValue ?? value?.boolValue ?? value?.doubleValue;
}

function keyValues(list: DecodedKeyValue[]): Record<string, unknown> {
    return Object.fromEntries(list.map(({key, value}) => [key, anyValue(value)]));
}

function decodeExport(path: string, body: Buffer): ExportedRecord[] {
    const request = ExportLogsServiceRequest.toObject(ExportLogsServiceRequest.decode(body), {
        longs: Number,
        defaults: true,
    }) as DecodedRequest;
    return request.resourceLogs.flatMap(({resource, scopeLogs}) =>
        scopeLogs.flatMap(({scope, logRecords}) =>
            logRecords.map((record) => ({
                path,
                resource: keyValues(resource.attributes),
                scope: scope.name,
                severityNumber: record.severityNumber,
                severityText: record.severityText,
                body: anyValue(record.body),
                traceId: Buffer.from(record.traceId).toString("hex"),
                spanId: Buffer.from(record.spanId).toString("hex"),
                attributes: keyValues(record.attributes),
            })),
        ),
    );
}

class OtlpReceiver {
    private readonly requests: { path: string; body: Buffer }[] = [];
    private readonly server: Server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            this.requests.push({path: req.url ?? "", body: Buffer.concat(chunks)});
            res.writeHead(200, {"content-type": "application/x-protobuf"}).end();
        });
    });

    get records(): ExportedRecord[] {
        return this.requests.flatMap(({path, body}) => decodeExport(path, body));
    }

    async listen(port = 0): Promise<this> {
        await new Promise<void>((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(port, resolve);
        });
        return this;
    }

    get url(): string {
        return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1/errors`;
    }

    only(): ExportedRecord {
        const records = this.records;
        assert.equal(records.length, 1, `expected one exported record, got ${records.length}`);
        return records[0] as ExportedRecord;
    }

    async close(): Promise<void> {
        this.server.closeAllConnections();
        await new Promise((resolve) => this.server.close(resolve));
    }
}

class DeadlockError extends Error {}

class NamedDeadlockError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "NamedDeadlockError";
    }
}

function unstringifiable(): object {
    return {
        toString(): string {
            throw new Error("toString failed");
        },
    };
}

function errorWithCode(message: string, code: string): Error {
    return Object.assign(new Error(message), {code});
}

export default describe("cxLogger", () => {
    let savedEnv: Record<string, string | undefined>;
    let warn: ReturnType<typeof mock.method>;
    const loggers: CxLogger[] = [];
    const receivers: OtlpReceiver[] = [];

    function warnings(): string[] {
        return warn.mock.calls.map((call) => String(call.arguments[0]));
    }

    function newLogger(): CxLogger {
        const logger = new CxLogger();
        loggers.push(logger);
        return logger;
    }

    async function newReceiver(port?: number): Promise<OtlpReceiver> {
        const receiver = await new OtlpReceiver().listen(port);
        receivers.push(receiver);
        return receiver;
    }

    async function capture(
        err: unknown,
        options: CxLoggerOptions = {},
        attributes?: Attributes,
    ): Promise<ExportedRecord> {
        const receiver = await newReceiver();
        const logger = newLogger();
        logger.init({endpoint: receiver.url, ...options});
        logger.captureException(err, attributes);
        await logger.flush();
        return receiver.only();
    }

    beforeEach(() => {
        savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
        ENV_KEYS.forEach((key) => delete process.env[key]);
        process.env.OTEL_SERVICE_NAME = SERVICE_NAME;
        warn = mock.method(console, "warn", () => undefined);
    });

    afterEach(async () => {
        await Promise.all(loggers.splice(0).map(async (logger) => logger.shutdown()));
        await Promise.all(receivers.splice(0).map(async (receiver) => receiver.close()));
        mock.restoreAll();
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    it("is exported from the package root as a ready instance, without ContextLinesProcessor", () => {
        assert.ok(cxLogger instanceof CxLogger);
        assert.equal("ContextLinesProcessor" in pkg, false);
    });

    it("sends an ERROR record with exception attributes to the errors endpoint", async () => {
        const err = new Error("bad order");
        const record = await capture(err);

        assert.equal(record.path, "/v1/errors");
        assert.equal(record.severityNumber, 17);
        assert.equal(record.severityText, "ERROR");
        assert.equal(record.body, "bad order");
        assert.equal(record.scope, "cx-logger");
        assert.equal(record.resource["service.name"], SERVICE_NAME);
        assert.equal(record.attributes["exception.type"], "Error");
        assert.equal(record.attributes["exception.message"], "bad order");
        assert.equal(record.attributes["exception.stacktrace"], err.stack);
        const frames = JSON.parse(record.attributes[CONTEXT_LINES] as string) as { filename: string }[];
        assert.match(frames[0]?.filename ?? "", /cx-logger\.spec\.ts$/);
        assert.deepEqual(warnings(), []);
    });

    it("links the record to the active span", async () => {
        const spanContext = {
            traceId: "0af7651916cd43dd8448eb211c80319c",
            spanId: "b7ad6b7169203331",
            traceFlags: TraceFlags.SAMPLED,
        };
        const receiver = await newReceiver();
        const logger = newLogger();
        logger.init({endpoint: receiver.url});
        context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
        try {
            context.with(trace.setSpanContext(context.active(), spanContext), () => {
                logger.captureException(new Error("in span"));
            });
        } finally {
            context.disable();
        }
        await logger.flush();

        const record = receiver.only();
        assert.equal(record.traceId, spanContext.traceId);
        assert.equal(record.spanId, spanContext.spanId);
    });

    describe("endpoint option", () => {
        it("uses the code value even when CX_LOGGER_ENDPOINT is set", async () => {
            const fromCode = await newReceiver();
            const fromEnv = await newReceiver();
            process.env.CX_LOGGER_ENDPOINT = fromEnv.url;
            const logger = newLogger();
            logger.init({endpoint: fromCode.url});
            logger.captureException(new Error("routed"));
            await logger.flush();

            assert.equal(fromCode.records.length, 1);
            assert.equal(fromEnv.records.length, 0);
        });

        it("uses CX_LOGGER_ENDPOINT when code omits it", async () => {
            const fromEnv = await newReceiver();
            process.env.CX_LOGGER_ENDPOINT = fromEnv.url;
            const logger = newLogger();
            logger.init();
            logger.captureException(new Error("routed"));
            await logger.flush();

            assert.equal(fromEnv.only().path, "/v1/errors");
        });

        it(`defaults to http://localhost:${DEFAULT_PORT}/v1/errors`, async (t: TestContext) => {
            let receiver: OtlpReceiver;
            try {
                receiver = await newReceiver(DEFAULT_PORT);
            } catch {
                t.skip(`port ${DEFAULT_PORT} is in use`);
                return;
            }
            const logger = newLogger();
            logger.init();
            logger.captureException(new Error("routed"));
            await logger.flush();

            assert.equal(receiver.only().path, "/v1/errors");
        });
    });

    describe("captureSource option", () => {
        it("uses the code value false even when CX_LOGGER_CAPTURE_SOURCE=true", async () => {
            process.env.CX_LOGGER_CAPTURE_SOURCE = "true";
            const record = await capture(new Error("no source"), {captureSource: false});
            assert.equal(record.attributes[CONTEXT_LINES], undefined);
        });

        it("uses the code value true even when CX_LOGGER_CAPTURE_SOURCE=false", async () => {
            process.env.CX_LOGGER_CAPTURE_SOURCE = "false";
            const record = await capture(new Error("with source"), {captureSource: true});
            assert.equal(typeof record.attributes[CONTEXT_LINES], "string");
        });

        it("uses CX_LOGGER_CAPTURE_SOURCE=false when code omits it", async () => {
            process.env.CX_LOGGER_CAPTURE_SOURCE = "false";
            const record = await capture(new Error("no source"));
            assert.equal(record.attributes[CONTEXT_LINES], undefined);
        });

        it("captures source by default", async () => {
            const record = await capture(new Error("with source"));
            assert.equal(typeof record.attributes[CONTEXT_LINES], "string");
        });
    });

    describe("lifecycle", () => {
        it("ignores calls before init and warns once", async () => {
            const logger = newLogger();
            logger.captureException(new Error("too early"));
            logger.captureException("too early");
            await logger.flush();
            await logger.shutdown();

            assert.equal(warnings().length, 1);
            assert.match(warnings()[0] ?? "", /^cxLogger: /);
        });

        it("never throws while capturing and warns once", async () => {
            const receiver = await newReceiver();
            const logger = newLogger();
            logger.init({endpoint: receiver.url});
            const brokenMessage = new Error("x");
            Object.defineProperty(brokenMessage, "message", {get() { throw new Error("getter boom"); }});
            const hostileProxy = new Proxy({}, {get() { throw new Error("proxy boom"); }});

            assert.doesNotThrow(() => logger.captureException(brokenMessage));
            assert.doesNotThrow(() => logger.captureException(hostileProxy));
            await logger.flush();

            assert.equal(receiver.records.length, 0);
            assert.equal(warnings().length, 1);
            assert.match(warnings()[0] ?? "", /^cxLogger: failed to capture an exception/);
        });

        it("ignores a second init and warns", async () => {
            const first = await newReceiver();
            const second = await newReceiver();
            const logger = newLogger();
            logger.init({endpoint: first.url});
            logger.init({endpoint: second.url});
            logger.captureException(new Error("routed"));
            await logger.flush();

            assert.equal(first.records.length, 1);
            assert.equal(second.records.length, 0);
            assert.equal(warnings().length, 1);
            assert.match(warnings()[0] ?? "", /^cxLogger: /);
        });

        it("warns when service.name resolves to unknown_service", async () => {
            delete process.env.OTEL_SERVICE_NAME;
            const record = await capture(new Error("nameless"));

            assert.match(String(record.resource["service.name"]), /^unknown_service/);
            assert.equal(warnings().filter((w) => /^cxLogger: .*unknown_service/.test(w)).length, 1);
        });

        it("exports pending records on beforeExit", async () => {
            const receiver = await newReceiver();
            const script = `
                const {cxLogger} = require(${JSON.stringify(join(__dirname, "../../src"))});
                cxLogger.init();
                cxLogger.captureException(new Error("on exit"));
            `;
            await promisify(execFile)(process.execPath, ["--import", "tsx", "-e", script], {
                env: {...process.env, CX_LOGGER_ENDPOINT: receiver.url},
            });

            assert.equal(receiver.only().attributes["exception.message"], "on exit");
        });
    });

    describe("exception mapping", () => {
        const errorCases: { name: string; value: Error; type: string }[] = [
            {name: "an Error", value: new Error("bad order"), type: "Error"},
            {name: "an Error with a code", value: errorWithCode("refused", "ECONNREFUSED"), type: "ECONNREFUSED"},
            {name: "a custom class without name", value: new DeadlockError("row lock"), type: "Error"},
            {name: "a custom class with name", value: new NamedDeadlockError("row lock"), type: "NamedDeadlockError"},
        ];
        for (const {name, value, type} of errorCases) {
            it(`maps ${name} to exception.type ${type}`, async () => {
                const record = await capture(value);
                assert.equal(record.attributes["exception.type"], type);
                assert.equal(record.attributes["exception.message"], value.message);
                assert.equal(record.attributes["exception.stacktrace"], value.stack);
                assert.equal(record.body, value.message);
            });
        }

        const wrappedCases: { name: string; value: unknown; message: string }[] = [
            {name: "a string", value: "payment declined", message: "payment declined"},
            {name: "a number", value: 42, message: "42"},
            {name: "an empty object", value: {}, message: "[object Object]"},
            {name: "null", value: null, message: "null"},
            {name: "a null-prototype object", value: Object.create(null), message: "[object Object]"},
            {name: "an object whose toString throws", value: unstringifiable(), message: "[object Object]"},
        ];
        for (const {name, value, message} of wrappedCases) {
            it(`wraps ${name} in an Error with a call-site stack and no extra attributes`, async () => {
                const record = await capture(value, {captureSource: false});
                assert.equal(record.attributes["exception.type"], "Error");
                assert.equal(record.attributes["exception.message"], message);
                assert.equal(record.body, message);
                const stack = String(record.attributes["exception.stacktrace"]);
                assert.ok(stack.startsWith(`Error: ${message}\n`), stack);
                assert.match(stack, /cx-logger\.spec\.ts/);
                assert.deepEqual(Object.keys(record.attributes).sort(), EXCEPTION_KEYS);
            });
        }

        it("starts a wrapped value's stack at the caller", async () => {
            const receiver = await newReceiver();
            const logger = newLogger();
            logger.init({endpoint: receiver.url, captureSource: false});
            (function reportDeclinedPayment() {
                logger.captureException("payment declined");
            })();
            await logger.flush();

            const stack = String(receiver.only().attributes["exception.stacktrace"]);
            const frames = stack.split("\n").filter((line) => line.trimStart().startsWith("at "));
            assert.match(frames[0] ?? "", /^\s+at reportDeclinedPayment \(.*cx-logger\.spec\.ts:/, stack);
            assert.ok(!stack.includes("CxLogger."), stack);
        });

        it("lets user attributes override exception.type", async () => {
            const record = await capture(new Error("row lock"), {}, {
                "exception.type": "DeadlockError",
                "order.id": "o-1",
            });
            assert.equal(record.attributes["exception.type"], "DeadlockError");
            assert.equal(record.attributes["order.id"], "o-1");
            assert.equal(record.attributes["exception.message"], "row lock");
        });
    });
});
