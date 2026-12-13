/**
 * Live sources: the help centre's articles and the products' release notes.
 *
 * The corpus is a snapshot baked into the image, rebuilt by hand
 * (tools/build-corpus.sh). That suits documentation that changes monthly; it
 * does not suit the help centre, whose articles are written from what customers
 * ask this week, or release notes, which are the only place a new version is
 * described. Baked in, both were weeks stale the day an image shipped.
 *
 * So these two are fetched by every instance, at boot and every
 * SOURCES_REFRESH_MS, embedded, and swapped into the index in place of the
 * previous fetch (server.js refreshLiveSources). Nothing to rebuild or
 * redeploy: an article published on the help centre is retrievable within the
 * refresh interval. A failed fetch keeps the previous copy.
 *
 * Help centre: Frappe Helpdesk's guest API - categories, the published Public
 * articles in each, and each article as Markdown. Release notes: GitHub
 * releases for the repositories in RELEASE_REPOS, and Zelcore's changelog,
 * which is where Zelcore writes its notes (its GitHub releases carry none).
 * Console: the Flux Cloud console's knowledge pack (CONSOLE_KNOWLEDGE_URL), a
 * JSON file the console publishes with every release: its pages, how-to flows,
 * API summary and legal summaries, each with the console path it lives at.
 */
const { cleanRoute } = require('./hints.js');

const HELP_CENTRE = (process.env.HELP_CENTRE_URL || 'https://support.runonflux.io').replace(/\/$/, '');
// "Product name=owner/repo", comma-separated.
const RELEASE_REPOS = (process.env.RELEASE_REPOS ||
  'FluxOS=RunOnFlux/flux,SSP Wallet=RunOnFlux/ssp-wallet,SSP Key=RunOnFlux/ssp-key')
  .split(',').map(s => s.trim()).filter(Boolean)
  .map((s) => { const [product, repo] = s.split('='); return { product: product.trim(), repo: (repo || '').trim() }; })
  .filter(r => r.product && r.repo);
const ZELCORE_CHANGELOG = process.env.ZELCORE_CHANGELOG ??
  'https://raw.githubusercontent.com/zelcore-io/zelcore/master/changelog.md';
const RELEASES_PER_PRODUCT = Number(process.env.RELEASES_PER_PRODUCT || 5);
const MAX_SECTION = 1800; // characters; longer sections are split at paragraphs
// The console's knowledge pack. Empty disables it.
const CONSOLE_KNOWLEDGE_URL = process.env.CONSOLE_KNOWLEDGE_URL ?? 'https://cloud.runonflux.com/knowledge/console.json';
// Defensive caps. The pack is ours, but it is fetched by every instance and
// embedded on CPU: a generator bug that emitted every string ten times must
// not cost an instance its memory or an hour of embedding. A pack over the
// byte cap is refused whole (the previous copy stays); past the doc cap the
// rest is dropped with a log line; a doc's text past the char cap is cut.
const CONSOLE_MAX_BYTES = Number(process.env.CONSOLE_MAX_BYTES || 4 * 1024 * 1024);
const CONSOLE_MAX_DOCS = Number(process.env.CONSOLE_MAX_DOCS || 800);
const CONSOLE_DOC_CHARS = Number(process.env.CONSOLE_DOC_CHARS || 8000);
const CONSOLE_KINDS = new Set(['page', 'flow', 'api', 'legal', 'mcp', 'faq']);
// The first line of every passage of a doc marked audience "team" (server.js's prompt names it).
const TEAM_NOTE = 'Team preview: Flux Compute is not open to customers yet.';

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'flux-docsbot' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return res.json();
}

async function getText(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'flux-docsbot' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return res.text();
}

/**
 * A body of at most `max` bytes, or an error. Checked as it streams, so an
 * oversized file is abandoned at the cap instead of being buffered first.
 */
async function getTextCapped(url, max) {
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'flux-docsbot' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  if (Number(res.headers.get('content-length') || 0) > max) throw new Error(`${url} is over ${max} bytes`);
  const parts = [];
  let size = 0;
  for await (const piece of res.body) {
    size += piece.length;
    if (size > max) throw new Error(`${url} is over ${max} bytes`);
    parts.push(piece);
  }
  return Buffer.concat(parts.map(p => Buffer.from(p))).toString('utf8');
}

