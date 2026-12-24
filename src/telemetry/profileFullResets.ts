/**
 * The "With full resets" chip: on, it leaves only the accounts holding an
 * unused full reset on `/` and `/profiles`.
 *
 * It is not a sixth login state. An account in any login state can have a full
 * reset, so the chip narrows what the provider and login-state chips leave on
 * screen, and unlike them it starts off. It says so by its look: a filter
 * glyph in place of their dot, and the interactive blue instead of a state's
 * colour.
 *
 * An account counts while the `full` group of freeResetView() (freeResets.ts)
 * has any `available`: the number its card shows, resets Anthropic holds back
 * right now included. Fable and unrecognised resets do not count, and a
 * ChatGPT seat never does. The count covers every listed account, whatever the
 * other chips hide, as the login-state counts do.
 *
 * Until the page has had one usage answer the filter hides nothing and shows
 * no count, and a poll that fails keeps the last answer, so a remembered
 * filter never empties the page over a missing reading. Each redraw counts
 * again, which is when a reset that has expired drops out.
 *
 * The choice is remembered in localStorage for both pages; `?resets=full` in a
 * link turns it on for that visit and an empty `?resets=` turns it off, under
 * the rules of profileFilterUrl.ts. The chip exists only while two or more
 * accounts are listed, as the login-state chips do.
 */

import { profileFilterUrlJs } from "./profileFilterUrl"

/** localStorage key: "true" while the chip is on. */
export const FULL_RESETS_KEY = "meridian.fullResetsOnly"

/** Query parameter that turns the chip on or off (profileFilterUrl.ts). */
export const FULL_RESETS_URL_PARAM = "resets"

/** Shown in place of the grid when no account the other chips leave has a full reset. */
export const FULL_RESETS_NONE_SHOWN_HTML = 'No account shown has a full reset. '
  + '<button type="button" class="provider-show-all" data-reset-chip="*">Turn this filter off</button>'

const ICON_FILTER_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M.75 3h14.5a.75.75 0 010 1.5H.75a.75.75 0 010-1.5zM3.75 7h8.5a.75.75 0 010 1.5h-8.5a.75.75 0 010-1.5zM6.75 11h2.5a.75.75 0 010 1.5h-2.5a.75.75 0 010-1.5z"/></svg>'

export const profileFullResetsCss = `
  .reset-chip { --brand: var(--accent); --brand-bright: var(--accent); --brand-rgb: 88,166,255; }
  .reset-chip svg { flex-shrink: 0; }
  .reset-chip[aria-pressed="true"] svg { color: var(--accent); }
`

/**
 * The browser half, as `meridianFullResets`. Interpolated verbatim into each
 * page's inline script after profileFactsJs and freeResetView, which it calls;
 * the tests evaluate this exact text.
 */
export const profileFullResetsJs = `
var meridianFullResets = (function () {
  var STORAGE_KEY = ${JSON.stringify(FULL_RESETS_KEY)};
  var URL_PARAM = ${JSON.stringify(FULL_RESETS_URL_PARAM)};
  var NONE_SHOWN_HTML = ${JSON.stringify(FULL_RESETS_NONE_SHOWN_HTML)};
  var storage = null;
  try { storage = localStorage; } catch (_) { storage = null; }
  var filterUrl = ${profileFilterUrlJs};
  // Whether ?resets= decides the chip, rather than the remembered choice.
  var fromUrl = false;
  var on = false;

  // Called again on popstate, when the address can change under the page.
  function fromLocation() {
    var named = filterUrl.read(URL_PARAM, ['full']);
    fromUrl = named !== null;
    if (fromUrl) { on = named.length > 0; return; }
    try { on = !!storage && storage.getItem(STORAGE_KEY) === 'true'; } catch (_) { on = false; }
  }
  fromLocation();

  function setOn(next) {
    if (on === !!next) return;
    on = !!next;
    if (fromUrl) { filterUrl.write(URL_PARAM, on ? ['full'] : []); return; }
    try { storage.setItem(STORAGE_KEY, String(on)); } catch (_) { /* a lost preference is not worth failing over */ }
  }

  // The last usage answer's entries by profile id; null until there is one.
  var entries = null;
  var total = 0;
  var count = 0;
  var withFull = Object.create(null);

  function hasFull(p) {
    if (isChatGptProfile(p)) return false;
    var entry = entries[p.id];
    var view = entry ? freeResetView(entry.bankedResets, Date.now(), entry) : null;
    return !!view && view.groups.some(function (g) { return g.kind === 'full' && g.available > 0; });
  }

  // Each redraw's accounts and the /v1/usage/quota/all answer behind them.
  function update(profiles, quota) {
    if (quota && Array.isArray(quota.profiles)) {
      entries = Object.create(null);
      quota.profiles.forEach(function (q) { entries[q.id] = q; });
    }
    total = profiles.length;
    count = 0;
    withFull = Object.create(null);
    if (entries) profiles.forEach(function (p) { if (hasFull(p)) { withFull[p.id] = true; count++; } });
  }

  function visible(id) { return !on || total < 2 || !entries || !!withFull[id]; }

  function title() { return on ? 'Show all accounts again' : 'Show only accounts with an unused full reset'; }

  function chipsHtml() {
    if (total < 2) return '';
    return '<div class="provider-chips reset-chips" role="group" aria-label="Free resets">'
      + '<button type="button" class="provider-chip reset-chip" data-reset-chip="full" aria-pressed="' + on + '" title="' + title() + '">'
      + '${ICON_FILTER_SVG}With full resets<span class="provider-chip-count">' + (entries ? count : '\\u2014') + '</span></button></div>';
  }

  function noneShownHtml(hiddenNow) {
    return '<div class="provider-none reset-none"' + (hiddenNow ? ' hidden' : '') + '>' + NONE_SHOWN_HTML + '</div>';
  }

  function syncChips(root) {
    var chips = root ? root.querySelectorAll('.provider-chip[data-reset-chip]') : [];
    for (var i = 0; i < chips.length; i++) {
      chips[i].setAttribute('aria-pressed', String(on));
      chips[i].setAttribute('title', title());
    }
  }

  // Applies a click on the chip or on the empty line's button, and returns
  // which ('*' for the button); null when the click was on neither.
  function onClick(target) {
    var chip = target && target.closest ? target.closest('[data-reset-chip]') : null;
    if (!chip) return null;
    var id = chip.getAttribute('data-reset-chip');
    setOn(id === '*' ? false : !on);
    return id;
  }

  return {
    update: update,
    isOn: function () { return on; },
    visible: visible,
    fromLocation: fromLocation,
    setOn: setOn,
    chipsHtml: chipsHtml,
    noneShownHtml: noneShownHtml,
    syncChips: syncChips,
    onClick: onClick
  };
})();
`
