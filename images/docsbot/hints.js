/**
 * Small, pure helpers for /ask: the page hint a client may send, the route
 * boost it turns into, and what counts as a refusal. Kept apart from server.js
 * so they can be tested without booting an index.
 */

const ROUTE_MAX = 200;
// The page hint multiplies the score of console chunks whose route is the
// page the user is on (exact) or one of its parents (prefix). A hint, not an
// override: at 1.15 a console chunk that barely matches the question still
// loses to a fact sheet that answers it, while among close candidates the
// page the user is looking at wins.
const ROUTE_BOOST = Number(process.env.ROUTE_BOOST || 1.15);
const ROUTE_PREFIX_BOOST = Number(process.env.ROUTE_PREFIX_BOOST || 1.07);

/**
 * A console path, or null. It must start with "/", be at most 200 characters,
 * carry no scheme or host ("//evil", "/x?u=https://..."), no whitespace, quotes
 * or angle brackets. The query and fragment are dropped (they are not part of
 * the page) and so is a trailing slash. Route patterns like /apps/:name pass.
 */
function cleanRoute(raw) {
  if (typeof raw !== 'string') return null;
  const r = raw.trim();
  if (!r.startsWith('/') || r.startsWith('//') || r.length > ROUTE_MAX) return null;
  if (r.includes('://') || /[\s\\<>"'`]/.test(r) || /[\u0000-\u001f\u007f]/.test(r)) return null;
  const p = r.split(/[?#]/)[0].replace(/\/+$/, '');
  if (!/^[A-Za-z0-9\-._~%/:@]*$/.test(p)) return null;
  return p || '/';
}

/**
 * The page hint from an /ask body: { route, mode?, signedIn? }. Anything that
 * does not validate is dropped rather than refused, so a client bug costs the
 * hint, never the answer. It is only ever used to rank chunks: none of it goes
 * into the prompt.
 */
function cleanPage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const route = cleanRoute(raw.route);
  if (!route) return null;
  const page = { route };
  if (typeof raw.mode === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(raw.mode)) page.mode = raw.mode;
  if (typeof raw.signedIn === 'boolean') page.signedIn = raw.signedIn;
  return page;
}

const segments = r => r.split('/').filter(Boolean);
// ":name" in a pack route stands for any one segment of the page's path.
const segMatch = (doc, page) => doc === page || doc.startsWith(':');

/** The multiplier for a chunk at `docRoute` when the user is on `pageRoute`. */
function routeBoost(docRoute, pageRoute) {
  if (!docRoute || !pageRoute) return 1;
  const d = segments(docRoute);
  const p = segments(pageRoute);
  if (d.length > p.length) return 1;
  for (let i = 0; i < d.length; i += 1) if (!segMatch(d[i], p[i])) return 1;
  if (d.length === p.length) return ROUTE_BOOST;
  // "/" is the parent of everything, so as a prefix it says nothing.
  return d.length ? ROUTE_PREFIX_BOOST : 1;
}

const sameRoute = (docRoute, pageRoute) => routeBoost(docRoute, pageRoute) === ROUTE_BOOST;
const LINK_KINDS = new Set(['page', 'flow']);

/**
 * Console pages to offer as buttons, chosen here rather than by the model
 * (fluxai:tiny-v9 does not write "(/path)" even when told to). From the
 * retrieved hits: console chunks of kind page or flow that carry a route,
 * best score first, whose own cosine to the question is at least `minCos`,
 * one per route, at most `max`, never the page the user is already on, never
 * a pattern route ("/apps/:name") that cannot be opened as is, and never a
 * page open only to the team (audience "team", sources.js consoleChunks).
 */
function consoleLinks(hits, { pageRoute = null, minCos, max = 2 } = {}) {
  const out = [];
  const seen = new Set();
  for (const h of [...hits].sort((a, b) => (b.score || 0) - (a.score || 0))) {
    if (out.length >= max) break;
    if (h.tier !== 'console' || !h.route || !LINK_KINDS.has(h.kind) || h.route.includes(':') || h.audience === 'team') continue;
    if (!(h.cos >= minCos) || seen.has(h.route)) continue;
    if (pageRoute && sameRoute(h.route, pageRoute)) continue;
    seen.add(h.route);
    out.push({ route: h.route, title: h.title || h.route });
  }
  return out;
}

/**
 * The fixed refusal and the ways a small model says "I don't know" in its own
 * words. Neither is worth caching: the next refresh of the live sources may
 * well cover the question, and a cached refusal would keep refusing it.
 */
const REFUSAL = [
  /not covered in the documentation/i,
  /^(sorry|i'?m sorry|unfortunately)\b/i,
  /^i (do not|don'?t|cannot|can'?t|could not|couldn'?t) (know|find|answer|help|say|tell)/i,
  /^i'?m not (sure|able)/i,
  /^(the )?(documentation|docs) (does not|doesn'?t) (say|cover|mention|contain|describe)/i,
];
const isRefusal = text => REFUSAL.some(re => re.test(String(text || '').trim()));

/** Whether a finished answer may go into the answer cache. */
const cacheable = ({ answer, live }) => Boolean(answer && answer.trim()) && !live && !isRefusal(answer);

module.exports = { cleanRoute, cleanPage, routeBoost, consoleLinks, isRefusal, cacheable, ROUTE_BOOST, ROUTE_PREFIX_BOOST };
