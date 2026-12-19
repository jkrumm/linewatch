/**
 * A hand-rolled OTLP/HTTP JSON encoder; the transport is basalt-server's sender. The
 * wire format needed here is two request bodies (gauges and log records), so this is
 * smaller than pulling in the OpenTelemetry SDK and its transitive tree, and it
 * carries no global state.
 *
 * The receiver is the host's own collector on loopback, which owns the key,
 * `host.name` and the on-disk queue. This file never sees either.
 */

import { createOtlpSender } from 'basalt-server/telemetry'

export type AttrValue = string | number | boolean
/** `null` and `undefined` drop the attribute: absent means unknown, never a default. */
export type Attrs = Record<string, AttrValue | null | undefined>

/** One gauge reading at the row's own instant, never the export instant. */
export interface Point {
  name: string
  /** UCUM-style unit, carried as OTLP metric metadata. */
  unit: string
  tsMs: number
  value: number
  attrs: Attrs
}

/** One log record: an event name, the evidence as attributes, at the row's own instant. */
export interface LogEvent {
  name: string
  tsMs: number
  severity: 'INFO' | 'WARN'
  attrs: Attrs
}

export interface Batch {
  points: Point[]
  logs: LogEvent[]
}

export interface Sink {
  /** Resolves once the agent has accepted the batch; rejects otherwise. */
  send(batch: Batch): Promise<void>
}

export type Resource = Record<string, string>

type AnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }

interface KeyValue {
  key: string
  value: AnyValue
}

function anyValue(value: AttrValue): AnyValue {
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'boolean') return { boolValue: value }
  return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }
}

function encodeAttrs(attrs: Attrs): KeyValue[] {
  const out: KeyValue[] = []
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) continue
    if (typeof value === 'number' && !Number.isFinite(value)) continue
    out.push({ key, value: anyValue(value) })
  }
  return out
}

/** OTLP/JSON carries 64-bit times as decimal strings; ms × 1e6 stays exact in BigInt. */
function nanos(tsMs: number): string {
  return (BigInt(Math.trunc(tsMs)) * 1_000_000n).toString()
}

const SCOPE = { name: 'linewatch' }

function resourceOf(resource: Resource) {
  return { attributes: encodeAttrs(resource) }
}

/** Points grouped per metric (name + unit), every point as a double gauge. */
export function encodeMetrics(resource: Resource, points: Point[]) {
  const byMetric = new Map<string, { name: string; unit: string; dataPoints: unknown[] }>()
  for (const point of points) {
    if (!Number.isFinite(point.value)) continue
    const key = `${point.name}\u0000${point.unit}`
    let metric = byMetric.get(key)
    if (!metric) {
      metric = { name: point.name, unit: point.unit, dataPoints: [] }
      byMetric.set(key, metric)
    }
    metric.dataPoints.push({
      timeUnixNano: nanos(point.tsMs),
      asDouble: point.value,
      attributes: encodeAttrs(point.attrs),
    })
  }
  return {
    resourceMetrics: [
      {
        resource: resourceOf(resource),
        scopeMetrics: [
          {
            scope: SCOPE,
            metrics: [...byMetric.values()].map((metric) => ({
              name: metric.name,
              unit: metric.unit,
              gauge: { dataPoints: metric.dataPoints },
            })),
          },
        ],
      },
    ],
  }
}

const SEVERITY = { INFO: 9, WARN: 13 } as const

export function encodeLogs(resource: Resource, logs: LogEvent[]) {
  return {
    resourceLogs: [
      {
        resource: resourceOf(resource),
        scopeLogs: [
          {
            scope: SCOPE,
            logRecords: logs.map((log) => ({
              timeUnixNano: nanos(log.tsMs),
              severityNumber: SEVERITY[log.severity],
              severityText: log.severity,
              body: { stringValue: log.name },
              attributes: encodeAttrs({ 'event.name': log.name, ...log.attrs }),
            })),
          },
        ],
      },
    ],
  }
}

/**
 * Sends through basalt-server's `createOtlpSender`: it owns the POST, the 10 s timeout,
 * the in-flight cap and the no-redirect rule. A 2xx is acceptance: from there the agent's
 * disk queue owns the data. A partial rejection is warned, not retried — the same bytes
 * would be rejected again, and holding the cursor back would stall every row behind it.
 * Anything else rejects `send`, which holds the cursor.
 */
export class OtlpHttpSink implements Sink {
  private readonly sender: ReturnType<typeof createOtlpSender>

  constructor(
    endpoint: string,
    private readonly resource: Resource,
  ) {
    // No maxBodyBytes: a probe batch is ~4k points, which is ~1 MB of JSON.
    this.sender = createOtlpSender({ endpoint, timeoutMs: 10_000, maxInFlight: 1 })
  }

  async send(batch: Batch): Promise<void> {
    if (batch.points.length > 0) {
      await this.post('metrics', encodeMetrics(this.resource, batch.points))
    }
    if (batch.logs.length > 0) {
      await this.post('logs', encodeLogs(this.resource, batch.logs))
    }
  }

  private async post(signal: 'metrics' | 'logs', body: unknown): Promise<void> {
    const path = `/v1/${signal}`
    const result = await this.sender.send({ signal, encoding: 'json', body: JSON.stringify(body) })
    switch (result.outcome) {
      case 'accepted':
        if (result.rejected !== undefined && result.rejected > 0) {
          const message = result.rejectedMessage ? `: ${result.rejectedMessage}` : ''
          console.warn(`[otlp] ${path} rejected ${result.rejected} items${message}`)
        }
        return
      case 'refused':
        throw new Error(`${path} answered ${result.status}`)
      case 'timeout':
      case 'unreachable':
        throw new Error(`${path} ${result.outcome}: ${result.error}`)
      default:
        throw new Error(`${path} not sent: ${result.outcome}`)
    }
  }
}