/** Split long text at paragraph breaks so no piece passes `max` characters (one long paragraph stays whole). */
function splitLong(text, max = MAX_SECTION) {
  if (text.length <= max) return [text];
  const out = [];
  let cur = '';
  for (const para of text.split(/\n{2,}/)) {
    if (cur && cur.length + para.length + 2 > max) { out.push(cur); cur = ''; }
    cur = cur ? `${cur}\n\n${para}` : para;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * One help-centre article as chunks: its lead (the text before the first "## "),
 * then one per section. Each chunk starts with the article title, so a section
 * like "Still stuck?" still says what it belongs to.
 */
function articleChunks({ name, title, category, markdown }) {
  const url = `${HELP_CENTRE}/help/articles/${name}`;
  const body = String(markdown || '').replace(/\r/g, '').replace(/^# .*\n+/, '').trim();
  const parts = body.split(/\n(?=## )/);
  const chunks = [];
  for (const part of parts) {
    const m = /^## (.*)\n?/.exec(part);
    const section = m ? m[1].trim() : '';
    const text = (m ? part.slice(m[0].length) : part).trim();
    if (!text) continue;
    for (const piece of splitLong(text)) {
      chunks.push({
        source: 'support.runonflux.io/help',
        heading: [category, title, section].filter(Boolean).join(' › '),
        url,
        tier: 'help',
        text: `${title}${section ? ` - ${section}` : ''}\n${piece}`,
      });
    }
  }
  return chunks;
}

/** GitHub release notes, without the per-PR author and link noise. */
function cleanReleaseBody(body) {
  return String(body || '')
    .replace(/\r/g, '')
    .replace(/ by @[\w-]+ in https:\/\/github\.com\/\S+/g, '')
    .replace(/^\*\*Full Changelog\*\*.*$/gm, '')
    .replace(/^## New Contributors[\s\S]*?(?=^## |$(?![\s\S]))/m, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * One short chunk per product stating its latest version, phrased as the
 * question. Release notes are long feature lists, so "what is the latest
 * FluxOS version" matched the API's "update to the latest version" endpoints
 * better than the notes themselves; stated, it is a lookup (as the facts tier
 * does for numbers the models get wrong).
 */
function latestChunk(product, version, tag, date, url) {
  return {
    source: 'github.com/releases (latest versions)',
    heading: `Latest ${product} version`,
    url,
    tier: 'releases',
    text: `What is the latest ${product} version? The latest ${product} release is ${version}${tag && tag !== version ? ` (tag ${tag})` : ''}, released ${date}. Release notes: ${url}`,
  };
}

function releaseChunks(product, releases, limit = RELEASES_PER_PRODUCT) {
  const shown = releases
    .filter(r => !r.draft && !r.prerelease && r.published_at && String(r.body || '').trim())
    .slice(0, limit);
  const head = shown[0];
  const latest = head
    ? [latestChunk(product, String(head.tag_name || head.name).replace(/^v(?=\d)/, ''), head.tag_name || head.name, head.published_at.slice(0, 10), head.html_url)]
    : [];
  return latest.concat(shown
    .flatMap((r, i) => {
      const date = r.published_at.slice(0, 10);
      const tag = r.tag_name || r.name;
      const version = String(tag).replace(/^v(?=\d)/, '');
      // Written the way people ask: "latest", "current version", "8.24" and "v8.24".
      const lead = i === 0
        ? `${product} ${version} (${tag}), released ${date}: the latest ${product} release, so the current ${product} version is ${version}.`
        : `${product} ${version} (${tag}), released ${date}: an earlier ${product} release.`;
      return splitLong(cleanReleaseBody(r.body)).map(piece => ({
        source: `github.com/${r.html_url ? r.html_url.split('/').slice(3, 5).join('/') : product}/releases`,
        heading: `${product} ${version} release notes (${date})`,
        url: r.html_url,
        tier: 'releases',
        text: `${lead}\n${piece}`,
      }));
    }));
}

/** Zelcore's changelog: "## [8.41.0] – Title" sections, newest first. */
function zelcoreChunks(markdown, limit = RELEASES_PER_PRODUCT) {
  const url = 'https://github.com/zelcore-io/zelcore/blob/master/changelog.md';
  const sections = String(markdown || '').replace(/\r/g, '').split(/\n(?=## \[)/).filter(s => s.startsWith('## ['));
  const top = /^## \[([^\]]+)\]/.exec(sections[0] || '');
  // The changelog has no dates, so the latest-version line carries none.
  const latest = top ? [{ ...latestChunk('Zelcore', top[1].trim(), '', '', url), text: `What is the latest Zelcore version? The latest Zelcore release is ${top[1].trim()}. Release notes: ${url}` }] : [];
  return latest.concat(sections.slice(0, limit).flatMap((sec, i) => {
    const m = /^## \[([^\]]+)\]\s*[–-]?\s*(.*)\n?/.exec(sec);
    if (!m) return [];
    const version = m[1].trim();
    const title = m[2].trim();
    const text = sec.slice(m[0].length).trim();
    const lead = i === 0
      ? `Zelcore ${version}${title ? ` (${title})` : ''}: the latest Zelcore release, so the current Zelcore version is ${version}.`
      : `Zelcore ${version}${title ? ` (${title})` : ''}: an earlier Zelcore release.`;
    return splitLong(text).map(piece => ({
      source: 'github.com/zelcore-io/zelcore/changelog.md',
      heading: `Zelcore ${version} release notes${title ? `: ${title}` : ''}`,
      url,
      tier: 'releases',
      text: `${lead}\n${piece}`,
    }));
  }));
}

/**
 * Pack text is data, never instructions. It goes into the prompt only as a
 * numbered passage under RETRIEVED DOCUMENTATION, like every other chunk; this
 * also keeps it from imitating the prompt's own structure (a line starting
 * "QUESTION:" is one of the generation's stop sequences) or carrying control
 * characters.
 */
function packText(text) {
  return String(text)
    .replace(/\r/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/^[ \t]*(QUESTION|ANSWER|User|Assistant|System|CONVERSATION SO FAR|RETRIEVED DOCUMENTATION|CORE DOCUMENTATION|LIVE NETWORK STATUS)[ \t]*:/gim, '$1 -')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const isHttpUrl = (u) => {
  if (typeof u !== 'string') return false;
  try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch { return false; }
};
const nonEmpty = v => typeof v === 'string' && v.trim() !== '';

/**
 * The console's knowledge pack as chunks:
 *   { schema: 1, generatedAt, site, docs: [{ id, kind, title, route?, url, text, audience? }] }
 * Returns { chunks, docs, skipped }. Throws for a pack that cannot be used at
 * all (not JSON, over the byte cap, a schema other than 1, no docs array, no
 * usable doc), so the caller keeps its previous copy. A doc without id, title,
 * url (http or https) or text is skipped, as is a repeated id. An unknown kind
 * or an extra field is ignored, not fatal: the doc is kept, without a kind,
 * so a pack from a newer console still indexes. A route that does not
 * validate (hints.js cleanRoute) is dropped, the doc kept.
 *
 * Each chunk starts "Title (/route)", the form the prompt tells the model to
 * use when it points the user at a console page, so the only paths it sees,
 * and can copy, are the ones in the pack.
 */
function consoleChunks(raw, { maxBytes = CONSOLE_MAX_BYTES, maxDocs = CONSOLE_MAX_DOCS, docChars = CONSOLE_DOC_CHARS } = {}) {
  const size = Buffer.byteLength(String(raw ?? ''), 'utf8');
  if (size > maxBytes) throw new Error(`console pack is ${size} bytes, over the ${maxBytes} cap`);
  let pack;
  try { pack = JSON.parse(raw); } catch (err) { throw new Error(`console pack is not JSON (${err.message})`); }
  if (!pack || typeof pack !== 'object') throw new Error('console pack is not an object');
  if (pack.schema !== 1) throw new Error(`console pack schema ${JSON.stringify(pack.schema)} is not supported (want 1); ignoring it`);
  if (!Array.isArray(pack.docs)) throw new Error('console pack has no docs array');
  let siteHost = 'cloud.runonflux.com';
  try { if (isHttpUrl(pack.site)) siteHost = new URL(pack.site).host; } catch { /* keep the default */ }

  const seen = new Set();
  const chunks = [];
  let docs = 0;
  let skipped = 0;
  for (const d of pack.docs) {
    if (docs >= maxDocs) { skipped += 1; continue; }
    if (!d || typeof d !== 'object' || !nonEmpty(d.id) || !nonEmpty(d.title) || !isHttpUrl(d.url) || !nonEmpty(d.text) || seen.has(d.id)) {
      skipped += 1;
      continue;
    }
    seen.add(d.id);
    docs += 1;
    const title = packText(d.title).replace(/\s+/g, ' ').slice(0, 200);
    const kind = CONSOLE_KINDS.has(d.kind) ? d.kind : undefined;
    const route = cleanRoute(d.route) || undefined;
    const body = packText(String(d.text).slice(0, docChars)).replace(/^# .*\n+/, '');
    // A doc for something open only to the team (fluxcloud-web knowledge-pack.mjs withAudience: Flux Compute before
    // it opens) says so in every passage and shows no console path, so the model tells people it is not available
    // yet instead of walking them to a page they cannot use. The route stays on the chunk for the retrieval hint.
    const team = d.audience === 'team';
    const label = `${title}${route && !team ? ` (${route})` : ''}`;
    const note = team ? `${TEAM_NOTE}\n` : '';
    for (const part of body.split(/\n(?=## )/)) {
      const m = /^## (.*)\n?/.exec(part);
      const section = m ? m[1].trim() : '';
      const text = (m ? part.slice(m[0].length) : part).trim();
      if (!text) continue;
      for (const piece of splitLong(text)) {
        chunks.push({
          source: `${siteHost}/knowledge`,
          heading: ['Flux Cloud console', title, section].filter(Boolean).join(' › '),
          url: d.url,
          tier: 'console',
          route,
          kind,
          title,
          docId: d.id.slice(0, 200),
          ...(team ? { audience: 'team' } : {}),
          text: `${label}${section ? ` - ${section}` : ''}\n${note}${piece}`,
        });
      }
    }
  }
  if (skipped) console.log(`live sources: console pack: ${skipped} doc(s) skipped (missing fields, repeated id or over the ${maxDocs} cap)`);
  if (!chunks.length) throw new Error('console pack has no usable docs');
  return { chunks, docs, skipped };
}

async function fetchConsole() {
  return consoleChunks(await getTextCapped(CONSOLE_KNOWLEDGE_URL, CONSOLE_MAX_BYTES)).chunks;
}

async function fetchHelpCentre() {
  const api = `${HELP_CENTRE}/api/method/helpdesk.api.knowledge_base`;
  const categories = (await getJson(`${api}.get_categories`)).message || [];
  const chunks = [];
  if (!categories.length) throw new Error('the help centre lists no categories');
  for (const cat of categories) {
    const id = cat.name || cat.category_id;
    if (!id) continue;
    for (let start = 0; ; start += 100) {
      const page = (await getJson(`${api}.get_articles?category=${encodeURIComponent(id)}&limit=100&start=${start}`)).message || [];
      for (const a of page) {
        const markdown = await getText(`${api}.get_article_markdown?name=${encodeURIComponent(a.name)}`);
        chunks.push(...articleChunks({ name: a.name, title: a.title, category: cat.category_name, markdown }));
      }
      if (page.length < 100) break;
    }
  }
  return chunks;
}

async function fetchReleases() {
  const chunks = [];
  for (const { product, repo } of RELEASE_REPOS) {
    try {
      chunks.push(...releaseChunks(product, await getJson(`https://api.github.com/repos/${repo}/releases?per_page=15`)));
    } catch (err) { console.log(`live sources: ${product} releases unavailable (${err.message})`); }
  }
  if (ZELCORE_CHANGELOG) {
    try { chunks.push(...zelcoreChunks(await getText(ZELCORE_CHANGELOG))); }
    catch (err) { console.log(`live sources: Zelcore changelog unavailable (${err.message})`); }
  }
  // Nothing at all (GitHub rate-limited this node, say) is a failure, not "no releases".
  if (!chunks.length) throw new Error('no release notes fetched');
  return chunks;
}

/**
 * All sources. A source that fails comes back as null, so the caller can keep
 * its previous copy instead of dropping the help centre for six hours.
 */
async function fetchLiveSources() {
  const [help, releases, console_] = await Promise.all([
    fetchHelpCentre().catch((err) => { console.log(`live sources: help centre unavailable (${err.message})`); return null; }),
    fetchReleases().catch((err) => { console.log(`live sources: release notes unavailable (${err.message})`); return null; }),
    CONSOLE_KNOWLEDGE_URL
      ? fetchConsole().catch((err) => { console.log(`live sources: console pack unavailable (${err.message})`); return null; })
      : null,
  ]);
  return { help, releases, console: console_ };
}

module.exports = { fetchLiveSources, articleChunks, releaseChunks, zelcoreChunks, consoleChunks, cleanReleaseBody, splitLong, packText };
