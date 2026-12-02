import { randomUUID } from "node:crypto";
import type {
  AgentTraceRecorder,
  TraceEventEnvelope,
  TraceEventInput,
  TraceIdentity,
  TraceMaterialReference,
  TraceRecordOptions,
  TraceSink,
} from "./types.js";

/** Allocates ordered envelopes for one run and delegates storage to an injected sink. */
export class RunTraceRecorder implements AgentTraceRecorder {
  private sequence = 0;
  readonly identity: TraceIdentity;

  constructor(
    identity: TraceIdentity,
    private readonly sink: TraceSink,
  ) {
    this.identity = { ...identity };
  }

  get captureLevel(): "standard" | "full" | undefined {
    return this.sink.captureLevel;
  }

  record(event: TraceEventInput, options?: TraceRecordOptions): void {
    const envelope: TraceEventEnvelope = {
      version: 1,
      eventId: randomUUID(),
      sequence: ++this.sequence,
      observedAt: new Date().toISOString(),
      monotonicNanoseconds: process.hrtime.bigint().toString(),
      component: event.component,
      type: event.type,
      identity: { ...this.identity, ...event.identity },
      payload: event.payload,
    };
    this.sink.record(envelope, options);
  }

  // AgentRuntime calls this through the optional AgentTraceRecorder contract.
  // fallow-ignore-next-line unused-class-member
  fork(identity: TraceIdentity): AgentTraceRecorder {
    return new RunTraceRecorder(identity, this.sink);
  }

  captureMaterial(value: unknown): TraceMaterialReference | undefined {
    return this.sink.captureMaterial?.(value);
  }
}
