/**
 * What a Claude card says about the sessions living on its account, from
 * `GET /profiles/sessions` (proxy/sessionPlacement.ts).
 *
 * Serialized with `.toString()` into the page's inline script (the
 * buildBadge.ts pattern), so it must stay self-contained.
 */

interface WindowRoom { readonly window: string; readonly capacity: number; readonly used: number; readonly committed: number; readonly free: number; readonly proven: boolean }
export interface AccountSessions {
  readonly residents: readonly { readonly key: string; readonly context: number; readonly lastAt: number }[]
  readonly windows: readonly WindowRoom[]
  readonly last24h: { readonly units: number; readonly movedUnits: number; readonly coldUnits: number }
}
export interface SessionsFact { readonly label: string; readonly value: string; readonly title: string }

export function sessionsFacts(account: AccountSessions | null | undefined, now: number): SessionsFact[] {
  if (!account) return []
  const share = (part: number, whole: number) => {
    const pct = whole > 0 ? 100 * Math.max(0, part) / whole : 0
    return (pct > 0 && pct < 9.95 ? pct.toFixed(1) : String(Math.round(pct))) + '%'
  }
  const name = (window: string) => window === 'five_hour' ? 'five hours' : 'week'
  const tightest = account.windows.slice().sort((a, b) => a.free / a.capacity - b.free / b.capacity)[0]
  const recent = account.residents.filter(r => now - r.lastAt < 3_600_000).length
  const facts: SessionsFact[] = []
  let value = String(account.residents.length)
  if (account.residents.length > 0) value += ' (' + recent + ' in the last hour)'
  if (tightest) {
    value += ' \u00b7 ' + share(tightest.committed, tightest.capacity) + ' of its ' + name(tightest.window) + ' set aside, '
      + (tightest.free > 0 ? share(tightest.free, tightest.capacity) + ' free' : 'nothing free')
      + (tightest.proven ? '' : ' (no recent reading)')
  }
  facts.push({
    label: 'Sessions', value,
    title: ['Sessions whose home is this account, seen in the last 24 hours. Set aside is what they are expected to use in the next five hours.']
      .concat(account.windows.map(w => name(w.window) + ': ' + share(w.used, w.capacity) + ' used, ' + share(w.committed, w.capacity) + ' set aside, ' + share(w.free, w.capacity) + ' free'))
      .concat(account.residents.slice(0, 12).map(r => r.key + ': ' + Math.round(r.context / 1000) + 'k tokens'))
      .concat(account.residents.length > 12 ? ['and ' + (account.residents.length - 12) + ' more'] : []).join('\n'),
  })
  const { units, movedUnits, coldUnits } = account.last24h
  if (units > 0) facts.push({
    label: 'Reread, 24 h', value: share(movedUnits, units) + ' after moves \u00b7 ' + share(coldUnits, units) + ' after a pause',
    title: 'Share of what this account spent on loading history again: because a session came from another account, or because its prompt cache had expired.',
  })
  return facts
}

export const profileSessionsJs = `var meridianSessionsFacts = ${sessionsFacts.toString()};`
