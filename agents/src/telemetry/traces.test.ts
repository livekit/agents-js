// SPDX-FileCopyrightText: 2026 LiveKit, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { MetricsRecordingHeader } from '@livekit/protocol';
import { ProxyTracerProvider, context as otelContext, trace } from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { BatchSpanProcessor, NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import FormData from 'form-data';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import type { ClientRequest } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TurnDetector } from '../inference/eot/detector.js';
import { ChatContext } from '../llm/chat_context.js';
import { log } from '../log.js';
import { Tagger } from '../observability.js';
import { version } from '../version.js';
import { AgentSession } from '../voice/agent_session.js';
import { CloseReason, createCloseEvent } from '../voice/events.js';
import { type SessionReport, sessionReportToJSON } from '../voice/report.js';
import { type SimpleLogRecord, SimpleOTLPHttpLogExporter } from './otel_http_exporter.js';
import { PIIFilteringSpanProcessor } from './pii.js';
import {
  type CloudSpanProcessorOptions,
  describeOptionObject,
  serializeOptionValue,
  serializeSessionOptions,
  setTracerProvider,
  setupCloudTracer,
  tracer,
  uploadSessionReport,
} from './traces.js';

/**
 * The session report ships `session.options` as a log attribute. The OTel exporter walks the
 * enumerable properties of anything that is not a primitive, so an object left in the options
 * (the turn detector, for one) used to reach the cloud as a dump of its internals. These tests
 * pin the descriptive form the serializer produces instead.
 */
function assertReportSafe(value: unknown): void {
  // everything left after serialization must be JSON primitives, arrays, or plain objects
  expect(() => JSON.stringify(value)).not.toThrow();
  if (value === null) {
    return;
  } else if (Array.isArray(value)) {
    value.forEach(assertReportSafe);
  } else if (typeof value === 'object') {
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    Object.values(value).forEach(assertReportSafe);
  } else {
    expect(['string', 'boolean', 'number']).toContain(typeof value);
  }
}

