/**
 * Pure view models behind the React desktop renderer (apps/desktop/src/ui/model).
 * The screens only lay these out, so the product rules live and are tested here.
 */
import { describe, expect, test } from 'bun:test'
import { accountAction, buildAccounts, servingAccount, limitedCount, moveInOrder } from '../../apps/desktop/src/ui/model/accounts'
import { groupFailures, failureCause, lastFailure } from '../../apps/desktop/src/ui/model/failures'
import { requestRows } from '../../apps/desktop/src/ui/model/requests'
import { utilTone, barWidth } from '../../apps/desktop/src/ui/model/tone'
import { sparkPaths } from '../../apps/desktop/src/ui/model/series'
import { cacheMisses } from '../../apps/desktop/src/ui/model/cache'
import { hero } from '../../apps/desktop/src/ui/model/today'

const NOW = new Date(2026, 9, 27, 21, 41).getTime()
const MIN = 60_000
const settings = { values: {}, unavailable: [], errors: [] }
const window5h = (u: number) => ({ type: 'five_hour', utilization: u, resetsAt: NOW + 60 * MIN })
const weekly = (u: number) => ({ type: 'seven_day', utilization: u, resetsAt: NOW + 3 * 24 * 60 * MIN })

describe('accounts model', () => {
  const inputs = {
    profiles: {
      activeProfile: 'personal',
      profiles: [
        { id: 'personal', email: 'p@example.com', organizationName: 'Personal Org', subscriptionType: 'max', loginState: 'authenticated' },
        { id: 'work', email: 'w@example.com', organizationName: 'Centeva', subscriptionType: 'team', loginState: 'authenticated', duplicateOf: ['work-twin'], duplicateBasis: 'account-organization' },
      ],
    },
    quota: { profiles: [
      { id: 'personal', fetchedAt: NOW, windows: [window5h(0.06), weekly(0.05)] },
      { id: 'work', fetchedAt: NOW, windows: [window5h(1), weekly(0.22)] },
    ] },
    providers: undefined, routesSummary: null, summary: null, settings,
  }
  test('organization, active account, limits and duplicates come through', () => {
    const model = buildAccounts(inputs, NOW)
    const personal = model.accounts.find(a => a.id === 'personal')!
    const work = model.accounts.find(a => a.id === 'work')!
    expect(personal.organization).toBe('Personal Org')
    expect(servingAccount(model)?.id).toBe('personal')
    expect(work.limited?.label).toBe('5-hour')
    expect(limitedCount(model)).toBe(1)
    expect(work.duplicateOf).toEqual(['work-twin'])
    expect(work.duplicateTitle).toContain('work-twin')
  })
  test('follow mode is surfaced so switching can be disabled', () => {
    const model = buildAccounts({ ...inputs, profiles: { ...inputs.profiles, follow: { url: 'http://127.0.0.1:3456', stale: false } } }, NOW)
    expect(model.follow).toEqual({ url: 'http://127.0.0.1:3456', stale: false })
  })
  test('a stale reading is never shown as fresh capacity', () => {
    const model = buildAccounts({ ...inputs, quota: { profiles: [{ id: 'personal', fetchedAt: NOW - 10 * MIN, windows: [window5h(0.1)] }] } }, NOW)
    expect(model.accounts.find(a => a.id === 'personal')?.usageNote).toContain('Last reading')
  })
  // Only the list's `needs_login` offers a sign-in. A service that sends no
  // `loginState` is unverified whatever its legacy values say, and a usage read
  // that could not reach the provider shows through any other state.
  test.each([
    ['canonical logout', { loginState: 'needs_login', loggedIn: false }, {}, true, 'Sign-in required'],
    ['canonical logout while usage reads cannot reach the provider', { loginState: 'needs_login', loggedIn: false }, { failure: { reason: 'provider_unreachable' } }, true, 'Sign-in required'],
    ['canonical outage over a stale usage refusal', { loginState: 'provider_unreachable', loggedIn: true }, { error: 'no_token', failure: { reason: 'auth_failure' } }, false, 'Cannot reach the provider'],
    ['canonical unanswered check', { loginState: 'unverified', loggedIn: null }, {}, false, 'Login not verified'],
    ['canonical signed-in account with a stale usage refusal', { loginState: 'authenticated', loggedIn: true }, { error: 'no_token', failure: { reason: 'auth_failure' } }, false, ''],
    ['canonical signed-in account whose usage failure cannot reach the provider', { loginState: 'authenticated', loggedIn: true }, { failure: { reason: 'provider_unreachable' } }, false, 'Cannot reach the provider'],
    ['canonical signed-in account whose usage error cannot reach the provider', { loginState: 'authenticated', loggedIn: true }, { error: 'provider_unreachable' }, false, 'Cannot reach the provider'],
    ['canonical expired ChatGPT seat', { loginState: 'unverified', loggedIn: null, seat: 's1', tokenState: 'expired' }, { error: 'token_expired' }, false, 'Login not verified'],
    ['canonical refused ChatGPT seat', { loginState: 'needs_login', loggedIn: false, seat: 's1', tokenState: 'refused' }, {}, true, 'Sign-in required'],
    ['no login state with a live logout', { loggedIn: false, authProvenance: 'live' }, {}, false, 'Login not verified'],
    ['no login state with a missing usage token', { loggedIn: true }, { error: 'no_token', failure: { reason: 'auth_failure' } }, false, 'Login not verified'],
    ['no login state on a refused ChatGPT seat', { loggedIn: false, seat: 's1', tokenState: 'refused' }, {}, false, 'Login not verified'],
    ['no login state while usage reads cannot reach the provider', { loggedIn: false }, { error: 'provider_unreachable' }, false, 'Cannot reach the provider'],
  ] as const)('login state: %s', (_case, listed, quota, needsLogin, usageNote) => {
    const model = buildAccounts({
      ...inputs,
      profiles: { activeProfile: 'personal', profiles: [{ id: 'personal' }, { id: 'other', ...listed }] },
      quota: { profiles: [{ id: 'other', fetchedAt: NOW, windows: [window5h(0.1)], ...quota }] },
    }, NOW)
    const account = model.accounts.find(a => a.id === 'other')!
    expect({ needsLogin: account.needsLogin, loggedIn: account.loggedIn, usageNote: account.usageNote }).toEqual({ needsLogin, loggedIn: !needsLogin, usageNote })
    expect(accountAction(account, false, NOW).kind).toBe(needsLogin ? 'sign-in' : 'use')
  })
  test('reorder moves one step within the order', () => {
    expect(moveInOrder(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c'])
    expect(moveInOrder(['a', 'b', 'c'], 'c', 1)).toEqual(['a', 'b', 'c'])
  })
})

describe('failures', () => {
  const raw = [
    ...Array.from({ length: 8 }, (_, i) => ({ requestId: `f${i}`, timestamp: NOW - 600 * MIN + i * 1000, status: 429, error: 'rate_limit_error', profileId: 'personal', adapter: 'pi', model: 'opus[1m]' })),
    { requestId: 'ok1', timestamp: NOW - MIN, status: 200, error: null, profileId: 'personal', adapter: 'pi', model: 'opus[1m]' },
  ]
  test('identical failures collapse into one group that says it cleared', () => {
    const groups = groupFailures(requestRows(raw))
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ cause: 'Anthropic rate limit on personal (429)', count: 8, outcome: { state: 'cleared' } })
    expect(lastFailure(requestRows(raw))?.cause).toBe('Anthropic rate limit on personal (429)')
  })
  test('causes are said plainly', () => {
    expect(failureCause({ error: 'api_error', status: 500, profile: '', provider: 'claude', envelope: [] })).toBe('Anthropic server error (500)')
  })
  test('a keepalive beat that did not reach upstream is not a failure', () => {
    expect(requestRows([{ requestId: 'k', timestamp: NOW, status: 0, error: 'skipped', requestSource: 'cache-keepalive' }])[0]?.failed).toBe(false)
  })
})

