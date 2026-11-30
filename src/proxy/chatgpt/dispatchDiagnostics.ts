const ERROR_NAMES = ["Error", "TypeError", "AbortError", "TimeoutError"] as const
const ERROR_CODES = [
  "EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ETIMEDOUT",
  "ENETUNREACH", "EHOSTUNREACH", "EPIPE", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
  "ConnectionRefused", "ConnectionClosed", "FailedToOpenSocket", "TimeoutError",
] as const

export interface ChatGptDispatchDiagnostics {
  readonly errorStage: "fetch" | "response_normalization"
  readonly errorName?: (typeof ERROR_NAMES)[number]
  readonly errorCode?: (typeof ERROR_CODES)[number]
}

function ownValue(target: unknown, key: "code" | "cause"): unknown {
  return typeof target === "object" && target !== null
    ? Object.getOwnPropertyDescriptor(target, key)?.value
    : undefined
}

export function chatGptDispatchDiagnostics(
  errorStage: ChatGptDispatchDiagnostics["errorStage"], error: unknown,
): ChatGptDispatchDiagnostics {
  try {
    const name = error instanceof Error ? error.name : undefined
    const code = ownValue(error, "code")
    const causeCode = errorStage === "fetch" ? ownValue(ownValue(error, "cause"), "code") : undefined
    const errorName = ERROR_NAMES.find(known => known === name)
    const errorCode = ERROR_CODES.find(known => known === code) ?? ERROR_CODES.find(known => known === causeCode)
    return { errorStage, errorName, errorCode }
  } catch {
    return { errorStage }
  }
}