describe('session options report', () => {
  const turnDetection = (session: AgentSession): unknown => {
    const serialized = serializeSessionOptions(session.sessionOptions);
    return (serialized.turnHandling as Record<string, unknown>).turnDetection;
  };

  it('describes the default turn detector instead of serializing its object', () => {
    const session = new AgentSession();
    const serialized = serializeSessionOptions(session.sessionOptions);
    const detector = turnDetection(session);

    expect(detector).toBeTypeOf('string');
    expect(detector).toMatch(/^TurnDetector\(model=turn-detector-/);
    expect(detector).toContain('provider=livekit');
    expect(detector).toContain('sampleRate=16000');
    expect(detector).toContain('localFallback=true');
    // server-calibrated defaults in use: the override fields must be absent
    expect(detector).not.toContain('thresholdOverrides');
    expect(detector).not.toContain('undefined');
    assertReportSafe(serialized);
  });

  it('includes turn detector threshold overrides', () => {
    const detector = new TurnDetector({
      version: 'v1-mini',
      unlikelyThreshold: 0.2,
      backchannelThreshold: { en: 0.7, fr: 0.6 },
    });
    const description = describeOptionObject(detector);

    expect(description).toContain('thresholdOverrides=0.2');
    expect(description).toContain('backchannelThresholdOverrides={"en":0.7,"fr":0.6}');
  });

  it('reports disabled local fallback', () => {
    const detector = new TurnDetector({
      version: 'v1',
      localFallback: false,
      baseUrl: 'https://inference.example.com',
      apiKey: 'k',
      apiSecret: 's',
    });
    const session = new AgentSession({ turnHandling: { turnDetection: detector } });

    expect(turnDetection(session)).toContain('localFallback=false');
    expect(detector.toJSON().localFallback).toBe(false);
  });

  it('does not leak turn detector credentials or endpoints', () => {
    const detector = new TurnDetector({
      version: 'v1',
      baseUrl: 'https://inference.example.com',
      apiKey: 'APIsecretkey123',
      apiSecret: 'verysecretvalue',
    });
    const description = describeOptionObject(detector);

    expect(description).not.toContain('APIsecretkey123');
    expect(description).not.toContain('verysecretvalue');
    expect(description).not.toContain('inference.example.com');

    // the same holds for the whole report when the user supplies the detector: the old
    // serializer left the instance in place and the exporter dumped its private fields
    const session = new AgentSession({ turnHandling: { turnDetection: detector } });
    const report = JSON.stringify(serializeSessionOptions(session.sessionOptions));
    expect(report).not.toContain('APIsecretkey123');
    expect(report).not.toContain('verysecretvalue');
    expect(report).not.toContain('inference.example.com');
    expect(report).toContain('TurnDetector(model=turn-detector-v1,');
  });

  it('passes turn detection mode strings through', () => {
    expect(turnDetection(new AgentSession({ turnHandling: { turnDetection: 'vad' } }))).toBe('vad');
    expect(turnDetection(new AgentSession({ turnHandling: { turnDetection: 'manual' } }))).toBe(
      'manual',
    );
  });

  it('renders objects that implement describeOptions with their options', () => {
    class ThirdPartyDetector {
      describeOptions(): Record<string, unknown> {
        return { model: 'eou-v9', provider: 'acme', thresholds: { en: 0.7 } };
      }
    }

    expect(describeOptionObject(new ThirdPartyDetector())).toBe(
      'ThirdPartyDetector(model=eou-v9, provider=acme, thresholds={"en":0.7})',
    );
  });

  it('renders objects without describeOptions as their class name', () => {
    class Opaque {
      model = 'm';
      provider = 'acme';
    }

    expect(describeOptionObject(new Opaque())).toBe('Opaque');
  });

  it('skips null and undefined described options', () => {
    class Sparse {
      describeOptions(): Record<string, unknown> {
        return { model: 'm', provider: null, label: undefined };
      }
    }

    expect(describeOptionObject(new Sparse())).toBe('Sparse(model=m)');
  });

  it('falls back to the class name when describeOptions throws', () => {
    class Broken {
      describeOptions(): Record<string, unknown> {
        throw new Error('not ready');
      }
    }

    expect(describeOptionObject(new Broken())).toBe('Broken');
  });

  it('omits prompt text and nested internals from described options', () => {
    class Chatty {
      describeOptions(): Record<string, unknown> {
        return {
          model: 'm',
          instructions: 'Extract product names for Acme customer Jane Doe',
          nested: { instructions: 'more prompt text', depth: 2 },
        };
      }
    }

    expect(describeOptionObject(new Chatty())).toBe('Chatty(model=m, nested={"depth":2})');
  });

  it('keeps elements from custom iterables and sets', () => {
    class Transforms implements Iterable<string> {
      constructor(private readonly items: string[]) {}

      *[Symbol.iterator](): Iterator<string> {
        yield* this.items;
      }
    }
    class Detector {
      describeOptions(): Record<string, unknown> {
        return { model: 'm' };
      }
    }

    const output = serializeOptionValue({
      ttsTextTransforms: new Transforms(['filter_markdown', 'filter_emoji']),
      set: new Set([2, 1, 'b', 'a']),
    });
    expect(output).toEqual({
      ttsTextTransforms: ['filter_markdown', 'filter_emoji'],
      set: [1, 2, 'a', 'b'],
    });
    expect(
      serializeOptionValue(
        new Map([
          ['instructions', 'x'],
          ['keyterms', ['k']],
        ]),
      ),
    ).toEqual({
      'lk.pii.keyterms': ['k'],
    });
    expect(serializeOptionValue(new Transforms(['a']))).toEqual(['a']);
    expect(serializeOptionValue([new Detector()])).toEqual(['Detector(model=m)']);
    assertReportSafe(output);
  });

  it('omits customer-authored prompt text recursively', () => {
    const session = new AgentSession({
      keytermsOptions: {
        keyterms: ['Acme'],
        keytermDetection: {
          enabled: true,
          instructions: 'Extract product names for Acme customer Jane Doe',
        },
      },
    });
    const serialized = serializeSessionOptions(session.sessionOptions);
    const keytermsOptions = serialized.keytermsOptions as Record<string, unknown>;
    const detection = keytermsOptions.keytermDetection as Record<string, unknown>;

    expect(detection).not.toHaveProperty('instructions');
    expect(detection.enabled).toBe(true);
    expect(keytermsOptions['lk.pii.keyterms']).toEqual(['Acme']);
    expect(JSON.stringify(serialized)).not.toContain('Jane Doe');
    expect(serializeOptionValue({ a: { instructions: 'x', keep: 1 } })).toEqual({
      a: { keep: 1 },
    });
  });

  it('serializes nested containers and key aliases', () => {
    class Detector {
      describeOptions(): Record<string, unknown> {
        return { model: 'm' };
      }
    }
    const output = serializeOptionValue({
      keyterms: ['LiveKit', 'Acme'],
      nested: { detector: new Detector(), flags: [true, 1, 2.5, null] },
    });

    expect(output).toEqual({
      'lk.pii.keyterms': ['LiveKit', 'Acme'],
      nested: { detector: 'Detector(model=m)', flags: [true, 1, 2.5, null] },
    });
    assertReportSafe(output);
  });

  it('reports custom text transforms by class, not by source', () => {
    // a `ttsTextTransforms` entry can be a function; its body is customer code
    const session = new AgentSession({
      ttsTextTransforms: ['filter_markdown', (text) => text],
    });
    const serialized = serializeSessionOptions(session.sessionOptions);

    expect(serialized.ttsTextTransforms).toEqual(['filter_markdown', 'Function']);
    assertReportSafe(serialized);
  });
});

describe('setupCloudTracer default provider resource', () => {
  let provider: NodeTracerProvider | undefined;
  let prevKey: string | undefined;
  let prevSecret: string | undefined;

  beforeEach(() => {
    prevKey = process.env.LIVEKIT_API_KEY;
    prevSecret = process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_API_KEY = 'devkey';
    process.env.LIVEKIT_API_SECRET = 'secretsecretsecretsecretsecretsecret';
  });

  afterEach(async () => {
    await provider?.shutdown();
    vi.restoreAllMocks();
    otelContext.disable();
    trace.disable();
    if (prevKey === undefined) delete process.env.LIVEKIT_API_KEY;
    else process.env.LIVEKIT_API_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.LIVEKIT_API_SECRET;
    else process.env.LIVEKIT_API_SECRET = prevSecret;
  });

  it('preserves default SDK attributes alongside LiveKit resource metadata', async () => {
    const exportedSpans: Parameters<OTLPTraceExporter['export']>[0] = [];
    vi.spyOn(OTLPTraceExporter.prototype, 'export').mockImplementation((spans, callback) => {
      exportedSpans.push(...spans);
      callback({ code: 0 });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await setupCloudTracer({
      roomId: 'room1',
      jobId: 'job1',
      observabilityUrl: 'https://example.livekit.cloud',
      enableLogs: false,
    });

    provider = tracer.getProvider() as NodeTracerProvider;
    const span = tracer.startSpan({ name: 'resource-test' });
    span.end();
    await provider.forceFlush();

    expect(exportedSpans).toHaveLength(1);
    expect(exportedSpans[0]!.resource.attributes).toMatchObject({
      'telemetry.sdk.language': 'nodejs',
      'telemetry.sdk.name': expect.any(String),
      'telemetry.sdk.version': expect.any(String),
      'service.name': 'livekit-agents',
      room_id: 'room1',
      job_id: 'job1',
    });
    // the framework-owned provider is built with the filtering processor attached, so the
    // setTracerProvider call that follows must not report redaction as uninstallable
    expect(warn.mock.calls.flat().join(' ')).not.toContain('PII redaction');
  });
});

/** Helper: extract a parent span ID from an OTel SDK 2.x readable span. */
function parentSpanId(span: unknown): string | undefined {
  return (span as { parentSpanContext?: { spanId: string } }).parentSpanContext?.spanId;
}

describe('DynamicTracer', () => {
  let exporter: InMemorySpanExporter;
  let provider: NodeTracerProvider;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    provider.register();
    setTracerProvider(provider);
  });

  afterEach(async () => {
    await provider.shutdown();
    otelContext.disable();
    trace.disable();
  });

  it('inherits the active OTel context as parent when no explicit context is passed', async () => {
    const outerTracer = provider.getTracer('test');

    await outerTracer.startActiveSpan('outer', async (outer) => {
      const child = tracer.startSpan({ name: 'child' });
      child.end();
      outer.end();
    });

    const spans = exporter.getFinishedSpans();
    const outerSpan = spans.find((s) => s.name === 'outer');
    const childSpan = spans.find((s) => s.name === 'child');

    expect(outerSpan).toBeDefined();
    expect(childSpan).toBeDefined();
    expect(parentSpanId(childSpan)).toBe(outerSpan!.spanContext().spanId);
  });
});

describe('register() set-once semantics', () => {
  let userExporter: InMemorySpanExporter;
  let userProvider: NodeTracerProvider;
  let cloudExporter: InMemorySpanExporter;
  let cloudProvider: NodeTracerProvider;

  beforeEach(() => {
    // Step 1: User registers their own provider (simulates NodeSDK.start())
    userExporter = new InMemorySpanExporter();
    userProvider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(userExporter)],
    });
    userProvider.register();

    // Step 2: LiveKit cloud calls register() + setTracerProvider() (simulates setupCloudTracer)
    cloudExporter = new InMemorySpanExporter();
    cloudProvider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(cloudExporter)],
    });
    cloudProvider.register(); // should be a no-op since user already registered
    setTracerProvider(cloudProvider); // sets LiveKit's internal DynamicTracer
  });

  afterEach(async () => {
    await userProvider.shutdown();
    await cloudProvider.shutdown();
    otelContext.disable();
    trace.disable();
  });

  it('second register() does not replace the global context manager', () => {
    // Create a span via the global provider and verify context propagation still works
    const globalTracer = trace.getTracer('test-global');
    let contextWorks = false;

    globalTracer.startActiveSpan('test', (span) => {
      const active = trace.getSpan(otelContext.active());
      contextWorks = active === span;
      span.end();
    });

    expect(contextWorks).toBe(true);
  });

  it('spans from global tracer land in user exporter, not cloud exporter', () => {
    const globalTracer = trace.getTracer('test-global');
    globalTracer.startActiveSpan('global-span', (span) => {
      span.end();
    });

    expect(userExporter.getFinishedSpans().map((s) => s.name)).toContain('global-span');
    expect(cloudExporter.getFinishedSpans().map((s) => s.name)).not.toContain('global-span');
  });

  it('LiveKit DynamicTracer spans land in cloud exporter', () => {
    const lkSpan = tracer.startSpan({ name: 'agent_session' });
    lkSpan.end();

    expect(cloudExporter.getFinishedSpans().map((s) => s.name)).toContain('agent_session');
  });

  it('LiveKit span inherits user parent context across providers', () => {
    const userTracer = userProvider.getTracer('user-app');

    userTracer.startActiveSpan('user-parent', (parent) => {
      // LiveKit creates a child span via its DynamicTracer
      const lkSpan = tracer.startSpan({ name: 'agent_session' });
      lkSpan.end();
      parent.end();
    });

    const userSpans = userExporter.getFinishedSpans();
    const cloudSpans = cloudExporter.getFinishedSpans();

    const userParent = userSpans.find((s) => s.name === 'user-parent')!;
    const lkSession = cloudSpans.find((s) => s.name === 'agent_session')!;

    expect(userParent).toBeDefined();
    expect(lkSession).toBeDefined();

    // Same trace ID — they're part of the same distributed trace
    expect(lkSession.spanContext().traceId).toBe(userParent.spanContext().traceId);

    // LK span is a child of the user's parent span
    expect(parentSpanId(lkSession)).toBe(userParent.spanContext().spanId);
  });
});

