/**
 * Landing page for Anthropic's OAuth redirect (`GET /callback`).
 *
 * Deliberately the one page without the shared site header. `/callback` is
 * reachable without the API key — it has to be, since Anthropic's redirect
 * carries no credentials — and the header polls `/health` and `/profiles/list`,
 * which are gated. Embedding it would render a broken "offline" chrome on the
 * one page a user sees mid-login. Everything else follows DESIGN.md: theme
 * tokens only, no page-level body background.
 *
 * The tab is not closed for the user. It was opened with `noopener`, so
 * `window.close()` would be refused after the sign-in navigation anyway, and
 * the page the user came from already knows the outcome — it polls for it.
 */

import { themeCss } from "./profileBar"

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

export interface LoginCallbackPageParams {
  ok: boolean
  profileId?: string
  message?: string
  /** Success text in place of the Claude-profile sentence. */
  okMessage?: string
  /** Absolute when the page is served from another origin (the ChatGPT loopback redirect). */
  backHref?: string
}

export function renderLoginCallbackPage(params: LoginCallbackPageParams): string {
  const title = params.ok ? "Signed in" : "Login failed"
  const detail = params.ok && params.okMessage
    ? escapeHtml(params.okMessage)
    : params.ok
    ? `Profile <strong>${escapeHtml(params.profileId ?? "")}</strong> is authenticated. You can close this tab — the Profiles page has already updated.`
    : escapeHtml(params.message ?? "The login could not be completed.")

  return renderLoginPage(title, detail, params.backHref ?? "/profiles", params.ok ? "ok" : "err")
}

/** The only values the automatic confirmation posts as `decision` with `step=continue`. */
export const CLAUDE_AUTO_CONFIRM_DECISIONS = {
  ok: "probe_ok",
  timeout: "probe_timeout",
  unreachable: "probe_unreachable",
  mismatch: "probe_mismatch",
  unavailable: "probe_unavailable",
} as const

export type ClaudeAutoConfirmDecision = typeof CLAUDE_AUTO_CONFIRM_DECISIONS[keyof typeof CLAUDE_AUTO_CONFIRM_DECISIONS]

export interface LoginConfirmationAuto {
  /** Action of the same form when scripts do not run: the paste sign-in for this flow. */
  pasteHref: string
  /** CSP nonce of the one inline script. */
  nonce: string
}

/**
 * Runs only on an explicit, trusted submit of the confirmation form. It asks the
 * current flow URL to prepare a loopback probe, fetches that probe from this
 * browser, and then natively submits the same form to the current URL once with
 * `step=continue` and one decision. The script carries no flow data of its own.
 */
