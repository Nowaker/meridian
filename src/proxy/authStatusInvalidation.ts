/**
 * Keeps the auth-status cache (models.ts) in step with the credentials it
 * describes: a login, a logout, a credential replaced on disk (auth lifecycle
 * transitions) or a credential this process wrote (a token refresh, a plan
 * re-read) drops the affected profiles' cached answers, so the long TTL only
 * ever serves an answer no known credential change has outdated.
 */
import { onAuthLifecycleTransition } from "./authLifecycle"
import { invalidateClaudeAuthStatus } from "./models"
import { onCredentialWritten } from "./tokenRefresh"

/** Returns a stop function. `profileIdsForKey` maps a credential store's key to the profiles it serves. */
export function invalidateAuthStatusOnCredentialChange(profileIdsForKey: (key: string) => string[]): () => void {
  const invalidate = (key: string) => {
    for (const id of profileIdsForKey(key)) invalidateClaudeAuthStatus(id)
  }
  const stopTransitions = onAuthLifecycleTransition(transition => invalidate(transition.key))
  const stopWrites = onCredentialWritten(invalidate)
  return () => {
    stopTransitions()
    stopWrites()
  }
}