describe('setupCloudTracer with a user-configured provider', () => {
  let userExporter: InMemorySpanExporter;
  let userProvider: NodeTracerProvider;
  let prevKey: string | undefined;
  let prevSecret: string | undefined;

  beforeEach(() => {
    prevKey = process.env.LIVEKIT_API_KEY;
    prevSecret = process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_API_KEY = 'devkey';
    process.env.LIVEKIT_API_SECRET = 'secretsecretsecretsecretsecretsecret';

    userExporter = new InMemorySpanExporter();
    userProvider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(userExporter)],
    });
    userProvider.register();
    setTracerProvider(userProvider);
  });

  afterEach(async () => {
    await userProvider.shutdown();
    vi.restoreAllMocks();
    otelContext.disable();
    trace.disable();
    // Assigning undefined to process.env.X stores the string "undefined"; delete instead so
    // env vars that were originally unset stay unset for later tests.
    if (prevKey === undefined) delete process.env.LIVEKIT_API_KEY;
    else process.env.LIVEKIT_API_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.LIVEKIT_API_SECRET;
    else process.env.LIVEKIT_API_SECRET = prevSecret;
  });

  it('does not replace the user provider (attaches the cloud exporter to it instead)', async () => {
    const registeredProcessors: SpanProcessor[] = [];
    setTracerProvider(userProvider, {
      registerSpanProcessor: (processor) => registeredProcessors.push(processor),
      metadata: { 'lk.redaction.enabled': true },
    });

    await setupCloudTracer({
      roomId: 'room1',
      jobId: 'job1',
      observabilityUrl: 'https://example.livekit.cloud',
      agentName: 'my-agent',
      enableTraces: true,
      enableLogs: false,
    });

    // No span is created/ended here so the newly attached cloud BatchSpanProcessor has
    // nothing to flush over the network on shutdown.
    expect(tracer.getProvider()).toBe(userProvider);
    // setTracerProvider registers the user metadata processor, the in-process PII stripper
    // and the loop monitor's blocked-span tracker; setupCloudTracer registers the session
    // metadata processor plus the built-in (SDK 2.x) cloud exporter.
    expect(registeredProcessors).toHaveLength(5);
    expect(registeredProcessors[1]).toBeInstanceOf(PIIFilteringSpanProcessor);
    const setAttributes = vi.fn();
    registeredProcessors[3]!.onStart({ setAttributes } as never, otelContext.active());
    // agent_name rides the session metadata so spans (and logs) carry it even on
    // the custom-provider path, where the resource is left untouched.
    expect(setAttributes).toHaveBeenCalledWith({
      room_id: 'room1',
      job_id: 'job1',
      'lk.agent_name': 'my-agent',
    });
    expect(registeredProcessors[4]).toBeInstanceOf(BatchSpanProcessor);
  });

  it('passes the gated exporter to a user-supplied cloud processor factory', async () => {
    const registeredProcessors: SpanProcessor[] = [];
    let factoryProcessor: SimpleSpanProcessor | undefined;
    const createCloudSpanProcessor = vi.fn((options: CloudSpanProcessorOptions) => {
      factoryProcessor = new SimpleSpanProcessor(options.exporter);
      return factoryProcessor;
    });
    setTracerProvider(userProvider, {
      registerSpanProcessor: (processor) => registeredProcessors.push(processor),
      createCloudSpanProcessor,
    });

    await setupCloudTracer({
      roomId: 'room1',
      jobId: 'job1',
      observabilityUrl: 'https://example.livekit.cloud',
      enableTraces: true,
      enableLogs: false,
    });

    expect(createCloudSpanProcessor).toHaveBeenCalledOnce();
    // the PII stripper, the loop monitor's blocked-span tracker, the session metadata
    // processor, then the factory's cloud processor
    expect(registeredProcessors).toHaveLength(4);
    expect(registeredProcessors[0]).toBeInstanceOf(PIIFilteringSpanProcessor);
    expect(registeredProcessors[3]).toBe(factoryProcessor);
  });

  it('requires registerSpanProcessor and never calls addSpanProcessor', async () => {
    const addSpanProcessor = vi.fn();
    Object.defineProperty(userProvider, 'addSpanProcessor', { value: addSpanProcessor });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setTracerProvider(userProvider, { metadata: { custom: true } });

    await setupCloudTracer({
      roomId: 'room1',
      jobId: 'job1',
      observabilityUrl: 'https://example.livekit.cloud',
      enableTraces: true,
      enableLogs: false,
    });

    expect(tracer.getProvider()).toBe(userProvider);
    expect(addSpanProcessor).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('registerSpanProcessor'));
  });

  it('warns when a cloud processor factory is supplied without a usable registrar', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    setTracerProvider(userProvider, {
      createCloudSpanProcessor: () => new SimpleSpanProcessor(new InMemorySpanExporter()),
    });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ignoring createCloudSpanProcessor'));
  });

  it('preserves a custom provider when no processor registrar is available', async () => {
    setTracerProvider(userProvider);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await setupCloudTracer({
      roomId: 'room1',
      jobId: 'job1',
      observabilityUrl: 'https://example.livekit.cloud',
      enableTraces: true,
      enableLogs: false,
    });

    expect(tracer.getProvider()).toBe(userProvider);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('registerSpanProcessor'));
  });
});

