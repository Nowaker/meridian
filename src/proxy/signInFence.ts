import { z } from "zod"

const FENCE_TTL_MS = 16 * 60_000

export const signInFenceBody = z.strictObject({ fenceId: z.uuid() })

export const signInFenced = {
  ok: false,
  status: 409,
  code: "sign_in_fenced",
  message: "Meridian is preparing to restart. Wait for it to finish, then start the sign-in again from Profiles.",
} as const

export class SignInFencedError extends Error {
  constructor() {
    super(signInFenced.message)
    this.name = "SignInFencedError"
  }
}

export interface SignInClaim {
  beginExchange(deadline: number): void
  waitUntil(expiresAt: number): void
  release(): void
}

type Fence = { readonly id: string; readonly expiresAt: number }
type Active = { expiresAt: number; exchanging: boolean }

export class SignInFence {
  private fence: Fence | null = null
  private readonly active = new Set<Active>()

  private currentFence(now: number): Fence | null {
    if (this.fence && this.fence.expiresAt <= now) this.fence = null
    return this.fence
  }

  acquire(id: string, now = Date.now()): boolean {
    const current = this.currentFence(now)
    if (current) return current.id === id
    this.fence = { id, expiresAt: now + FENCE_TTL_MS }
    return true
  }

  release(id: string, now = Date.now()): boolean {
    const current = this.currentFence(now)
    if (current && current.id !== id) return false
    this.fence = null
    return true
  }

  claim(expiresAt: number, now = Date.now()): SignInClaim | null {
    if (this.currentFence(now)) return null
    this.prune(now)
    const entry: Active = { expiresAt, exchanging: false }
    this.active.add(entry)
    return {
      beginExchange: deadline => {
        entry.expiresAt = deadline
        entry.exchanging = true
      },
      waitUntil: expiresAt => {
        entry.expiresAt = expiresAt
        entry.exchanging = false
      },
      release: () => { this.active.delete(entry) },
    }
  }

  private prune(now: number): void {
    for (const entry of this.active) {
      if (!entry.exchanging && entry.expiresAt <= now) this.active.delete(entry)
    }
  }

  snapshot(now = Date.now()) {
    this.prune(now)
    let earliestExpiryAt: number | null = null
    for (const { expiresAt } of this.active) {
      earliestExpiryAt = earliestExpiryAt === null ? expiresAt : Math.min(expiresAt, earliestExpiryAt)
    }
    return { activeSignIns: this.active.size, earliestExpiryAt, fence: this.currentFence(now) }
  }
}
