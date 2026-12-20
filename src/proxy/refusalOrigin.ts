import { hostname } from "node:os"

/**
 * Which Meridian refused a request, carried as `error.decided_by` on every
 * refusal and said in its message. See `profiles-routing.spec.md`.
 */
export interface RefusalOrigin {
  readonly machine: string
  readonly instance: string | null
  readonly port: number | null
}

const named = (value: string | undefined): string | null => value?.trim() || null

/** Read at refusal time: `MERIDIAN_MACHINE` over the OS hostname, `MERIDIAN_INSTANCE` or none, and the configured port (0 is unbound). */
export function refusalOrigin(
  port: number | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  host: string = hostname(),
): RefusalOrigin {
  return {
    machine: named(env.MERIDIAN_MACHINE) ?? host,
    instance: named(env.MERIDIAN_INSTANCE),
    port: port ? port : null,
  }
}

/** `(decided by Meridian dev on m4max, port 3457)` */
export function decidedByNote(origin: RefusalOrigin): string {
  const instance = origin.instance ? ` ${origin.instance}` : ""
  const port = origin.port !== null ? `, port ${origin.port}` : ""
  return `(decided by Meridian${instance} on ${origin.machine}${port})`
}