/** Captures the records each scope's log exporter sends, keyed by scope name. */
function captureExportsByScope(): Record<string, SimpleLogRecord[]> {
  const exports: Record<string, SimpleLogRecord[]> = {};
  vi.spyOn(SimpleOTLPHttpLogExporter.prototype, 'export').mockImplementation(function (records) {
    const { scopeName } = (this as unknown as { config: { scopeName: string } }).config;
    exports[scopeName] = [...(exports[scopeName] ?? []), ...records];
    return Promise.resolve();
  });
  return exports;
}

function makeReport(recordingOptions: SessionReport['options']['recordingOptions']): SessionReport {
  return {
    jobId: 'job1',
    roomId: 'room1',
    room: 'room-name',
    options: { recordingOptions },
    events: [],
    chatHistory: ChatContext.empty(),
    enableRecording: true,
    startedAt: 1_700_000_000_000,
    timestamp: 1_700_000_001_000,
  };
}

function fakeClientRequest(): ClientRequest {
  const request = new EventEmitter() as ClientRequest;
  request.destroy = vi.fn(() => request);
  return request;
}

function mockSuccessfulFormSubmit() {
  return vi.spyOn(FormData.prototype, 'submit').mockImplementation(function submit() {
    const request = fakeClientRequest();
    const res = new PassThrough() as PassThrough & {
      statusCode: number;
      statusMessage: string;
      resume: () => PassThrough;
    };
    res.statusCode = 200;
    res.statusMessage = 'OK';
    res.resume = () => {
      process.nextTick(() => res.emit('end'));
      return res;
    };
    queueMicrotask(() => request.emit('response', res));
    return request;
  });
}

