# Multi-Profile Support

[← Back to README](../README.md)

Meridian can route requests to different Claude accounts. Each **profile** is a named auth context — a separate Claude login with its own OAuth tokens. Switch between personal and work accounts, or share a single Meridian instance across teams.

### Adding profiles

```bash
# Add your personal account
meridian profile add personal
# → Opens browser for Claude login

# Add your work account (sign out of claude.ai first, then sign into the work account)
meridian profile add work
```

Or add one from the Profiles page without a terminal at all — see [From the web UI: add a profile](#from-the-web-ui-add-a-profile).

> **⚠ Important:** Claude's OAuth reuses your browser session. Before adding a second account, sign out of claude.ai and sign into the other account first.

#### Headless / SSH: complete Claude OAuth with a pasted code

When you still want a normal Claude Max browser-login profile but the Meridian host cannot open a browser (SSH, WSL, containers, remote servers), use `--headless`. Meridian prints a Claude OAuth URL, prompts for the returned code, exchanges it with PKCE, and saves the resulting credentials into the profile's isolated `CLAUDE_CONFIG_DIR`:

```bash
meridian profile add work --headless
```

Open the printed URL in a browser, sign in to the target Claude account, then paste the returned code at Meridian's `Paste code:` prompt. For an existing browser-login profile:

```bash
meridian profile login work --headless
```

The same login also records the account's plan (`subscriptionType`, `rateLimitTier`), read from Anthropic's OAuth profile endpoint — the token exchange itself returns no plan information. That is what lets `meridian profile list`, `/profiles/list`, `/health` and the dashboard tell a Max account from a Team one, and what makes `/v1/models` advertise the larger context window Max accounts actually have. If the lookup fails the login still succeeds and the plan simply stays unknown.

Plans change while a login stays valid - an upgrade from Pro to Max, a Team seat moved to another tier - so Meridian re-reads the plan every six hours as part of its background credential maintenance, and takes the plan the endpoint reports when it differs from the stored one. A field the endpoint omits keeps its stored value, a failed lookup is retried after five minutes, and requests never wait on the lookup. A read-only instance (`MERIDIAN_CREDENTIALS_READONLY`) does not re-read plans.

#### From the web UI: re-authenticate a profile without a terminal

A profile whose credentials expired can be logged in again from the Profiles page, with no shell on the Meridian host. Click **Log in from browser** on the profile's card, then **Continue to Claude** in the sign-in tab. When the browser can reach the loopback callback, Claude sends you back to Meridian and the card updates without pasting anything.

When `MERIDIAN_API_KEY` is set, opening the Profiles page first sends the browser to `/login`, where the key is entered once; see [Signing in from a browser](configuration.md#signing-in-from-a-browser).

Browser login requires an explicit `claudeConfigDir` on the profile or an inherited
`CLAUDE_CONFIG_DIR`, so credentials go to the same location model requests use.
An implicit default credential context is refused rather than silently creating
an unused profile directory. Profiles created by Meridian already have an explicit
directory. While a token exchange is running, status polling continues to report
the login as waiting; duplicate completions cannot redeem the code again.

Meridian checks the account and organization UUIDs when available. If Claude's token response and profile lookup disagree, Meridian writes nothing. If identity is missing rather than contradictory, renewal can stay on the profile you chose; its last recorded identity can also confirm a same-account renewal after expiry. Meridian redirects renewal to another profile only when that is the sole match verified against its stored credential. It renews only that profile and offers to retry the one you chose. A known mismatch with no verified alternative, or more than one verified alternative, leaves all credentials unchanged. Sign-ins performed directly by Claude Code do not go through this check.

**It is an ordinary link, and that is deliberate.** The browser's context menu can open it in an incognito or private window, or copy it to a different browser or profile. The opaque link returns to the issuing Meridian instance first. Opening or previewing it does not start anything; **Continue to Claude** activates that sign-in and redirects to the provider. The verifier never leaves Meridian. Treat the link as a short-lived sign-in handle: keep it private. If Meridian restarted or the link expired, return to the profile's card and start a new sign-in.

That works when the **browser** can return the callback to the same Meridian, whether it is on the server itself, has an SSH port-forward, or has an authorized callback relay. For a sign-in opened under another hostname, the confirmation tab checks its own loopback after you click **Continue to Claude**. It does not rely on a probe from the tab or browser that minted the link. The check needs no Meridian API key and confirms the exact sign-in, not just that the port answers.

If loopback is unreachable, the port is occupied, the browser blocks local-network access, or there is no listener to check, the confirmation uses Anthropic's hosted code page instead. In Chrome, grant **Local network access** once for the Meridian site origin to enable HTTPS-to-loopback automation. If a permission prompt outlasts the check, grant it and start a fresh sign-in, or finish the current one by pasting. Paste the **bare code** Claude shows or the **whole callback URL** from the address bar. If Claude already tried a loopback redirect that failed, you can paste that whole address too. Both authorize links belong to one sign-in; only one completion is accepted.

**Why the browser sometimes has to be on the same host.** Anthropic publishes the Claude Code client's registration at [`https://claude.ai/oauth/claude-code-client-metadata`](https://claude.ai/oauth/claude-code-client-metadata), and it declares exactly three ways back:

```json
"redirect_uris": ["http://localhost/callback", "http://127.0.0.1/callback"]
```

plus the hosted code-display page, `https://platform.claude.com/oauth/code/callback`. The loopback pair is the [RFC 8252 §7.3](https://datatracker.ietf.org/doc/html/rfc8252#section-7.3) convention: a client can choose the loopback port, but it must keep the registered host and path. Claude Code uses a port chosen at sign-in. Meridian never sends a third-party relay URL as `redirect_uri`.

For a browser on another machine, configure a trusted HTTPS `MERIDIAN_PUBLIC_URL` and an [OAuth callback event hook](configuration.md#event-hooks). On explicit confirmation, the hook can open the announced port on the browser's machine. It forwards the exact loopback probe and `/callback` GET to the announced `.../callback/<id>` base, keeping the path, query and response headers. The relay does not handle provider pages, and a hook receipt alone never selects redirect mode. Without a working relay on that browser's machine, use paste or forward the port yourself.

For scripting, use the same login routes and confirmation relay:

```bash
# mode is "redirect" when the Host you call with is a loopback address, else "paste".
# Prefer autoAuthorizeUrl in a browser when offered. authorizeUrl keeps the
# original mode; pasteAuthorizeUrl explicitly chooses the hosted code flow.
# → {"loginId":"…","mode":"redirect","authorizeUrl":"…","pasteAuthorizeUrl":"…","expiresAt":…,"profile":"work"}
curl -X POST http://127.0.0.1:3456/profiles/login/start \
  -H 'Content-Type: application/json' -d '{"profile":"work"}'

# Open the returned same-instance authorizeUrl in a browser, then confirm.

# → {"status":"waiting"|"completed"|"failed", "profileId":"work", …}
curl 'http://127.0.0.1:3456/profiles/login/status?loginId=…'

# only needed for the paste path; `code` accepts the bare code or the full callback URL
curl -X POST http://127.0.0.1:3456/profiles/login/complete \
  -H 'Content-Type: application/json' -d '{"loginId":"…","code":"…"}'
```

If a different profile was renewed, completion and status also return `requestedProfileId` and `warning`. In that case `profile` (completion) and `profileId` (status) identify the profile that was actually renewed, not the one that started the flow.

Details worth knowing:

- The confirmation relay requires no API key. Its handle must match an unexpired sign-in minted by the same instance; GET is passive and POST confirms it. A [restart fence](configuration.md#fencing-sign-ins-before-a-restart) stops new activations but does not block already active sign-ins from completing.
- The automatic confirmation uses a no-store, status-free probe for the exact pending handle. The ordinary status route still requires the configured API key and keeps its existing response.
- A login is **single-use** and expires **10 minutes** after it starts. `state` must match the login it was started with, exactly as the CLI requires; on the redirect path that `state` is what identifies the login at all.
- `GET /callback` is deliberately **not** behind `MERIDIAN_API_KEY` — Anthropic's redirect carries no key. It acts only on an unguessable, single-use `state` minted by `/profiles/login/start`, which *is* gated, and answers 410 to anything else.
- Only **claude-max** profiles have this flow. `api` and `oauth-token` profiles are refused with the reason — replace an OAuth token with `meridian profile remove <name> && meridian profile add <name> --oauth-token`.
- An unknown profile name is refused here rather than created — a typo in a re-authentication must not quietly produce a second account slot. Creating one is a separate, explicit act: see [Add a profile from the web UI](#from-the-web-ui-add-a-profile) below.
- An instance told not to write credential files (`MERIDIAN_CREDENTIALS_READONLY=1` — set on a second instance that shares another's credentials) refuses **before** opening the sign-in tab, and names where the login can be completed instead. Refusing after sign-in would have burned a one-time code for nothing.

#### From the web UI: add a profile

A new Claude account can be added from the Profiles page without a shell on the Meridian host. Under **Add a profile**, type a name and click **Add profile**:

1. Meridian validates the name and opens a confirmation in a new tab. Click **Continue to Claude** to start the sign-in.
2. Sign in to the Claude account this profile should use. If the browser can return the callback, Meridian creates the profile automatically and the Add form updates.
3. If Claude shows you a code instead, paste the **bare code** or the **whole callback URL**, exactly as for a re-login.

The profile appears in the list with its own exclusive directory under
`~/.config/meridian/profiles/.add-*/`, recorded as `claudeConfigDir` in
`profiles.json`, ready to use with no restart. The directory is not derived from
the requested name: a concurrent creation that loses that name cannot overwrite
the winner's credentials.

```bash
# → {"addId":"…","authorizeUrl":"http://127.0.0.1:3456/sign-in/claude/add/…","expiresAt":…,"profile":"work"}
curl -X POST http://127.0.0.1:3456/profiles/add/start \
  -H 'Content-Type: application/json' -d '{"profile":"work"}'

# automatic flow, when offered: open autoAuthorizeUrl and confirm it
curl 'http://127.0.0.1:3456/profiles/add/status?addId=…'

# `code` accepts the bare code or the full callback URL
curl -X POST http://127.0.0.1:3456/profiles/add/complete \
  -H 'Content-Type: application/json' -d '{"addId":"…","code":"…"}'
```

**No profile entry is written until the credentials are in hand.** The exchange
uses an exclusive directory; the `profiles.json` entry is written only once it
succeeds and the name is still available. Rejected attempts remove their own
directory and never change the winning profile's credentials. On macOS, the
  existing credential-store API cannot delete an unreferenced Keychain item left
by a rejected creation. Just start again with an available name.

**Who can do this.** These routes inherit `/profiles/*`'s `requireAuth`, so they are behind `MERIDIAN_API_KEY` **when that key is set**. When it is not set - the default - the only thing standing between this page and account changes is whatever reaches the port: bind Meridian to loopback, or to a private network you trust. The page also supports renaming through its separate rename route, and removal through the trash can on each card.

Details worth knowing:

- Names may use only letters, numbers, hyphens and underscores, using the same validation as `meridian profile add`.
- An existing name is refused and points you at **Log in from browser** on that profile's card — re-authenticating an account is what that button is for.
- Starting another sign-in for the same name replaces an attempt that has not begun exchanging its code. An exchange already in progress can finish, but the first attempt to publish the profile wins; a later completion returns `profile_exists` without changing the winner's credentials.
- `MERIDIAN_CREDENTIALS_READONLY=1` refuses **before** the sign-in tab opens, and names `meridian profile add <name>` as the alternative.
- Only **claude-max** profiles are created this way. `api` and `oauth-token` profiles are CLI-only — neither has an OAuth flow to drive from a page.
- **The `~/.claude` import offer is CLI-only.** `meridian profile add` on a host whose default config dir is already signed in offers to adopt those credentials as the new profile. The UI never does: clicking **Add profile** always signs in fresh. Silently claiming the account you happen to be logged in as on that machine is not something a button press should be able to do.

#### Headless / CI: register an OAuth token

When a browser isn't available (containers, CI runners, remote shells), generate a long-lived OAuth token with `claude setup-token` and register it as a profile:

```bash
# Prompt for the token (input is hidden — paste the value from `claude setup-token`)
meridian profile add ci --oauth-token

# Or pass it inline
meridian profile add ci --oauth-token sk-ant-oat01-...
```

OAuth-token profiles store the token in `profiles.json` and feed it to the SDK via `CLAUDE_CODE_OAUTH_TOKEN` — no Keychain entry, no browser handshake. To prevent the SDK's 401-recovery from silently falling back to the host's `~/.claude` credentials, OAuth-token profiles also pin `CLAUDE_CONFIG_DIR` to an isolated per-profile directory under `~/.config/meridian/profiles/<name>/`. That directory holds only SDK state (sessions, settings) — never `.credentials.json`, since the token is delivered through the env.

### Removing a profile

The trash can on a Claude profile's card asks for confirmation, then calls `POST /profiles/claude/remove`, which does what `meridian profile remove <name>` does:

- the entry leaves `profiles.json` first, then the credential directory it owns is deleted: a browser-login profile's `claudeConfigDir` only when it lives under `~/.config/meridian/profiles/` (a profile pointed at `~/.claude` never takes the host's own credentials with it), and an `oauth-token` profile's directory at `profiles/<name>`;
- the name and the former names that redirected to it leave the saved failover order;
- when it was the active profile, the first remaining profile becomes active.

```bash
# → {"success":true,"profile":"work","provider":"claude","activeProfile":"personal","remaining":["personal"],"dirsOrphaned":[]}
curl -X POST http://127.0.0.1:3456/profiles/claude/remove \
  -H 'Content-Type: application/json' -d '{"profile":"work"}'
```

The name must be the profile's current one: a former name is refused with the profile that holds it now. A directory that could not be deleted is listed in `dirsOrphaned`; the profile is removed regardless. Browser writes must come from the same origin, and `MERIDIAN_CREDENTIALS_READONLY=1` refuses the route (403) and the CLI alike. A profile defined in the startup configuration, or adopted from the instance named by `MERIDIAN_FOLLOW_ACTIVE`, is refused with `409 owned_elsewhere`: remove it where it is defined.

### Current login expiry

Meridian preserves a valid refresh deadline when its OAuth token exchange reports
one. The Profiles page and home details show this account's current stored
refresh deadline and access-token expiry, with the exact recorded time on hover
or keyboard focus. Access expiry may be estimated when the provider omits it.
Authentication is checked separately: a deadline does not prove logout,
revocation, a fixed login lifetime or how long an account will serve requests.

`GET /profiles/list` adds these fields, read from one fresh snapshot of each
stored-Claude profile's own credential and from what Meridian recorded about
its login:

| Field | Meaning |
| --- | --- |
| `refreshTokenExpiresAt` | Current stored refresh deadline in epoch milliseconds, or `null` when unavailable |
| `daysUntilRenewal` | `Math.ceil((refreshTokenExpiresAt - now) / 86400000)`, or `null`; zero includes a deadline less than one day past |
| `renewalRequiredSoon` | Rounded days are at or below `MERIDIAN_AUTH_RENEWAL_WARN_DAYS` (default 3), matching `/health`; false with a null deadline means unknown/not applicable |
| `accessTokenExpiresAt` | Current stored access-token expiry in epoch milliseconds, or `null`; advisory and possibly estimated |
| `renewalUnsaved` | `true` while Meridian serves a renewed login that its credential store has not taken yet: the fields above describe that login, and the store still has the one it replaced |
| `loginState` | `authenticated`, `needs_login`, `unverified` or `provider_unreachable`. A failed check can retain last-known login metadata without confirming the current login. |
| `authObtainedAt`, `authObtainedVia` | When the login happened: `login` when Meridian performed it, `observed` when a new login was found on disk, `token` when it is the sign-in a ChatGPT seat's access token states |
| `lastRefreshAt` | Last token refresh Meridian performed (one done by a Claude Code process is not seen) |
| `firstUnauthedAt`, `unauthedReason` | When the account was first found logged out (`refresh_rejected` or `credentials_cleared`); cleared by the next login |

API-key and supplied setup-token profiles report null timestamps/day count and
false without consulting the host's stored login. Failed credential reads also
return unavailable expiry facts and preserve the existing authentication
provenance. A changed or missing current deadline replaces the displayed value.

While a CLI recheck is pending, the Profiles page can keep showing a previously verified Claude sign-in as **Authenticated (cached)** for up to 3 minutes 15 seconds from the original check. A completed failure ends this grace; on macOS a generic failure has its own five-minute fallback. A credential change, known access expiry, confirmed logout, or an unreachable provider overrides cached CLI evidence. A refused renewal is still shown during a recheck and does not count as a logout until the access token expires.

When the CLI check gives no answer, a successful local usage read less than five minutes old for the exact, unexpired access token is separate evidence that the sign-in works. These are display rules only: they run no extra check and do not change health checks, routing, or activation.

On macOS, Meridian reads each profile's Keychain item at most once every five minutes, and every 30 seconds once the item's access token is within fifteen minutes of expiry. Meridian renews its own tokens twenty minutes before they expire. A login or token renewal Meridian performs shows at once. One made outside Meridian, such as `claude login` in a terminal, shows within five minutes, or at once after the profile's **Refresh** or a request that the account refuses.

When Meridian renews a Claude login but the Keychain or credential file cannot take it, it keeps serving the renewed login from memory and retries the save every 1 to 30 seconds. The log and the `auth` diagnostics say so (`Profile "work" renewed its login, but ...`) and again once it is saved. Until then, don't kill Meridian: a normal stop or restart tries to save the login first, a kill loses it. Signing the profile in again always wins over the unsaved login.

### Login history

Claude Code wipes `.credentials.json` once a refresh is refused, and with it
everything about the login. Meridian keeps its own record of each stored
credential in `auth-lifecycle.json` beside `settings.json`: when the login
happened, when Meridian last renewed it, and when the account was first found
logged out and why. It never holds a token. Every transition is logged
(`[PROXY] Profile "work" logged out: ...`, naming the deadline and how long
the login lasted) and kept in the diagnostics log under `auth`.

`GET /profiles/list` adds five fields to every profile, `null` when nothing is
on record or the profile has no stored login:

| Field | Meaning |
| --- | --- |
| `authObtainedAt` | When the current login happened (epoch ms); `null` when a replaced credential cannot be dated |
| `authObtainedVia` | `login` when Meridian performed it, `observed` when a new login was found on disk (then `authObtainedAt` is when Meridian noticed it) |
| `lastRefreshAt` | Meridian's last renewal of this login; a renewal by a Claude Code process is not seen |
| `firstUnauthedAt` | When authentication was first found failing; cleared by a new login or a renewal that works |
| `unauthedReason` | `refresh_rejected` (Anthropic answered `invalid_grant` for the stored refresh token) or `credentials_cleared` (the stored credential has no access token) |

A refused renewal is not yet a logout: the account keeps serving until its
access token expires, so `loggedIn` stays as `claude auth status` reports it
and the card shows **Renewal refused, stops in …**. After that expiry, or once
the credential is cleared, `loggedIn` is `false` and the card shows
**Logged out … ago** with the reason on hover. Cards also show **Logged in …
ago**, saying on hover whether Meridian performed the login or found it.

Other OAuth errors, outages and stores that cannot be read record nothing. A
different refresh token with a different deadline is a new login; one that
cannot be told apart from a rotation of the old login is recorded without a
login time instead of a wrong one.

The history is best-effort. Renewals and `/profiles/list` write it in the
background and never wait for it, so a problem with `auth-lifecycle.json`
(such as a lock file left by a crashed process) only drops history entries; it
never slows a request. Removing a profile deletes the history of the
credentials it removes, and renaming one carries the history to the new name.

### Duplicate profiles

Signing a profile in from a browser that is still signed in to another account leaves two profiles holding one account: two names, one quota. Meridian flags them. Each such card on `/` and `/profiles` carries a **duplicate of &lt;other&gt;** badge naming the other profile, so you can sign one of them in to the account it was meant for, or remove it. Nothing is removed, renamed or excluded automatically.

`GET /profiles/list` reports two fields on every profile:

| Field | Meaning |
| --- | --- |
| `duplicateOf` | Ids of the other profiles signed in to the same account, `[]` when there are none |
| `duplicateBasis` | What proved it, or `null`: `account-organization`, `email-organization`, `seat` or `workspace-email` |

One person legitimately holds several subscriptions - a personal plan and seats in several Team organizations - so an email alone never makes a duplicate. A Claude account is its account UUID **and** organization UUID, as `GET /api/oauth/profile` reports them. When a read for the current credential did not report them for one of the two profiles, the email **and** organization name stand in, and `duplicateBasis` says `email-organization`. A ChatGPT seat is its seat id, or the same email in the same workspace. Profiles of different providers never match.

The account is read again whenever the stored credential changes - a login, a re-login or a token renewal - instead of waiting for the daily refresh, so a re-login into the right account clears the flag on the next poll. Until that read lands, the account recorded for the previous credential is not used: the profile is not flagged from it, and its email comes from `claude auth status`. Once it lands, the email shown is the one Anthropic reported for the credential the profile holds now. The badge itself changes nothing; priority routing acts only on the stricter proof described under [Priority failover routing](#priority-failover-routing).

### After a sign-in

A finished sign-in (re-login by paste or redirect, adding a profile, connecting or re-signing a ChatGPT seat) is followed by the reads that say who it signed in as, its plan and its usage. Until they land, the profile's card stays where it is and shows **Updating with the new sign-in…**; if they fail, it shows the reason. On `/profiles` the card also stays visible during a search that no longer matches it, such as a search for the email it was signed in as before. `GET /profiles/list` reports the state as `factsRefresh`: `null` when idle, `{ "state": "updating", "since" }`, or `{ "state": "failed", "since", "at", "error" }` for five minutes after a failed read.

`/` and `/profiles` refresh every ten seconds by updating each card in place, keyed by profile id, rather than redrawing the list, so the browser's find-in-page, a text selection, focus and scroll position survive a refresh.

### ChatGPT seats

An instance serving [ChatGPT subscriptions](configuration.md#chatgpt-subscriptions) lists each seat as a profile of `type: "chatgpt"` beside the Claude ones, and the same commands and routes act on it. Each provider keeps its own active account, so switching a seat never moves the Claude pointer.

A ChatGPT seat reports the same fields. OpenAI states no login deadline, so `refreshTokenExpiresAt` and `daysUntilRenewal` are null, and `renewalRequiredSoon` is true only for a seat that [cannot be renewed any more](#a-seat-that-cannot-be-renewed-any-more). Where Meridian recorded no login for a seat, `authObtainedAt` is the OpenAI sign-in its access token states (`authObtainedVia: "token"`). Refreshing keeps that time, and it can predate the seat's own authorization when that reused a browser that was already signed in.

Meridian renews each seat in its own store on the eighth day of its ten-day access token, whether or not work is sent to it, one seat per minute at most (`[chatgpt] renewing account … ahead of expiry`). A request renews only the seat it is routed to, so without this a seat no work goes to runs out and cannot serve though nothing refused it. A failed exchange leaves its seat needing a sign-in before its access runs out, so after OpenAI fails one, renewing ahead of expiry pauses for six hours. While a renewal is out, the seat is listed as it was before it. Each exchange uses a connection of its own, because a renewal sent down a reused one just as OpenAI closes it is lost.

An exchange that provably never left the machine, because OpenAI's address could not be looked up or the connection was refused, costs the seat nothing. The log says `not renewed (…); nothing was sent`, and Meridian tries again five minutes later.

#### A seat that cannot be renewed any more

A refresh token works once. When OpenAI refuses it, or an exchange ends without a usable answer, Meridian never sends it again. The seat keeps serving on the access token it has, which is good for two more days on the usual schedule, and stops when that token runs out or chatgpt.com refuses it. Signing it in again at any time puts it right. Until then:

- The card and the home page say by when to sign in, and the seat counts as **Expires soon**.
- `GET /profiles/list` gives that time as `signInBy` (epoch milliseconds, otherwise `null`), with `firstUnauthedAt` for when the renewal failed and `unauthedReason`: `refresh_rejected` when OpenAI refused it, `refresh_unverified` when its result is unknown. `loginState` stays `authenticated` while the seat serves.
- A companion that [borrows its access](#serving-a-companion-with-injected-access-tokens) keeps serving on it, and its card names the machine to sign in on.

chatgpt.com sometimes refuses a seat's access token while its refresh token is still good. Meridian then renews the seat on its own within a minute (`[chatgpt] renewing account …: chatgpt.com refused its access token`), and the card shows "Next renewal" instead of asking for a sign-in. When the renewed token is refused too, it renews again 5 minutes later, then 30 minutes, 2 hours, and every 6 hours after that. A read that chatgpt.com accepts in between does not restart that schedule; only six hours without a refusal does. A day after the first refusal Meridian stops renewing (`[chatgpt] chatgpt.com kept refusing account …`) and the seat needs a sign-in, since a refusal a fresh token does not fix, such as a deactivated workspace, needs attention. The seat also needs a sign-in once OpenAI refuses the refresh itself, or a renewal's result cannot be established; a refresh token that may already have been spent is never sent again. `GET /profiles/list` reports the next attempt as `renewalRetryAt`. An instance with `MERIDIAN_CREDENTIALS_READONLY=1` cannot see another instance's exchanges, so it can take up to about 20 seconds to show a failed renewal.

chatgpt.com sometimes refuses a seat's access token while its refresh token is still good. Meridian then renews the seat on its own within a minute (`[chatgpt] renewing account …: chatgpt.com refused its access token`), and the card shows "Next renewal" instead of asking for a sign-in. When the renewed token is refused too, it renews again 5 minutes later, then 30 minutes, 2 hours, and every 6 hours after that, for as long as OpenAI accepts the refresh token. The seat needs a sign-in only once OpenAI refuses the refresh itself, or a renewal's result cannot be established; a refresh token that may already have been spent is never sent again. `GET /profiles/list` reports the next attempt as `renewalRetryAt`.

When OpenAI refuses a renewal, the log line, the logged-out event and the `cause` field of `POST /profiles/chatgpt/refresh` name which refusal it was: `refresh token expired`, `refresh token already used` (another program renewed the same login first) or `refresh token revoked`. Any other refusal and a failure on OpenAI's side record `HTTP <status>`. An exchange without an answer records what went wrong: `timed out`, `connection lost`, `TLS failed (<code>)`, `request failed (<code>)` or `unreadable answer`. The error's own text is never logged, as it can quote the token.

A seat can be given its own renewal interval in hours, from 1 to 240, with `PATCH /settings/api/chatgpt` and `{"seatRenewalHours": {"<profile>": 24}}`; `null` removes it. That seat is then renewed that long after its access token was issued, and never later than a request would renew it. `GET /settings/api/chatgpt` lists each seat's `renewalHours`, and the log line names the interval. It exists to measure whether renewing more often changes how long a sign-in lasts; every other seat keeps the default.

Each seat's record in `auth-lifecycle.json` keeps its latest 64 renewals under `renewals`, apart from its login events: when, the outcome (`rotated`, `kept`, `refused` or `unverified`), the cause of a refusal, and the new access token's issue and expiry times.

A seat in Meridian's own store can be given its own renewal interval in hours, from 6 to 240: **Renew every** on its card, or `PATCH /settings/api/chatgpt` with `{"seatRenewalHours": {"<profile>": 24}}`, where `null` removes it. That seat is then renewed that long after its access token was issued, never later than a request would renew it; a token that does not say when it was issued is still left to the request path. The renewal pass reads the intervals every minute, so a change applies without a restart, and removing the seat drops its interval. Every other seat keeps the eighth day. `GET /settings/api/chatgpt` lists each seat's `renewalHours`, and the renewal log line names the interval. It exists to measure whether renewing more often changes how long a sign-in lasts. The six-hour minimum is there because each renewal spends the seat's refresh token, and a renewal that auth.openai.com throttles or fails logs the seat out; a saved interval below it is ignored. An instance with `MERIDIAN_CREDENTIALS_READONLY=1` never renews, interval or not.

Each such seat keeps its latest 64 renewals with its record in the store, and `/profiles/list` lists them under `renewals`, oldest first, beside `renewalHours` (`null` for the default): when, the `outcome` (`rotated` or `kept`, whether OpenAI issued a new refresh token; `refused`; or `unverified`, a failure on OpenAI's side), the `cause` of a refusal or failure, and the new access token's `issuedAt` and `expiresAt`. An attempt that never reached OpenAI, such as one after an interrupted exchange, records nothing. The card shows the interval under **Renewal** and the latest entry under **Last renewal**, with the ones before it in its tooltip. A seat whose login another tool owns has `renewalHours: null` and `renewals: []`.

### Copying a profile catalog to another Meridian

Use `GET /profiles/catalog` on the source and send its JSON unchanged to `POST /profiles/catalog/import` on the destination. The catalog contains names, aliases and cached account and plan facts. It does not transfer credentials, expiry dates, sign-in history, usage, quota, telemetry or routing settings. The source does not run a fresh auth or usage check. The response is not cached by HTTP clients, but the file still contains account identities such as email addresses: keep it private.

For instances with no Meridian API key (otherwise authenticate as for `/profiles/list`):

```sh
curl -fsS https://source.example.com/profiles/catalog \
  | curl -fsS -H 'Content-Type: application/json' --data-binary @- \
      http://127.0.0.1:3457/profiles/catalog/import
```

- The destination accepts a direct request to loopback or a same-origin request. Read-only credential mode refuses the import. Repeating an identical import does not make new profiles or reset sign-ins. Profiles absent from the source are reported as `localOnly`, not removed or renamed.
- A Claude account renamed on the source is renamed here too, if its profile here has no login of its own. If both names are already here, they become one profile under the new name, with its history; the old name keeps working. A profile the import leaves alone is listed under `refused` with the reason.
- A missing Claude subscription profile gets an empty local slot and its available aliases. Sign in on the destination normally. Locally learned facts win; catalog facts only fill gaps and are not used for a known different account. If the destination disables disk discovery (for example, by supplying `MERIDIAN_PROFILES`), it cannot create new Claude slots. Missing `api` and `oauth-token` profiles are refused: they need their own credentials and configuration.
- An unconnected ChatGPT seat appears as **Signed out** on `/profiles`. Start the destination with `MERIDIAN_CHATGPT_CREDENTIALS=owned` to use **Connect with ChatGPT** on its card, then sign in to the matching account and workspace on that machine. If Meridian follows an external owner, connect there instead. The real seat then replaces the placeholder under its saved name. An already-connected seat keeps its local name and sign-in; an unnamed connected seat may take a free catalog name.

See the [profile catalog API contract](../.agents/references/api-contract.md#profile-catalog-v1) for field names, status codes and the import report.

### Serving a companion with injected access tokens

An operator or fleet collector can read the master's current access tokens from `GET /profiles/access-tokens` and send the JSON to the companion's `POST /profiles/injected-tokens`. Both calls must be made directly to the receiving Meridian's loopback listener, with its API key if configured and with the contents of `token-routes.secret` from that instance's config directory in `X-Meridian-Token-Secret`. Use an authenticated machine-to-machine transport between hosts and do not log the document. This is **not** the profile catalog: the document contains bearer credentials, but never refresh tokens. The sender can add `source` with the master hostname for the card.

- Import replaces the entire previous set. Seed Claude subscription slots through the catalog first; ChatGPT seats need not be pre-created. Explicitly setting `MERIDIAN_CHATGPT_CREDENTIALS=off` disables injected ChatGPT seats too. Credential read-only mode accepts the push: the pushed access tokens go only into Meridian's own injected store and are never renewed, while every Keychain, credential-file and refresh-token write stays refused, so a standby that must not renew serves on the master's tokens.
- A usable local sign-in takes precedence. A Claude profile with no readable access token or refresh grant, or whose login history confirms logout, can borrow a token. A refused refresh grant still wins while its local access token is valid. An owned ChatGPT seat can borrow when it no longer serves: nothing can renew it and its access token has run out or was refused, or its access token has run out on a read-only instance, which cannot renew it. A new local sign-in takes precedence again. Borrowed credentials stop serving when they expire or are refused, never renew here, and are never re-exported. Push a new snapshot after the master renews; a successful push clears refusals for the previous snapshot.
- `/profiles/list` keeps reporting local sign-in state. The card gives the injected credential's source and expiry separately. `/health` continues to use `auth.loggedIn` and `chatgpt.ready` to indicate usable serving credentials, including injected ones. See the [access token transfer contract](../.agents/references/api-contract.md#injected-access-tokens-v1) for wire fields and status codes.

### Switching profiles

```bash
# CLI (while proxy is running)
meridian profile switch work

# Per-request header (any agent)
curl -H "x-meridian-profile: work" ...
```

A request with the header runs on that account or fails; it is never failed over to another one. A header naming a profile this Meridian does not have is answered `400` with error type `unknown_profile` rather than served from another account.

You can also switch profiles from the web UI — click an account card on the home page (`http://127.0.0.1:3456/`) or use the Profiles page at `/profiles`. The site header on every page shows which profile is active.

### Filter accounts by login state

With two or more accounts, `/` and `/profiles` show login-state chips beside the provider chips. **Needs auth** means Meridian has evidence the account needs sign-in. **Cannot reach the provider** means a connection failure prevented verification; **Unverified** means Meridian has no answer for another reason. Neither asks you to sign in. **Expires soon** is a signed-in Claude account whose refresh deadline is within `MERIDIAN_AUTH_RENEWAL_WARN_DAYS` (3 days by default); other confirmed logins are **Authenticated**. All chips start on; turn one off to hide its accounts. The browser remembers the choice for both pages, and **Show all states** turns every chip back on.

A link can open either page on given states without changing that remembered choice, alone or with `?provider=`:

```
/profiles?login=needs-auth
/profiles?login=needs-auth&provider=claude
/?login=expires-soon,needs-auth
```

An empty `?login=` turns every state chip off. A card that is updating after a sign-in stays on screen until its new state is known.

### Show only accounts with a full reset

**With full resets**, after the login-state chips, starts off. Turn it on to keep only the accounts that have an unused, unexpired full reset, including one Anthropic does not let you redeem right now. Fable resets and ChatGPT seats' resets do not count. It works on top of the other chips, and its number is how many accounts have one. The browser remembers it for both pages. `/profiles?resets=full` opens a page with it on, and `?resets=` with it off, without changing that remembered choice.

### Hide Fable resets you have no use for

A Fable reset gives back only Fable usage, so it is worth little on an account that hardly uses Fable. **Settings → Fable Resets → Hide Fable resets on accounts that barely use Fable** (`hideLowUseFableResets`, off by default) leaves those resets off the cards and tables of `/` and `/profiles`, together with their redeem button. Full resets always stay.

Meridian judges use by pace: it projects the account's Fable usage to the end of its week. 6% used two days into the week is heading for 21%, so with the limit at its default of 25% (`lowFableUsePercent`, 1 to 100) that account's Fable reset is hidden. An account that is already past the limit, or whose Fable usage is unknown, keeps its reset on the page. The reset itself is not touched: `/v1/usage/quota/all` still lists it and `POST /v1/usage/quota/reset` still redeems it.

### Sticky session routing

With multiple profiles (e.g. two Claude Max subscriptions), Meridian can distribute sessions across profiles automatically while preserving **session affinity** — Anthropic's prompt caching is per-account, so keeping a session on one account helps preserve its cache:

```bash
MERIDIAN_ROUTING=sticky meridian     # or set "routing": "sticky" in ~/.config/meridian/settings.json
```

- Each session is assigned to a profile by rendezvous hashing of its session id — **deterministic and stateless**, so assignments survive proxy restarts with no state to lose
- Removing a profile reassigns its sessions; adding one moves only sessions for which the new profile wins the hash. Other assignments stay unchanged
- A session's subagent/fork requests share its assignment (same session id → same account)
- The `x-meridian-profile` header still overrides everything, per request
- Default is `active` (all traffic to the active profile — the pre-existing behavior); sticky is opt-in

Request logs show the assignment (`profile=work(sticky)`), and `GET /profiles/list` reports the current `routing` mode.

### A home account per session

With `routing = "active+priority"`, every session lives on one account and stays there while that account can serve it, because changing account means writing the whole conversation into a new prompt cache. A session gets an account when it starts, right after it was compacted, when its cache has expired, or when its account closes: the first one in `profileOrder` with room for what the session is expected to use. Several accounts work side by side, and a small one takes only as many sessions as fit.

- Making a profile active offers new sessions to it first. It does not move running ones.
- Forcing a profile moves every session that may use it.
- Subagents get accounts of their own.
- When no account has room, the one with the most left is used. Requests are never refused for this.
- When a session's account has used up its five hours and they renew within ten minutes, the session waits for it instead of moving. Its client gets a `429` with `Retry-After` and asks again. Making another profile active, or forcing one, ends the wait: the session moves with its next request. `"renewalWaitMinutes"` in the settings file sets the longest wait, from 0 (never) to 20.
- `GET /profiles/sessions` shows who lives where, what is left, what moves have cost in the last 24 hours, and how many hours of work the open accounts still hold (`outlook`). Add `?session=<id>` to ask only for that and for when one session's prompt cache expires.

`"routingStrategy": {"claude": ...}` in the settings file, or Routing on the settings page, says how the accounts share the work:

- `balanced`: every session has an account of its own, as above.
- `round-robin`: all work is on one account until it closes or you activate another; then every conversation moves and loads its history again.
- `automatic` (default): balanced while moving all running sessions once would cost more than 5% of the five hours of your smallest account, spent or not, round-robin once it has been under 2.5% for an hour.

`MERIDIAN_SESSION_PLACEMENT=0` forces round-robin, `1` balanced. ChatGPT seats have a setting of their own, `"routingStrategy": {"chatgpt": ...}`:

- `automatic` (default): a session stays on its seat while its cache is warm, about half an hour, and otherwise goes to the seat with the most left until it renews, so that all seats run down together. A usage reserve counts as the end of a seat, and borrowed seats come last. OpenAI keeps most of a session's cache when it changes seat, so this costs next to nothing.
- `round-robin`: all work is on the active seat until it closes, then on the next in the pool order.

### Priority failover routing

**Opt-in.** With multiple profiles, `routing = "priority"` drains an ordered account pool: unpinned requests prefer the highest-priority account, and when it can no longer serve (a spent quota window, or a subscription the account can't bill), the request **fails over automatically** to the next account in the order — usually before the client sees any error:

```bash
MERIDIAN_ROUTING=priority MERIDIAN_PROFILE_ORDER=work,personal meridian
# or set "routing": "priority" and "profileOrder": ["work","personal"] in
# ~/.config/meridian/settings.json — both editable live at /settings
# Set "priorityFailback": "next-user-turn" in the settings file to change
# failback behavior. MERIDIAN_PRIORITY_FAILBACK overrides the settings value.
```

- **Conversations keep their account** while it's healthy — a session never flips accounts just because the pool preference changed (protects per-account prompt caches). A session on an exhausted account fails over and then stays on its new account. A conversation is identified by its session header when the client sends one, and otherwise by a fingerprint of its opening message and project directory — so keyless clients get the same affinity. A conversation with a session header also keeps its account across a Meridian restart: Meridian resumes it on the account that served it last.
- **Failback policy**: `new-conversation` is the default and current behavior. When the preferred account recovers, new conversations use it while existing conversations stay on their fallback. With `next-user-turn`, Meridian switches an existing OpenCode or Pi conversation only on a fresh HMAC-attested, visible primary human turn, using a full-history fresh backing session on the preferred account. Hidden/title/summary/compaction, fork, subagent, keyless, malformed, replayed, and explicitly pinned requests cannot promote. Tool-loop continuations retain and atomically refresh the current route. If the preferred account refuses before content, the fallback session is retained. After assistant content, structured output, or a tool side effect, Meridian never replays the turn on another account. Pi needs the extension from `meridian setup --client pi`; other adapters retain `new-conversation` behavior.
- **One-time setup for `next-user-turn`**: rerun `meridian setup` after upgrading. Setup creates `~/.config/meridian/opencode-turn.key` as a 32-byte key with mode `0600` and configures the matching V1 or V2 plugin; `meridian setup --client pi` uses the same key for the Pi extension. Missing or invalid keys fail closed: requests still work, but they cannot promote. If OpenCode or Pi and Meridian run in separate hosts or config homes, set the same 32-byte base64url `MERIDIAN_OPENCODE_ATTESTATION_KEY` in both environments instead of relying on the shared file. Attestations bind the immutable creation time of the client's user message and are accepted only for the short freshness window; an old A-B-A replay keeps A's old time even after a restart and cannot cross B's durable high-water mark.
- **Exposed turns are replay-fenced durably.** Meridian records an exact attempt claim before SDK work starts and clears it only with terminal route/session finalization, a proven pre-exposure account failure, or an explicitly identified validation rejection before any SDK call. The Haiku thinking compatibility check releases its claim before returning the validation error, so the client can correct and retry the same human turn. A crash, cancellation, assistant output, structured output, or tool execution leaves the claim fail-closed. Retrying the same, older, missing, or invalid attestation then returns `503` before any SDK call; only a strictly newer trusted human turn can supersede the uncertain attempt.
- **Exhaustion is tracked in-memory.** A quota refusal uses that account's own reported reset time (conservative 10-minute default when unknown), refined shortly after by an authoritative check against the usage API that can extend — never shorten — the cooldown once that account's five-hour window is confirmed exhausted. A billing refusal has no reset to wait for, so it takes the conservative default unrefined — the account is simply re-probed later, since only a human can fix a subscription. The home page shows `#n in pool` and `exhausted · resets in …` badges per account.
- **A quota refusal speaks for the whole account.** Profiles signed in to one Claude account share its quota, so a quota refusal on one also cools down every other profile signed in to that account at that moment, and the request moves on to a different account without trying them. Only the account and organization UUIDs read for the token each profile stores now count: a profile re-logged into another account is not affected, and the email and organization name that can raise a duplicate badge never steer routing. A billing refusal still benches only its own profile. A token renewal makes a profile's account record stale until the next read, and records are re-read when a Meridian page polls the profile list. With no page open, a twin whose token renewed is still tried once.
- **A per-model weekly limit benches only that model.** When Anthropic says an account's weekly allowance for one model ran out (for example `seven_day_fable`), the pool skips that account only for requests of that model until that allowance resets; other models keep using it. Other profiles signed in to that account skip it for that model too. The account's `spent` entry on `/v1/usage/quota/all` then carries `modelFamily` (`"fable"` here); it is `null` whenever the refusal benched the whole account or nothing.
- When **no** account can take a request, because every candidate refused or every one is held back by a reserve or by Extra Usage `never`, Meridian answers `429` with `Retry-After` (or, once a stream has started, one SSE error frame) of type `rate_limit_error` and `code: "no_routable_account"`. Its message reads `No routable Claude account: <why> (incident <id>)`, and it lists each account with its reason (`spent`, `model_benched`, `reserve_held`, `weekly_held`, `extra_usage_off`, `excluded`, `held`, `no_cvp`, `no_restricted`, and on a companion `awaiting_push` when the pushed access token has expired and no newer push has arrived) and when it reopens (`resets_at`), plus the pool's soonest opening (`reset_at`). `GET /profiles/events` reports the same incident as `pool_exhausted` events and, once any account serves again, one `pool_recovered`. A pool that ran out only on billing refusals keeps the last-tried account's error and its own status, because waiting will not fix a subscription.
- An explicit `x-meridian-profile` header always bypasses the pool (per-session pinning keeps working).
- If the Claude SDK reports that its OAuth session expired and could not be refreshed, priority routing tries another eligible profile only before exposure. If none can serve, the same park error lists the rejected login as `logged_out` (local) or `awaiting_push` (borrowed). Local credentials can be retried after a minute or as soon as Meridian observes a different access token. A turn that has already exposed output or a tool side effect is never replayed or parked for this failure.
- A request with `x-meridian-require: cvp` goes only to an account that holds Cyber Verification Program access on the requested model. It has its own order and active pointer, `cvpProfileOrder` (empty: the pool order) and `cvpActiveProfile`, and its own managed exclusions `cvpManagedExcludedProfiles` in place of `routingManagedExcludedProfiles`, all set through `PUT /settings/api/routing`; ordinary work never reads them. Meridian learns that access from refusals that report it and from claude.ai readings posted to `POST /profiles/<id>/cvp-access`; `/profiles/list` shows it per account as `cvpAccess`, and `GET /v1/models` with the same header lists only the models some reachable account holds it on. With no such account the answer is `no_routable_account` with reason `no_cvp`. A request that also pins `x-meridian-profile` goes to that account, and is refused unsent with `403` `profile_no_cvp` when the account's map shows the model without access; an account with no reading for the model is tried.
- A request with `x-meridian-require: restricted` never goes to an account that holds Cyber Verification Program access on any model, so ordinary work leaves those accounts' weekly allowance to cvp work. It follows the ordinary active pointer, order and exclusions among the other accounts, and `GET /v1/models` with the header lists only what they serve. When every account holds CVP access the answer is `no_routable_account` with reason `no_restricted`; a pin to a holder is refused unsent with `403` `profile_has_cvp`. `GET /settings/api/routing` lists the eligible accounts as `restrictedProfiles`. `cvp` and `restricted` together are refused with `400`.
- A request with `x-meridian-cyber-retry: cvp` asks Meridian to retry a cyber safeguard refusal once on an account that holds Cyber Verification Program access, without bothering the client. The refusal must come before any text, tool call or tool work; thinking shown before it is fine, and the retry's answer continues the same message. The refusing account is not benched. If the CVP account refuses too, or none can take it, the client gets the original refusal unchanged, except that it says what became of the retry. The conversation then stays on the CVP account while its prompt cache is warm and the requests keep sending the header. The header does nothing with `x-meridian-profile` or `x-meridian-require`, and any value other than `cvp` is refused with `400`. If that account runs out or fails during such a turn, the turn goes to the ordinary accounts instead. The retry ignores a loaner tier. Every refusal and its outcome is also written to the diagnostic log (`GET /telemetry/logs`, category `routing`). `GET /profiles/cyber-refusals` counts what became of each refusal. Every cyber refusal a client receives, with the header or without, carries `error.cyber_retry`: `refused` (a CVP account was asked and refused too), `failed` (one was tried and ended without an answer) or `none` (none was tried). With the header, the same value is also the last line of the error message, `[cyber-retry: refused]`, `[cyber-retry: failed]` or `[cyber-retry: none]`, for clients that keep only the message. `/v1/chat/completions` and `/v1/responses` accept the header too. `GET /settings/api/routing` lists `cyber-refusal-retry-v1` and `cyber-refusal-retry-v2` in `capabilities`.
- A supervisor that keeps CVP accounts for cybersec work lists them in its managed exclusions with evidence reason `cybersec-preserved`. Whether ordinary unpinned work keeps off them is decided per request: `x-meridian-cybersec-preservation: on` keeps it off, `off` lets it use them (every other exclusion and skip still applies), and without the header `cybersecPreservationDefault` in `PUT /settings/api/routing` decides (unset: on). While that default is off, the active pointer may rest on a preserved account. Telemetry records each such request's `cybersecPreservation` and whether the header or the default set it (`cybersecPreservationSource`). Any other header value is refused with `400`.
- **Weekly reserve (opt-in).** Hold back part of an account's weekly allowance, for example for someone who uses that account directly outside Meridian. Once its weekly usage reaches 100% minus the reserve, the pool skips it until the weekly window resets:

  ```bash
  MERIDIAN_WEEKLY_RESERVE=personal=20 meridian
  # or "weeklyReserve": { "personal": 20 } in ~/.config/meridian/settings.json
  ```

  The reserve is approximate. It reads only usage Meridian has already observed (the SDK's rate-limit events and any cached usage reads) and never makes extra usage requests, so it can land a few percent past the line, and an account Meridian has not measured yet is not held. Right after a restart that means no protection until a usage read succeeds (the dashboard and desktop app read usage while open, and the usage endpoint rate-limits), or until the SDK reports weekly usage on a response. A conversation already on the account moves to the next account on its next turn. Internal work that may only resume its existing route (for example a title or compaction request) keeps it. Cache-keepalive pings skip a held account. When every account in the pool is holding its reserve, Meridian answers `429` with a `Retry-After` for the earliest weekly reset (capped at 24 hours). Explicit `x-meridian-profile` pins and the `active`/`sticky` modes are not affected. Changes are logged as `priority.weekly_reserve_held` and `priority.weekly_reserve_released`; a value outside 1–99 or a profile name that doesn't exist is logged (`priority.weekly_reserve_invalid`, `priority.weekly_reserve_unknown_ids`) and ignored.
- **Extra Usage comes last.** An account whose plan windows are spent but that keeps serving on paid Extra Usage is moved behind every account that still has plan allowance, and a conversation on it moves to such an account on its next turn. Meridian sees this from the SDK's `isUsingOverage` on the account's last response (only from its five-hour, weekly or account-wide limit; an Opus- or Sonnet-only weekly limit does not move the account for other models), or from a cached usage read that shows a spent five-hour or weekly window; it never makes extra usage requests for it. Once no account has plan allowance left, the pool uses Extra Usage in its normal order. `MERIDIAN_CLAUDE_EXTRA_USAGE` (or `"claudeExtraUsage"` in the settings file) changes this: `reserve` (default) as described, `never` stops routing to an account once it is seen on Extra Usage and answers `429` with a `Retry-After` for the earliest plan reset when no other account can take the work. `never` is not a spending cap: Meridian only learns an account is on Extra Usage from a response, so the first turn after a plan window runs out can already be paid, and internal work that must resume its existing route (such as a title or compaction request) still runs there. Set a spending limit on the account itself if you need a hard cap. With `immediately`, Meridian treats Extra Usage like plan allowance. Cache-keepalive pings never run on such an account. Changes are logged as `priority.extra_usage_last_resort`. Pins and the `active`/`sticky` modes are not affected.
- Failovers are logged (`profile.failover` in the diagnostic stream; `profile=<id>(priority)` in request lines).

### Held profiles

A profile can be held out of rotation, for example to measure what one job spends on an account nothing else touches. `routingHeldProfiles` in `PUT /settings/api/routing` (a supervisor writes the whole list; `GET` returns it) names Claude profiles or ChatGPT seats that:

- take no unpinned work, are skipped by priority failover, and are moved off when they are the active profile;
- are never warmed: `POST /profiles/<id>/warm` on one answers `409` with `profile_held`;
- cannot be made active (`POST /profiles/active` answers `409` with `profile_held`);
- still serve every request pinned to them with `x-meridian-profile`.

Unlike `routingExcludedProfiles`, which refuses pinned work and still allows warms, a hold refuses warms and still allows pinned work.

`routingManagedExcludedProfiles` (a supervisor's list, written through the same endpoint) keeps a profile out of unpinned work and off the active pointer, but a request pinned to it with `x-meridian-profile` is served there. Only the user's own `routingExcludedProfiles` refuses a pin (`409` with `profile_excluded`). A supervisor may say why in `routingManagedReasons` (`{"loaner-bob": "loaner outside its harvest window"}`); Home and Profiles show that text when someone tries to activate the profile.

### Forcing a forbidden profile

Settings, Routing, **Allow forcing a forbidden profile** (off by default) lets you activate a Claude profile that a supervisor keeps out of work, through its managed exclusions, its held list or a usage reserve. The refusal dialog then offers **Activate anyway**. The profile stays active for up to five hours, and only the unrestricted providers use it: ordinary work still follows the supervisor's lists, and pauses when they leave no account. The force ends early when the account runs out of allowance. An account that is already out when you force it gets 15 minutes; if it has allowance again by then, the force stays for its full five hours. You can release it using the link on its card or the Release button beside the setting. Your own exclusion list and a missing login are never forced past. Turning the setting off ends a force in effect.

A switch away from a forced profile is refused with `profile_forced`. The dialog offers **Release and switch** when it asks you only to release the current profile. If it also asks you to force the target profile, one button, **Release &lt;profile&gt; and activate anyway**, confirms both actions. If the blockers appear in separate dialogs, the page remembers what you already approved for that switch. Meridian releases only the forced profile shown in the dialog, and only if the switch succeeds.

### Refreshing a profile

The refresh icon on each card re-reads what Meridian knows about that profile right away, for example after a reset or a re-login made outside Meridian, and shows one line per part:

- **Login:** asks Claude Code again whether the profile is signed in and which account it holds. If it now holds another account, what Meridian knew about the previous one is dropped first.
- **Usage:** re-reads usage from Anthropic (or ChatGPT). Routing and reserves see the new figures at once, and refusals the new reading shows are over are cleared.
- **Models:** re-lists the models the account may use.
- **CVP:** Meridian cannot read Cyber Verification Program access itself; the line says how old the last claude.ai reading is.

Each part is re-read at most once per profile per 30 seconds. `POST /profiles/<id>/refresh` does the same from a script; `POST /profiles/<id>/usage/refresh` re-reads usage alone.

### Profile commands

| Command | Description |
|---------|-------------|
| `meridian profile add <name> [--headless]` | Add a profile and authenticate via Claude OAuth; `--headless` prints a URL, prompts for the returned code, and stores the exchanged credentials |
| `meridian profile add <name> --oauth-token [TOKEN]` | Add a headless profile from a `claude setup-token` value (prompts when `TOKEN` is omitted) |
| `meridian profile list` | List profiles and auth status |
| `meridian profile switch <name>` | Switch the active profile (requires running proxy) |
| `meridian profile login <name> [--headless]` | Re-authenticate an expired profile, adding it first if that name has no profile yet (browser-login profiles only); `--headless` uses the URL/code flow |
| `meridian profile remove <name>` | Remove a profile and its credentials |

### How it works

Each profile stores its credentials in its configured `CLAUDE_CONFIG_DIR`. CLI-created profiles normally use `~/.config/meridian/profiles/<name>/`; browser-created profiles use an exclusive `.add-*` directory under the same parent. OAuth-token profiles use the name-derived directory layout, but the token itself lives in `~/.config/meridian/profiles.json` and is fed to the SDK via `CLAUDE_CODE_OAUTH_TOKEN`, so that directory holds only SDK state (sessions, settings) and never the credential. When a request arrives, Meridian resolves the profile in priority order:

1. `x-meridian-profile` request header (per-request override)
2. Active profile (set via `meridian profile switch` or the web UI)
3. First configured profile

Session state is scoped per profile — switching accounts won't cross-contaminate conversation history.

A conversation that comes back to a profile after turns on another is not resumed from the copy it left there. That copy ends where the conversation was when it left, and a resume would send it the turns taken elsewhere without the replies given there. When another profile's copy holds more of the history the client sends, the history is replayed into a fresh session instead (`diverged=moved-on-elsewhere` in the request log). The profile's own copy is still resumed when nothing elsewhere holds more, for example after a rewind to a point it holds.

### Environment variable configuration

For advanced setups (CI, Docker), profiles can also be provided via environment variable:

```bash
export MERIDIAN_PROFILES='[
  {"id":"personal","claudeConfigDir":"/path/to/config1"},
  {"id":"work","claudeConfigDir":"/path/to/config2"},
  {"id":"ci","oauthToken":"sk-ant-oat01-..."}
]'
export MERIDIAN_DEFAULT_PROFILE=personal
meridian
```

Profile shapes:

- `claudeConfigDir` — points at a `~/.claude`-style directory; uses Claude Max OAuth from that dir
- `apiKey` (with optional `baseUrl`) — direct Anthropic API access; sets `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL`
- `oauthToken` — long-lived token from `claude setup-token`; sets `CLAUDE_CODE_OAUTH_TOKEN`. Meridian creates an isolated SDK state directory automatically; no credential mount is needed

When `MERIDIAN_PROFILES` is set, it takes precedence over disk-configured profiles. When unset, Meridian auto-discovers profiles from `~/.config/meridian/profiles.json` on each request. `MERIDIAN_CONFIG_DIR` moves that file and the `profiles/` directory beside it, so a second instance can keep its own accounts — see [Relocating the config directory](configuration.md#relocating-the-config-directory).

Related environment variables:

- `MERIDIAN_ROUTING=sticky` — enable [sticky session routing](#sticky-session-routing) across profiles (default `active`)
- `MERIDIAN_ADAPTER_INSTANCES='{...}'` — define [adapter instances](agents.md#adapter-instances) inline instead of via `~/.config/meridian/adapter-instances.json`