const AUTO_CONFIRM_SCRIPT = `(function () {
  var D = ${JSON.stringify(CLAUDE_AUTO_CONFIRM_DECISIONS)};
  var PREPARE_MS = 5000, PROBE_MS = 2000;
  var PROBE_PATH = /^\\/sign-in\\/claude\\/probe\\/[A-Za-z0-9_-]+$/;
  var form = document.querySelector("form[data-auto-confirm]");
  if (!form) return;
  var button = form.querySelector("button");
  var status = form.querySelector("[role=status]");
  var fallbackAction = form.getAttribute("action");
  var started = false;

  function deadline(ms) {
    var controller = new AbortController();
    var expired = false;
    var timer = setTimeout(function () { expired = true; controller.abort(); }, ms);
    return { signal: controller.signal, expired: function () { return expired; }, done: function () { clearTimeout(timer); } };
  }

  function probeTarget(payload) {
    if (!payload || typeof payload !== "object") return null;
    var probeUrl = payload.probeUrl, marker = payload.marker;
    if (typeof probeUrl !== "string" || typeof marker !== "string" || marker === "") return null;
    var url;
    try { url = new URL(probeUrl); } catch (error) { return null; }
    if (url.href !== probeUrl || url.protocol !== "http:" || url.hostname !== "localhost" || url.port === ""
        || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== ""
        || !PROBE_PATH.test(url.pathname)) return null;
    return { probeUrl: probeUrl, marker: marker };
  }

  async function prepare() {
    var bound = deadline(PREPARE_MS);
    try {
      var response = await fetch(location.pathname, {
        method: "POST", body: new URLSearchParams({ step: "prepare" }), headers: { Accept: "application/json" },
        credentials: "same-origin", redirect: "error", cache: "no-store", signal: bound.signal,
      });
      return response.ok ? probeTarget(await response.json()) : null;
    } finally { bound.done(); }
  }

  async function probe(target) {
    var bound = deadline(PROBE_MS);
    try {
      var response = await fetch(target.probeUrl, {
        method: "GET", mode: "cors", credentials: "omit", redirect: "manual", cache: "no-store",
        referrerPolicy: "no-referrer", signal: bound.signal,
      });
      if (!response.ok) return D.mismatch;
      return (await response.text()) === target.marker ? D.ok : D.mismatch;
    } catch (error) {
      return bound.expired() ? D.timeout : D.unreachable;
    } finally { bound.done(); }
  }

  async function decide() {
    var target = await prepare().catch(function () { return null; });
    return target ? probe(target) : D.unavailable;
  }

  function hidden(name, value) {
    var input = document.createElement("input");
    input.type = "hidden"; input.name = name; input.value = value;
    form.append(input);
  }

  function finish(decision) {
    status.textContent = "Opening Claude\\u2026";
    form.setAttribute("action", location.pathname);
    hidden("step", "continue");
    hidden("decision", decision);
    form.submit();
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (started || !event.isTrusted) return;
    started = true;
    button.setAttribute("aria-disabled", "true");
    status.textContent = "Checking whether this browser can return the sign-in to Meridian\\u2026";
    decide().then(finish, function () { finish(D.unavailable); });
  });

  addEventListener("pageshow", function (event) {
    if (!event.persisted) return;
    started = false;
    button.removeAttribute("aria-disabled");
    status.textContent = "";
    form.setAttribute("action", fallbackAction);
    form.querySelectorAll("input[type=hidden]").forEach(function (input) { input.remove(); });
  });
})();`

export function renderLoginConfirmationPage(auto?: LoginConfirmationAuto): string {
  return renderLoginPage("Continue to Claude", "Continue only if you want to sign in to Claude for Meridian.", "/profiles", undefined, auto)
}

function confirmationForm(auto: LoginConfirmationAuto | undefined): string {
  if (!auto) return '<form method="post"><button type="submit">Continue to Claude</button></form>'
  return `<form method="post" action="${escapeHtml(auto.pasteHref)}" data-auto-confirm><button type="submit">Continue to Claude</button><p class="status" role="status" aria-live="polite"></p></form>`
}

function renderLoginPage(title: string, detail: string, backHref: string, outcome?: "ok" | "err", auto?: LoginConfirmationAuto): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Meridian — ${escapeHtml(title)}</title>
<style>
  ${themeCss}
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
         color: var(--text); line-height: 1.5; min-height: 100vh;
         display: flex; align-items: center; justify-content: center; padding: 24px; }
  .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 28px 32px; max-width: 520px; text-align: center;
  }
  .mark { font-size: 28px; line-height: 1; margin-bottom: 12px; }
  .mark.ok { color: var(--green); }
  .mark.err { color: var(--red); }
  h1 { font-size: 18px; font-weight: 600; margin-bottom: 8px; }
  p { font-size: 13px; color: var(--muted); }
  a { color: var(--accent); text-decoration: none; font-size: 13px; }
  a:hover { text-decoration: underline; }
  .back { margin-top: 18px; display: inline-block; }
  button { margin-top: 18px; min-height: 44px; padding: 0 16px; font: inherit; font-weight: 600;
           color: var(--accent); background: var(--surface); border: 1px solid var(--border); border-radius: 6px; cursor: pointer; }
  button:hover, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button[aria-disabled="true"] { color: var(--muted); cursor: progress; }
  .status { margin-top: 12px; min-height: 1.5em; }
</style>
</head>
<body>
<div class="card">
  ${outcome ? `<div class="mark ${outcome}">${outcome === "ok" ? "\u2713" : "\u2717"}</div>` : ""}
  <h1>${escapeHtml(title)}</h1>
  <p>${detail}</p>
  ${outcome ? "" : confirmationForm(auto)}
  <a class="back" href="${escapeHtml(backHref)}">Back to Profiles</a>
</div>
${!outcome && auto ? `<script nonce="${escapeHtml(auto.nonce)}">${AUTO_CONFIRM_SCRIPT}</script>` : ""}
</body>
</html>`
}