function getMultipartBuffer(formData: FormData, name: string): Buffer {
  const streams = (formData as unknown as { _streams: unknown[] })._streams;
  const index = streams.findIndex(
    (stream) => typeof stream === 'string' && stream.includes(`name="${name}"`),
  );
  const value = streams[index + 1];
  if (!Buffer.isBuffer(value)) {
    throw new Error(`multipart part ${name} was not a Buffer`);
  }
  return value;
}

describe('uploadSessionReport metadata', () => {
  let prevKey: string | undefined;
  let prevSecret: string | undefined;

  beforeEach(() => {
    prevKey = process.env.LIVEKIT_API_KEY;
    prevSecret = process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_API_KEY = 'devkey';
    process.env.LIVEKIT_API_SECRET = 'secretsecretsecretsecretsecretsecret';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevKey === undefined) delete process.env.LIVEKIT_API_KEY;
    else process.env.LIVEKIT_API_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.LIVEKIT_API_SECRET;
    else process.env.LIVEKIT_API_SECRET = prevSecret;
  });

  it('includes the SDK version, simulation, and redaction metadata on exported session-report logs', async () => {
    const exportSpy = vi
      .spyOn(SimpleOTLPHttpLogExporter.prototype, 'export')
      .mockResolvedValue(undefined);

    await uploadSessionReport({
      agentName: 'agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report: makeReport({
        audio: false,
        traces: true,
        logs: false,
        transcript: false,
        redaction: false,
      }),
      metadata: {
        'lk.simulation.enabled': true,
        'lk.redaction.enabled': true,
      },
    });

    const records = exportSpy.mock.calls[0]?.[0] ?? [];
    expect(records[0]?.attributes).toMatchObject({
      sdk_version: version,
      'lk.simulation.enabled': true,
      'lk.redaction.enabled': true,
    });
    expect(records[0]?.attributes).not.toHaveProperty('session.simulation');
  });

  it('marks session keyterms as PII in exported session-report logs', async () => {
    const exportSpy = vi
      .spyOn(SimpleOTLPHttpLogExporter.prototype, 'export')
      .mockResolvedValue(undefined);
    const keytermsOptions = {
      keyterms: ['Acme Corp'],
      keytermDetection: { enabled: false },
    };
    const report = makeReport({
      audio: false,
      traces: true,
      logs: false,
      transcript: false,
      redaction: false,
    });
    report.options = { ...report.options, keytermsOptions };

    await uploadSessionReport({
      agentName: 'agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report,
    });

    const records = exportSpy.mock.calls[0]?.[0] ?? [];
    const serializedOptions = records[0]?.attributes['session.options'] as Record<string, unknown>;
    const serializedKeytermsOptions = serializedOptions.keytermsOptions as Record<string, unknown>;
    expect(serializedKeytermsOptions['lk.pii.keyterms']).toEqual(['Acme Corp']);
    expect(serializedKeytermsOptions).not.toHaveProperty('keyterms');
    expect(serializedKeytermsOptions.keytermDetection).toEqual({ enabled: false });
    expect(keytermsOptions.keyterms).toEqual(['Acme Corp']);
  });

  it('uses Python-compatible room and agent_name fields in exported session-report logs', async () => {
    let scopeAttributes: Record<string, unknown> | undefined;
    let records: Parameters<SimpleOTLPHttpLogExporter['export']>[0] = [];
    vi.spyOn(SimpleOTLPHttpLogExporter.prototype, 'export').mockImplementation(function (value) {
      records = value;
      scopeAttributes = (
        this as unknown as { config: { scopeAttributes?: Record<string, unknown> } }
      ).config.scopeAttributes;
      return Promise.resolve();
    });

    await uploadSessionReport({
      agentName: 'customer agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report: makeReport({
        audio: false,
        traces: true,
        logs: false,
        transcript: false,
        redaction: false,
      }),
    });

    expect(scopeAttributes).toMatchObject({ room: 'room-name' });
    expect(scopeAttributes).not.toHaveProperty('lk.pii.room_name');
    expect(records[0]?.attributes).toMatchObject({
      agent_name: 'customer agent',
    });
    expect(records[0]?.attributes).not.toHaveProperty('lk.pii.agent_name');
  });

  it('sets job, simulation, and redaction fields on the multipart recording header', async () => {
    vi.spyOn(SimpleOTLPHttpLogExporter.prototype, 'export').mockResolvedValue(undefined);
    const submitSpy = mockSuccessfulFormSubmit();

    await uploadSessionReport({
      agentName: 'agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report: makeReport({
        audio: false,
        traces: false,
        logs: false,
        transcript: true,
        redaction: true,
      }),
      metadata: {
        'lk.simulation.enabled': true,
        'lk.redaction.enabled': true,
      },
    });

    const formData = submitSpy.mock.instances[0] as FormData;
    const header = MetricsRecordingHeader.fromBinary(getMultipartBuffer(formData, 'header'));
    expect(header.jobId).toBe('job1');
    expect(header.simulated).toBe(true);
    expect(header.redactionEnabled).toBe(true);
  });

  it('sends the trimmed session report as the session summary', async () => {
    vi.spyOn(SimpleOTLPHttpLogExporter.prototype, 'export').mockResolvedValue(undefined);
    const submitSpy = mockSuccessfulFormSubmit();
    const report = makeReport({
      audio: false,
      traces: false,
      logs: false,
      transcript: true,
      redaction: false,
    });
    report.agentName = 'support';
    report.duration = 12_500.5;
    report.audioRecordingPath = '/tmp/recording.ogg';
    report.chatHistory.addMessage({ role: 'user', content: 'hi' });
    report.events = [createCloseEvent(CloseReason.PARTICIPANT_DISCONNECTED)];

    await uploadSessionReport({
      agentName: 'support',
      observabilityUrl: 'https://example.livekit.cloud',
      report,
    });

    const formData = submitSpy.mock.instances[0] as FormData;
    const header = MetricsRecordingHeader.fromBinary(getMultipartBuffer(formData, 'header'));
    expect(header.duration).toBe(12_501n);
    const expected = sessionReportToJSON(report, {
      includeChatHistory: false,
      includeEvents: false,
    });
    const summary = JSON.parse(header.sessionSummary);
    expect(summary).toEqual(JSON.parse(JSON.stringify(expected)));
    expect(summary.duration_ms).toBe(Number(header.duration));
  });

  it('fills a missing report agentName from the upload', async () => {
    vi.spyOn(SimpleOTLPHttpLogExporter.prototype, 'export').mockResolvedValue(undefined);
    const submitSpy = mockSuccessfulFormSubmit();
    const report = makeReport({
      audio: false,
      traces: false,
      logs: false,
      transcript: true,
      redaction: false,
    });
    report.agentName = undefined;

    await uploadSessionReport({
      agentName: 'support',
      observabilityUrl: 'https://example.livekit.cloud',
      report,
    });

    const formData = submitSpy.mock.instances[0] as FormData;
    const header = MetricsRecordingHeader.fromBinary(getMultipartBuffer(formData, 'header'));
    expect(JSON.parse(header.sessionSummary).agent_name).toBe('support');
    expect(report.agentName).toBeUndefined();
  });

  it("fills the session summary's tags from the tagger", async () => {
    vi.spyOn(SimpleOTLPHttpLogExporter.prototype, 'export').mockResolvedValue(undefined);
    const submitSpy = mockSuccessfulFormSubmit();
    const tagger = new Tagger();
    tagger.add('voicemail:true');
    tagger.success();
    tagger.add('unicode:😀');
    tagger.add('unicode:\uE000');

    await uploadSessionReport({
      agentName: 'support',
      observabilityUrl: 'https://example.livekit.cloud',
      report: makeReport({
        audio: false,
        traces: false,
        logs: false,
        transcript: true,
        redaction: false,
      }),
      tagger,
    });

    const formData = submitSpy.mock.instances[0] as FormData;
    const header = MetricsRecordingHeader.fromBinary(getMultipartBuffer(formData, 'header'));
    expect(JSON.parse(header.sessionSummary).tags).toEqual([
      'lk.success',
      'unicode:\uE000',
      'unicode:😀',
      'voicemail:true',
    ]);
  });

  it("keeps the report's own tags in the session summary", async () => {
    vi.spyOn(SimpleOTLPHttpLogExporter.prototype, 'export').mockResolvedValue(undefined);
    const submitSpy = mockSuccessfulFormSubmit();
    const tagger = new Tagger();
    tagger.add('added-after-the-report');
    const report = makeReport({
      audio: false,
      traces: false,
      logs: false,
      transcript: true,
      redaction: false,
    });
    report.tags = ['language:es'];

    await uploadSessionReport({
      agentName: 'support',
      observabilityUrl: 'https://example.livekit.cloud',
      report,
      tagger,
    });

    const formData = submitSpy.mock.instances[0] as FormData;
    const header = MetricsRecordingHeader.fromBinary(getMultipartBuffer(formData, 'header'));
    expect(JSON.parse(header.sessionSummary).tags).toEqual(['language:es']);
  });

  it('returns before exporting when only redaction is enabled', async () => {
    const exportSpy = vi
      .spyOn(SimpleOTLPHttpLogExporter.prototype, 'export')
      .mockResolvedValue(undefined);
    const submitSpy = mockSuccessfulFormSubmit();

    await uploadSessionReport({
      agentName: 'agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report: makeReport({
        audio: false,
        traces: false,
        logs: false,
        transcript: false,
        redaction: true,
      }),
      metadata: { 'lk.redaction.enabled': true },
    });

    expect(exportSpy).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it('warns and uploads without audio when the recording file cannot be read', async () => {
    const readError = new Error('ENOENT');
    vi.spyOn(fs, 'readFile').mockRejectedValue(readError);
    const warn = vi.spyOn(log(), 'warn').mockImplementation(() => undefined);
    const debug = vi.spyOn(log(), 'debug').mockImplementation(() => undefined);
    vi.spyOn(SimpleOTLPHttpLogExporter.prototype, 'export').mockResolvedValue(undefined);
    const submitSpy = mockSuccessfulFormSubmit();

    await uploadSessionReport({
      agentName: 'agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report: {
        ...makeReport({
          audio: true,
          traces: false,
          logs: false,
          transcript: true,
          redaction: false,
        }),
        audioRecordingPath: '/tmp/missing-recording.ogg',
        audioRecordingStartedAt: 1_700_000_000_000,
      },
    });

    expect(warn).toHaveBeenCalledWith(
      'failed to read audio recording; uploading the session report without audio',
    );
    expect(debug).toHaveBeenCalledWith(
      { error: readError, path: '/tmp/missing-recording.ogg' },
      'failed to read audio recording',
    );
    expect(submitSpy).toHaveBeenCalledTimes(1);
    const formData = submitSpy.mock.instances[0] as FormData;
    const streams = (formData as unknown as { _streams: unknown[] })._streams;
    expect(streams.some((part) => typeof part === 'string' && part.includes('name="audio"'))).toBe(
      false,
    );
  });

  it('sends sorted custom and outcome tags as session.tags on the session report', async () => {
    const exports = captureExportsByScope();
    const tagger = new Tagger();
    tagger.add('voicemail:true');
    tagger.success();
    tagger.add('language:es');
    tagger.add('unicode:😀');
    tagger.add('unicode:\uE000');

    await uploadSessionReport({
      agentName: 'agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report: makeReport({
        audio: false,
        traces: true,
        logs: false,
        transcript: false,
        redaction: false,
      }),
      tagger,
    });

    const sessionReport = exports.chat_history?.[0];
    expect(sessionReport?.body).toBe('session report');
    expect(sessionReport?.attributes['session.tags']).toEqual([
      'language:es',
      'lk.success',
      'unicode:\uE000',
      'unicode:😀',
      'voicemail:true',
    ]);
  });

  it('omits session.tags when the session has no tags', async () => {
    const exports = captureExportsByScope();

    await uploadSessionReport({
      agentName: 'agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report: makeReport({
        audio: false,
        traces: true,
        logs: false,
        transcript: false,
        redaction: false,
      }),
      tagger: new Tagger(),
    });

    expect(exports.chat_history?.[0]?.attributes).not.toHaveProperty('session.tags');
    expect(exports).not.toHaveProperty('evaluations');
  });

  it('emits the outcome under evaluations when the outcome has no reason', async () => {
    const exports = captureExportsByScope();
    const tagger = new Tagger();
    tagger.success();

    await uploadSessionReport({
      agentName: 'agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report: makeReport({
        audio: false,
        traces: true,
        logs: false,
        transcript: false,
        redaction: false,
      }),
      tagger,
    });

    const outcome = exports.evaluations?.[0];
    expect(outcome?.body).toBe('outcome');
    expect(outcome?.attributes.outcome).toEqual({ outcome: 'success' });
    expect(outcome?.severityNumber).toBe(SeverityNumber.UNSPECIFIED);
    expect(outcome?.severityText).toBe('unspecified');
  });

  it('emits a failed outcome with its reason at error severity', async () => {
    const exports = captureExportsByScope();
    const tagger = new Tagger();
    tagger.fail('Appointment was not booked');

    await uploadSessionReport({
      agentName: 'agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report: makeReport({
        audio: false,
        traces: true,
        logs: false,
        transcript: false,
        redaction: false,
      }),
      tagger,
    });

    const outcome = exports.evaluations?.[0];
    expect(outcome?.attributes.outcome).toEqual({
      outcome: 'fail',
      reason: 'Appointment was not booked',
    });
    expect(outcome?.severityNumber).toBe(SeverityNumber.ERROR);
    expect(outcome?.severityText).toBe('error');
  });

  it('exports the same outcome snapshot when tags change during the session report upload', async () => {
    const tagger = new Tagger();
    tagger.success('booking complete');
    const exportSpy = vi
      .spyOn(SimpleOTLPHttpLogExporter.prototype, 'export')
      .mockImplementationOnce(async () => {
        tagger.fail('later failure');
      })
      .mockResolvedValue(undefined);

    await uploadSessionReport({
      agentName: 'agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report: makeReport({
        audio: false,
        traces: true,
        logs: false,
        transcript: false,
        redaction: false,
      }),
      tagger,
    });

    expect(exportSpy.mock.calls[0]?.[0][0]?.attributes['session.tags']).toEqual(['lk.success']);
    expect(exportSpy.mock.calls[1]?.[0][0]?.attributes.outcome).toEqual({
      outcome: 'success',
      reason: 'booking complete',
    });
  });

  it('logs a failed outcome upload and still uploads the recording', async () => {
    const outcomeError = new Error('OTLP log export failed: 503 Service Unavailable');
    vi.spyOn(SimpleOTLPHttpLogExporter.prototype, 'export').mockImplementation(function () {
      const { scopeName } = (this as unknown as { config: { scopeName: string } }).config;
      return scopeName === 'evaluations' ? Promise.reject(outcomeError) : Promise.resolve();
    });
    const error = vi.spyOn(log(), 'error').mockImplementation(() => undefined);
    const submitSpy = mockSuccessfulFormSubmit();
    const tagger = new Tagger();
    tagger.fail('Appointment was not booked');

    await uploadSessionReport({
      agentName: 'agent',
      observabilityUrl: 'https://example.livekit.cloud',
      report: makeReport({
        audio: false,
        traces: false,
        logs: false,
        transcript: true,
        redaction: false,
      }),
      tagger,
    });

    expect(error).toHaveBeenCalledWith(
      { error: outcomeError },
      'failed to upload the session outcome',
    );
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });
});

