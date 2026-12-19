import { createLog } from 'basalt-server/telemetry'

/** The server's log line: the console line and one OpenTelemetry record in the active trace. Router lines stay on the console. */
export const log = createLog({ scope: 'linewatch-app' })