describe('charts and tones', () => {
  test('utilization thresholds follow DESIGN.md', () => {
    expect([utilTone(0.59), utilTone(0.6), utilTone(0.85), utilTone(null)]).toEqual(['green', 'yellow', 'red', 'muted'])
    expect(barWidth(0)).toBe(0.02)
    expect(barWidth(null)).toBe(0)
  })
  test('hours without traffic break the sparkline instead of bridging it', () => {
    expect(sparkPaths([0.9, 0.95, null, null, 0.97], 100, 40, [0.8, 1]).runs).toBe(2)
  })
  test('hero has no hit rate when there were no requests', () => {
    expect(hero({ totalRequests: 0, tokenUsage: { avgCacheHitRate: 0 } }).hit).toBeNull()
    expect(hero({ totalRequests: 3, errorCount: 1, tokenUsage: { avgCacheHitRate: 0.96 } })).toMatchObject({ hit: 0.96, failed: 1 })
  })
})

describe('cache misses', () => {
  test('low-cache continuations in the window, with a reason', () => {
    const rows = requestRows([
      { requestId: 'a', timestamp: NOW - 90 * MIN, sdkSessionId: 's', lineageType: 'continuation', cacheHitRate: 0.99, model: 'opus' },
      { requestId: 'b', timestamp: NOW - 10 * MIN, sdkSessionId: 's', lineageType: 'continuation', cacheHitRate: 0, model: 'opus' },
    ])
    const misses = cacheMisses(rows)
    expect(misses.map(m => m.row.id)).toEqual(['b'])
    expect(misses[0]?.why).toContain('one-hour cache')
    expect(cacheMisses(rows, 0.5, 50, NOW - 5 * MIN)).toHaveLength(0)
  })
})