describe('setupCloudTracer resource identity (fresh provider)', () => {
  let prevKey: string | undefined;
  let prevSecret: string | undefined;
  let prevOtelAttrs: string | undefined;
  let prevAgentId: string | undefined;
  let prevDeployment: string | undefined;

  // OTel 2.x providers no longer expose their resource; read it off a probe
  // span (started but never ended, so nothing is enqueued for export).
  const providerResourceAttrs = () => {
    const provider = tracer.getProvider();
    expect(provider).toBeInstanceOf(NodeTracerProvider);
    const span = provider.getTracer('resource-probe').startSpan('probe');
    return (span as unknown as ReadableSpan).resource.attributes;
  };

  beforeEach(() => {
    prevKey = process.env.LIVEKIT_API_KEY;
    prevSecret = process.env.LIVEKIT_API_SECRET;
    prevOtelAttrs = process.env.OTEL_RESOURCE_ATTRIBUTES;
    prevAgentId = process.env.LIVEKIT_AGENT_ID;
    prevDeployment = process.env.LIVEKIT_AGENT_DEPLOYMENT;
    process.env.LIVEKIT_API_KEY = 'devkey';
    process.env.LIVEKIT_API_SECRET = 'secretsecretsecretsecretsecretsecret';
    // Start with no identity env vars so each test controls them explicitly.
    delete process.env.LIVEKIT_AGENT_ID;
    delete process.env.LIVEKIT_AGENT_DEPLOYMENT;
    // no user-configured provider: reset the module tracer to the API proxy so
    // setupCloudTracer takes the fresh-provider path
    setTracerProvider(new ProxyTracerProvider());
  });

  afterEach(async () => {
    const provider = tracer.getProvider();
    // No span is created/ended in these tests, so shutting down the cloud
    // BatchSpanProcessor has nothing to flush over the network.
    if (provider instanceof NodeTracerProvider) {
      await provider.shutdown();
    }
    otelContext.disable();
    trace.disable();
    if (prevKey === undefined) delete process.env.LIVEKIT_API_KEY;
    else process.env.LIVEKIT_API_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.LIVEKIT_API_SECRET;
    else process.env.LIVEKIT_API_SECRET = prevSecret;
    if (prevOtelAttrs === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES;
    else process.env.OTEL_RESOURCE_ATTRIBUTES = prevOtelAttrs;
    if (prevAgentId === undefined) delete process.env.LIVEKIT_AGENT_ID;
    else process.env.LIVEKIT_AGENT_ID = prevAgentId;
    if (prevDeployment === undefined) delete process.env.LIVEKIT_AGENT_DEPLOYMENT;
    else process.env.LIVEKIT_AGENT_DEPLOYMENT = prevDeployment;
  });

  it('stamps lk.agent_name and merges OTEL_RESOURCE_ATTRIBUTES, explicit attrs winning', async () => {
    process.env.OTEL_RESOURCE_ATTRIBUTES =
      'lk.cloud_agent_id=CA_test,lk.agent_name=env-name,lk.deployment_id=v42';

    await setupCloudTracer({
      roomId: 'room1',
      jobId: 'job1',
      observabilityUrl: 'https://example.livekit.cloud',
      agentName: 'sdk-name',
      enableTraces: true,
      enableLogs: false,
    });

    const attrs = providerResourceAttrs();
    expect(attrs['lk.cloud_agent_id']).toBe('CA_test');
    expect(attrs['lk.deployment_id']).toBe('v42');
    expect(attrs['lk.agent_name']).toBe('sdk-name'); // explicit beats env on collision
    expect(attrs['room_id']).toBe('room1');
    expect(attrs['job_id']).toBe('job1');
  });

  it('omits lk.agent_name for default dispatch (empty name)', async () => {
    await setupCloudTracer({
      roomId: 'room2',
      jobId: 'job2',
      observabilityUrl: 'https://example.livekit.cloud',
      agentName: '',
      enableTraces: true,
      enableLogs: false,
    });

    const attrs = providerResourceAttrs();
    expect(attrs['lk.agent_name']).toBeUndefined();
    expect(attrs['room_id']).toBe('room2');
  });

  it('stamps lk.cloud_agent_id / lk.deployment_id from the LiveKit Cloud env vars', async () => {
    process.env.LIVEKIT_AGENT_ID = 'CA_test';
    process.env.LIVEKIT_AGENT_DEPLOYMENT = 'canary';

    await setupCloudTracer({
      roomId: 'room3',
      jobId: 'job3',
      observabilityUrl: 'https://example.livekit.cloud',
      agentName: '',
      enableTraces: true,
      enableLogs: false,
    });

    const attrs = providerResourceAttrs();
    expect(attrs['lk.cloud_agent_id']).toBe('CA_test');
    expect(attrs['lk.deployment_id']).toBe('canary');
  });

  it('LIVEKIT_AGENT_ID wins over a matching OTEL_RESOURCE_ATTRIBUTES key', async () => {
    process.env.LIVEKIT_AGENT_ID = 'CA_env';
    process.env.OTEL_RESOURCE_ATTRIBUTES = 'lk.cloud_agent_id=CA_other,custom.attr=keep';

    await setupCloudTracer({
      roomId: 'room4',
      jobId: 'job4',
      observabilityUrl: 'https://example.livekit.cloud',
      agentName: '',
      enableTraces: true,
      enableLogs: false,
    });

    const attrs = providerResourceAttrs();
    expect(attrs['lk.cloud_agent_id']).toBe('CA_env'); // env-provided value wins
    expect(attrs['custom.attr']).toBe('keep'); // other attributes preserved
  });

  it('omits identity attrs when the env vars are unset', async () => {
    await setupCloudTracer({
      roomId: 'room5',
      jobId: 'job5',
      observabilityUrl: 'https://example.livekit.cloud',
      agentName: '',
      enableTraces: true,
      enableLogs: false,
    });

    const attrs = providerResourceAttrs();
    expect(attrs['lk.cloud_agent_id']).toBeUndefined();
    expect(attrs['lk.deployment_id']).toBeUndefined();
  });

  it('omits lk.deployment_id for the production deployment (empty value)', async () => {
    process.env.LIVEKIT_AGENT_ID = 'CA_test';
    process.env.LIVEKIT_AGENT_DEPLOYMENT = '';

    await setupCloudTracer({
      roomId: 'room6',
      jobId: 'job6',
      observabilityUrl: 'https://example.livekit.cloud',
      agentName: '',
      enableTraces: true,
      enableLogs: false,
    });

    const attrs = providerResourceAttrs();
    expect(attrs['lk.cloud_agent_id']).toBe('CA_test');
    expect(attrs['lk.deployment_id']).toBeUndefined();
  });
});
