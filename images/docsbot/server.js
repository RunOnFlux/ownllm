/**
 * Grounded documentation bot: retrieval over baked-in docs, answered by a local
 * model that is instructed to refuse anything the docs do not cover.
 *
 * Why the index is built at boot rather than stored: a vector database would be
 * state, and state is what makes a Flux app hard to move. Documents are baked
 * into the image, embedded in memory at startup, and thrown away on exit - so
 * every instance is byte-identical, a migration costs one re-index, and there is
 * nothing to sync between replicas. A docs corpus is small enough that brute
 * force cosine similarity over an array is faster than any index would be.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { liveContext, initTools } = require('./live.js');
const { fetchLiveSources } = require('./sources.js');
const { cleanPage, routeBoost, consoleLinks, cacheable } = require('./hints.js');

const PORT = Number(process.env.PORT || 8080);
const ENGINE = process.env.UPSTREAM || 'http://127.0.0.1:11434';
const API_KEY = process.env.API_KEY || '';
const CHAT_MODEL = process.env.CHAT_MODEL || 'granite4:tiny-h';
const EMBED_MODEL = process.env.EMBED_MODEL || 'granite-embedding:278m';
const DOCS_DIR = process.env.DOCS_DIR || '/app/docs';
const TOP_K = Number(process.env.TOP_K || 5);
/**
 * Public mode serves /ask without a key, because a website widget puts its key
 * in page source where anyone can read it. The bot only ever answers from
 * published documentation, so there is nothing to protect but the compute -
 * which per-IP rate limiting covers. Everything else still needs the key.
 */
const PUBLIC_ASK = process.env.PUBLIC_ASK === 'true';
const RATE_PER_MIN = Number(process.env.RATE_PER_MIN || 6);
/**
 * Origin allow-list, by hostname. ALLOWED_ORIGINS is a comma-separated list
 * of hostnames ("docs.runonflux.io"); an origin matches if its host is one of
 * them or the www. form of one, on http or https. "*" allows every origin.
 * Hostnames rather than full origins because a Flux env value is capped at
 * 400 characters and fourteen sites with schemes would not fit.
 */
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(o => o.trim().toLowerCase()).filter(Boolean);
function originAllowed(origin) {
  if (ALLOWED_ORIGINS.includes('*')) return true;
  if (!origin) return false;
  let host;
  try { host = new URL(origin).hostname.toLowerCase(); } catch { return false; }
  return ALLOWED_ORIGINS.some(h => host === h || host === `www.${h}`);
}

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const window = hits.get(ip) || [];
  const recent = window.filter(t => now - t < 60000);
  if (recent.length >= RATE_PER_MIN) { hits.set(ip, recent); return true; }
  recent.push(now);
  hits.set(ip, recent);
  // Unbounded growth would be a slow leak on a public endpoint.
  if (hits.size > 10000) for (const [k, v] of hits) if (!v.some(t => now - t < 60000)) hits.delete(k);
  return false;
}

/**
 * Answers are cached by question.
 *
 * A documentation widget is asked the same few dozen things endlessly, and on
 * the slowest node measured a fresh answer costs 35 seconds against a cache
 * hit's milliseconds. The corpus only changes when the image is rebuilt, so a
 * cached answer cannot go stale within the life of a container.
 */
const CACHE_MAX = Number(process.env.CACHE_MAX || 500);
const cache = new Map();
// The console page the question was asked on is part of the key: the route
// hint changes which console passages rank first, so "how do I cancel this?"
// on /compute/rentals and on /balance are different questions.
const cacheKey = (q, route = '') => `${q.trim().toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ')}${route ? `|${route}` : ''}`;
// A rephrasing of an answered question ("how much RAM on nimbus" vs "NIMBUS
// RAM limit?") is served from the cache too: entries keep the question
// vector, and a new question within this cosine of one is the same question.
// 0.93: a paraphrase ("NIMBUS node RAM limit for an application?" against
// "How much RAM can an application use on a NIMBUS node?") missed at 0.96.
// Near misses are logged so the threshold can be tuned from real traffic.
const SEMANTIC_CACHE = Number(process.env.SEMANTIC_CACHE || 0.93);
function cacheLookup(question, qvec, route = '') {
  const exact = cache.get(cacheKey(question, route));
  if (exact) return exact;
  if (!qvec || SEMANTIC_CACHE >= 1) return null;
  const qn = norm(qvec);
  let best = null; let bestSim = 0;
  for (const entry of cache.values()) {
    if (!entry.vec || (entry.route || '') !== route) continue;
    const sim = dot(qvec, entry.vec) / (qn * entry.mag || 1);
    if (sim > bestSim) { bestSim = sim; best = entry; }
  }
  if (best && bestSim >= 0.85 && bestSim < SEMANTIC_CACHE) console.log(`semantic cache near miss ${bestSim.toFixed(3)}: "${question.slice(0, 60)}"`);
  return bestSim >= SEMANTIC_CACHE ? best : null;
}
// Files listed here are prepended to every prompt, in a fixed order, ahead of
// the retrieved chunks. That gives every request an identical prefix, which is
// what llama.cpp's KV cache can actually reuse - retrieved chunks differ per
// question and can never be cached, but the instruction plus core facts can.
const PINNED = (process.env.PINNED_DOCS || '').split(',').map(s => s.trim()).filter(Boolean);
// Documents shipped with the image and embedded at boot (see indexExtraDocs),
// as "file" (facts tier) or "file:tier", e.g. flux-api-reference.md:reference.
const INDEX_DOCS = (process.env.INDEX_DOCS || '').split(',').map(s => s.trim()).filter(Boolean)
  .map((entry) => { const [name, tier = 'facts'] = entry.split(':'); return { name, tier }; });

/**
 * Retrieval weight per corpus tier.
 *
 * The whitepaper is 227,000 words against 232,000 for all documentation
 * combined - roughly half the corpus - so on volume alone it wins retrieval
 * contests it should lose. It is authoritative about architecture and
 * intent, and close to useless for "how do I deploy an app", which the docs
 * answer directly.
 *
 * These multiply the final hybrid score, so a whitepaper passage still wins
 * when nothing more specific matches, but a documentation page beats it on
 * anything close. Facts generated from source rank highest: they cannot drift.
 * The API reference (generated from the OpenAPI spec) sits just below them:
 * at facts it outranked the guides on questions that only brushed against an
 * endpoint, at docs it lost "which endpoint lists running apps" to them.
 */
const TIER_WEIGHTS = {
  facts: 1.35, reference: 1.3, console: 1.3, help: 1.25, docs: 1.2, academy: 1.1, releases: 1.1, product: 1.05,
  'product-repo': 1.0, enterprise: 0.95, website: 0.85, whitepaper: 0.8, blog: 0.7,
};
// help: the help centre (sources.js). Written from the questions customers
// actually ask and checked against the code, and newer than the docs, so where
// the two disagree (a payment method, a menu that moved) the article wins.
// releases: release notes. Dated and specific: they answer "what changed in
// 8.24" and "what is the latest version". At 0.9 the API reference's "update to
// the latest version" endpoints (1.3) beat them on exactly those questions; at
// the academy's 1.1 they win those and still lose how-to questions to the docs.
// console: the Flux Cloud console's knowledge pack (sources.js). The console is
// now the main product surface, and the pack is generated from its own routes
// and strings on every release, so it names the menus and buttons exactly as a
// user sees them. 1.3, above help's 1.25: until the help centre's FluxCloud
// and billing articles are rewritten for the new console they describe the old
// UI, and where the two disagree the console is right. Level with the API
// reference and below facts (1.35), which are generated from FluxOS source and
// answer the numeric questions the pack does not cover.
const weightOf = tier => TIER_WEIGHTS[tier] ?? 1.0;
/**
 * Whether retrieval found anything relevant: the best cosine between the
 * question and any indexed chunk, before normalisation and tier weights (the
 * hybrid score is normalised to the query's best hit, so it always looks
 * confident). Measured with granite-embedding:278m over the 36,242-chunk
 * corpus: 18 in-domain questions scored 0.725-0.911, 10 off-topic ones
 * 0.602-0.750 (the 0.750 was "what stock should I buy today", which a crypto
 * corpus half matches). Reported on the done line as `covered`, for the
 * client to decide on a fallback; it does not change the answer.
 */
const COVERED_COS = Number(process.env.COVERED_COS || 0.72);
/**
 * The cosine a console chunk itself needs before its page is offered as a
 * link on the done line (hints.js consoleLinks). Measured with
 * granite-embedding:278m on the fixture pack (tools/fixtures/console-pack.json):
 * for 10 console questions the right page scored 0.754-0.901; the next
 * best other page for the same questions at most 0.661; for 10 questions
 * the console does not answer (node tiers, wallets, Zelcore, trivia) the best
 * console chunk at most 0.652. 0.72 sits in that gap, so it equals
 * COVERED_COS but is tuned on its own.
 */
const LINK_COS = Number(process.env.LINK_COS || 0.72);
/**
 * The whitepaper's 0.8 weight keeps it from winning how-to questions, but it
 * also kept it out of every answer: on 14 questions only the whitepaper
 * answers (the dev-fund multisignature, the reward schedule, whether FluxEdge
 * is decentralized, spec v9's status) it reached the top 3 for none of them,
 * against ~29,000 chunks weighted 1.2-1.35. So when no whitepaper passage made
 * the cut, the best one is added as one extra result if, before tier weights,
 * it matches the question at least WHITEPAPER_SLOT times as well as the last
 * result that did. Measured: 0/14 -> 10/14 whitepaper answers, how-to answers
 * unchanged (8/8 still led by the docs). 0 turns it off.
 */
const WHITEPAPER_SLOT = Number(process.env.WHITEPAPER_SLOT ?? 1.0);
const CHUNK_CHARS = Number(process.env.CHUNK_CHARS || 1200);
const CHUNK_OVERLAP = Number(process.env.CHUNK_OVERLAP || 200);

if (!API_KEY) { console.error('API_KEY unset - refusing to start unauthenticated'); process.exit(1); }

let index = [];
let ready = false;
let status = 'starting';

/** Split on headings first so a chunk rarely straddles two topics, then by size. */
function chunk(text, source) {
  const sections = text.split(/\n(?=#{1,6}\s)/g);
  const out = [];
  for (const section of sections) {
    if (section.length <= CHUNK_CHARS) {
      if (section.trim()) out.push({ source, text: section.trim() });
      continue;
    }
    for (let i = 0; i < section.length; i += CHUNK_CHARS - CHUNK_OVERLAP) {
      const piece = section.slice(i, i + CHUNK_CHARS).trim();
      if (piece) out.push({ source, text: piece });
    }
  }
  return out;
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return /\.(md|markdown|txt)$/i.test(e.name) ? [p] : [];
  });
}

async function embed(input) {
  const res = await fetch(`${ENGINE}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: EMBED_MODEL, input }),
    signal: AbortSignal.timeout(300000),
  });
  const body = await res.json();
  if (!body.embeddings) throw new Error(body.error || 'no embeddings returned');
  return body.embeddings;
}

async function retry(fn, times, what) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await fn(); } catch (err) {
      if (attempt >= times) throw err;
      console.log(`${what} failed (${err.message}), retry ${attempt}/${times - 1} in ${attempt * 10}s`);
      await new Promise(r => { setTimeout(r, attempt * 10000); });
    }
  }
}

/**
 * A batch that keeps failing is usually one oversized chunk the engine refuses
 * ("input (823 tokens) is too large to process" from llama-server, which
 * errors rather than truncates). Retrying the batch cannot fix that, and
 * giving up used to restart the whole index. So after the retries, embed the
 * batch one chunk at a time, and a chunk that still fails is embedded from
 * its first 2,000 characters - a slightly worse vector beats no index.
 */
async function embedBatch(batch, at) {
  try {
    return await retry(() => embed(batch.map(c => c.text)), 3, `embed batch at ${at}`);
  } catch (err) {
    console.log(`embed batch at ${at} keeps failing (${err.message}); embedding its ${batch.length} chunks one by one`);
  }
  const out = [];
  for (const c of batch) {
    // Embedders have a hard input limit (512 tokens for granite-embedding and
    // bitnet-embedding alike). ollama truncates silently; llama-server refuses.
    // Dense text - tables of hashes, numbers - tokenizes at ~2.4 chars/token,
    // so a fixed character cut is not safe either: halve until it fits.
    let v = null;
    let text = c.text;
    for (;;) {
      try { v = (await embed([text]))[0]; break; } catch (err) {
        if (text.length <= 250) throw err;
        console.log(`chunk from ${c.source} rejected at ${text.length} chars (${err.message.slice(0, 70)}); halving`);
        text = text.slice(0, Math.floor(text.length / 2));
      }
    }
    out.push(v);
  }
  return out;
}

const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
const norm = a => Math.sqrt(dot(a, a));

/**
 * Prefers corpus.jsonl, which tools/ingest.js produces with a url and heading
 * per chunk - that metadata is what turns "[1]" into a link a reader can check.
 * Raw markdown is the fallback so the image still works without an ingest step.
 */
/**
 * Citations should open the published page, not the markdown on GitHub. The
 * corpus keeps GitHub URLs (that is what was ingested, and rewriting the
 * file would invalidate the precomputed vectors), so known documentation
 * repositories are mapped here at load time:
 *   flux-docs   docs/<path>.md  -> https://docs.runonflux.com/<path>   (Docusaurus, routeBasePath '/')
 *   ssp-docs    <path>.md       -> https://docs.sspwallet.io/<path>    (GitBook)
 * README.md and index.md are the directory page. Anything else is left alone.
 */
const SITE_MAPS = [
  { re: /^https:\/\/github\.com\/RunOnFlux\/flux-docs\/blob\/[^/]+\/docs\/(.+?)\.mdx?$/i, base: 'https://docs.runonflux.com/' },
  // GitBook slugs for nested pages do not follow file paths reliably (a nested
  // path 404ed when checked), so only top-level pages map; the rest keep GitHub.
  { re: /^https:\/\/github\.com\/RunOnFlux\/ssp-docs\/blob\/[^/]+\/([^/]+?)\.mdx?$/i, base: 'https://docs.sspwallet.io/' },
];
function siteUrl(url) {
  if (!url) return url;
  for (const m of SITE_MAPS) {
    const hit = m.re.exec(url);
    if (!hit) continue;
    let p = hit[1].replace(/(^|\/)(README|index)$/i, '$1').replace(/\/$/, '');
    return m.base + p;
  }
  return url;
}

function loadChunks() {
  const corpus = path.join(DOCS_DIR, 'corpus.jsonl');
  if (fs.existsSync(corpus)) {
    // A document that is pinned from disk supersedes its corpus copy: the file
    // on disk is current, the corpus chunks may carry wording since removed
    // (the facts sheet's old "consensus price" section was still being
    // retrieved and quoted after the file dropped it).
    // Marked, not removed: the precomputed vector file is aligned to the full
    // corpus, so the chunk list must keep its length and order until the
    // vectors are loaded. buildIndex skips superseded chunks afterwards.
    // (Filtering here changed the count 26,879 -> 26,871, failed the vector
    // file's count check, and sent twenty fresh instances into a two-hour
    // re-embed.)
    const pinnedNames = new Set([...PINNED, ...INDEX_DOCS.map(d => d.name)].map(p => p.split('/').pop()));
    return fs.readFileSync(corpus, 'utf8').split('\n').filter(Boolean).map((l) => {
      const c = JSON.parse(l);
      c.url = siteUrl(c.url);
      if (pinnedNames.has(String(c.source).split('/').pop())) c.superseded = true;
      return c;
    });
  }
  return walk(DOCS_DIR).flatMap(f => chunk(fs.readFileSync(f, 'utf8'), path.relative(DOCS_DIR, f)));
}

/**
 * Loads precomputed vectors if they match this corpus.
 *
 * The pair is only valid together: vectors describe specific text, so serving
 * one corpus with another's embeddings retrieves confidently wrong passages and
 * cites them. The hash makes that mismatch loud instead of silent - a stale
 * .vec is ignored and the bot embeds from scratch, slowly but correctly.
 */
// Vectors are per embedder: corpus.jsonl.<model slug>.vec is tried first,
// then the historical corpus.jsonl.vec. Shipping one file per embedder is
// what lets a research rig with a different embedder boot in a minute
// instead of re-embedding 26,879 chunks (two hours) on every restart.
const modelSlug = (m) => String(m).toLowerCase().replace(/[^a-z0-9]+/g, '-');

function loadVectors(corpusPath, count) {
  const candidates = [`${corpusPath}.${modelSlug(EMBED_MODEL)}.vec`, `${corpusPath}.vec`];
  const bin = candidates.find(c => fs.existsSync(c) && fs.existsSync(`${c}.json`));
  if (!bin) return null;
  const meta = `${bin}.json`;
  try {
    const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
    const actual = crypto.createHash('sha256').update(fs.readFileSync(corpusPath)).digest('hex').slice(0, 16);
    if (m.corpusHash !== actual) {
      console.log(`precomputed vectors are for corpus ${m.corpusHash}, this is ${actual} - ignoring them`);
      return null;
    }
    if (m.count !== count) { console.log(`vector count ${m.count} != ${count} chunks - ignoring`); return null; }
    // Vectors from a different embedder are not comparable to the query
    // vectors this instance will produce: cosine over two unrelated spaces is
    // noise, and it would look like bad retrieval rather than a config error.
    // Re-embed instead - slow, but it is what makes a swapped embedder (the
    // ternary research rig) measurable at all.
    if (m.model !== EMBED_MODEL) {
      console.log(`precomputed vectors were built with ${m.model}, serving with ${EMBED_MODEL} - ignoring them`);
      return null;
    }
    const buf = fs.readFileSync(bin);
    return { dims: m.dims, data: new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4) };
  } catch (err) {
    console.log(`could not read precomputed vectors: ${err.message}`);
    return null;
  }
}

/**
 * Hand-written documents that ship with the image but are not in the corpus
 * (the how-to sheet). They are embedded at boot - a handful of chunks, a few
 * seconds - and indexed at the facts tier (or the one INDEX_DOCS names), so for "how do I deploy" they are
 * retrieved as [1] and cited, instead of competing from the pinned prefix
 * with whatever chunk scored highest. A heading may carry the page to cite
 * in angle brackets: "## Deploy an app <https://docs.runonflux.com/...>".
 */
async function indexExtraDocs() {
  for (const { name, tier } of INDEX_DOCS) {
    const file = path.join(DOCS_DIR, name);
    if (!fs.existsSync(file)) { console.log(`INDEX_DOCS: ${name} not found, skipped`); continue; }
    const text = fs.readFileSync(file, 'utf8');
    const sections = text.split(/\n(?=## )/).map(s => s.trim()).filter(s => s.startsWith('## '));
    const chunks = sections.map((sec) => {
      const first = sec.split('\n')[0];
      const m = /^## (.*?)\s*(?:<(https?:[^>]+)>)?\s*$/.exec(first);
      return { source: `RunOnFlux/ownllm/images/docsbot/docs/${name}`, heading: m ? m[1] : first.slice(3), url: m && m[2] ? m[2] : undefined, tier, text: sec.replace(/^## .*\n/, `${m ? m[1] : ''}\n`) };
    });
    // In batches like the corpus: the API reference sheet is ~560 sections,
    // and one request that size can outlast the embed timeout on a CPU node.
    const BATCH = Number(process.env.EMBED_BATCH || 96);
    const vecs = [];
    for (let i = 0; i < chunks.length; i += BATCH) vecs.push(...await embedBatch(chunks.slice(i, i + BATCH), i));
    chunks.forEach((c, j) => {
      const v = Float32Array.from(vecs[j]);
      index.push({ ...c, vec: v, mag: norm(v), tf: termFreq(c.text), len: countTokens(c.text) });
    });
    console.log(`indexed ${chunks.length} sections of ${name} at the ${tier} tier`);
  }
}

/**
 * This node's own generation speed, measured by generating ~40 tokens, and
 * published on GET /speed for the router. Nodes on this network differ by
 * 10x in generation speed with identical health and network latency; a
 * router that cannot see this sends users to the 1.3 tok/s node as happily
 * as to the 15 tok/s one.
 */
let speed = { genTps: 0, prefillTps: 0, measuredAt: 0 };
async function measureSpeed(timeoutMs) {
  const r = await fetch(`${ENGINE}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: CHAT_MODEL,
      prompt: 'Count from one to forty in words, separated by commas.',
      stream: false,
      options: { num_predict: 40, temperature: 0 },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  }).then(x => x.json()).catch(err => ({ error: err.message }));
  if (!r.error && r.eval_count && r.eval_duration) {
    speed = {
      genTps: Math.round((r.eval_count / (r.eval_duration / 1e9)) * 10) / 10,
      prefillTps: r.prompt_eval_count && r.prompt_eval_duration ? Math.round(r.prompt_eval_count / (r.prompt_eval_duration / 1e9)) : 0,
      measuredAt: Date.now(),
    };
  }
  return r;
}

async function buildIndex() {
  // A restarted build must start from an empty index. It used to append to
  // the previous attempt's entries: forty-eight restarts at the same failing
  // batch produced "embedded 32256/26879" - 48 copies of the first 672 chunks.
  index = [];
  const chunks = loadChunks();
  const files = new Set(chunks.map(c => c.source)).size;
  const corpusPath = path.join(DOCS_DIR, 'corpus.jsonl');
  const pre = fs.existsSync(corpusPath) ? loadVectors(corpusPath, chunks.length) : null;
  if (pre) {
    status = `loading ${chunks.length} precomputed vectors`;
    console.log(status);
    for (let i = 0; i < chunks.length; i += 1) {
      if (chunks[i].superseded) continue;
      const v = pre.data.subarray(i * pre.dims, (i + 1) * pre.dims);
      index.push({ ...chunks[i], vec: v, mag: norm(v), tf: termFreq(chunks[i].text), len: countTokens(chunks[i].text) });
    }
  } else {

  status = `embedding ${chunks.length} chunks from ${files} sources`;
  console.log(status);
  // Batched: one request per 32 chunks keeps memory flat without paying a
  // round trip per chunk.
  const BATCH = Number(process.env.EMBED_BATCH || 96);
  for (let i = 0; i < chunks.length; i += BATCH) {
    const batch = chunks.slice(i, i + BATCH);
    // A transient engine failure mid-index used to throw out of buildIndex,
    // which started over from chunk 0 - on the ternary rig that discarded
    // 4,000 embedded chunks per "fetch failed". Retry the batch in place;
    // only a persistent failure (5 in a row) gives up and restarts.
    // eslint-disable-next-line no-await-in-loop
    const vecs = await embedBatch(batch, i);
    batch.forEach((c, j) => {
      if (c.superseded) return;
      // Float32Array rather than a JS number array: identical retrieval quality
      // at half the memory. 26,879 chunks x 768 dims is 165 MB as doubles.
      const v = Float32Array.from(vecs[j]);
      index.push({ ...c, vec: v, mag: norm(v), tf: termFreq(c.text), len: countTokens(c.text) });
    });
    status = `embedded ${index.length}/${chunks.length}`;
  }
  }
  buildKeywordStats();
  buildPinned();
  await initTools(embed).catch(err => console.log(`live lookups unavailable: ${err.message}`));

  // Warm start: pull both models into RAM and lay down the KV cache for the
  // invariant prefix now, so the first real user does not pay for a 4 GB load
  // from disk plus a cold prefill. Ollama unloads on a timer, so the engine is
  // configured with OLLAMA_KEEP_ALIVE=-1 to keep them there.
  await indexExtraDocs();
  status = 'warming models';
  console.log(status);
  const t0 = Date.now();
  // Generating must be proven, not assumed. An instance passed readiness on
  // having models and an index, then returned empty answers: the check only
  // ever exercised the embedding path. A warm-up that is allowed to fail
  // quietly is not a check at all, so a failure here keeps the instance out of
  // rotation rather than being logged and ignored.
  const warm = await measureSpeed(900000);
  if (warm.error || !warm.response) {
    throw new Error(`chat model cannot generate: ${warm.error || 'empty response'}`);
  }
  console.log(`warm in ${((Date.now() - t0) / 1000).toFixed(1)}s; this node generates ${speed.genTps} tok/s, prefills ${speed.prefillTps} tok/s`);
  // Re-measured hourly: node speed is stable, but a noisy neighbour is not.
  setInterval(() => measureSpeed(120000).catch(() => {}), 3600000).unref();

  ready = true;
  status = `${index.length} chunks indexed from ${files} sources, models warm`;
  console.log(status);

  // After ready, not before: the first fetch embeds a few hundred chunks, and
  // the bot can answer from the corpus meanwhile.
  refreshLiveSources();
  setInterval(refreshLiveSources, SOURCES_REFRESH_MS).unref();
}

/**
 * The help centre, the release notes and the console's knowledge pack
 * (sources.js), fetched and embedded again every SOURCES_REFRESH_MS and
 * swapped into the index. Entries carry the source they came from (`live`),
 * and each source is replaced on its own, so one whose fetch failed keeps its
 * previous copy rather than vanishing. LIVE_SOURCES=0 turns it off.
 *
 * Every source is embedded first and then all are swapped in at once, with the
 * keyword statistics, in one synchronous step: a question never sees half a
 * refresh. A chunk whose text is unchanged since the last fetch keeps its
 * vector, so a quiet six hours costs no embedding at all. Cached answers are
 * dropped after a swap, since the material they were written from may have
 * changed (a console page renamed or removed).
 */
const SOURCES_REFRESH_MS = Number(process.env.SOURCES_REFRESH_MS || 6 * 3600000);
let liveRefreshing = false;
async function refreshLiveSources(fetch_ = fetchLiveSources) {
  if (process.env.LIVE_SOURCES === '0' || liveRefreshing) return;
  liveRefreshing = true;
  try {
    const fetched = await fetch_();
    const BATCH = Number(process.env.EMBED_BATCH || 96);
    const swaps = [];
    for (const [kind, chunks] of Object.entries(fetched)) {
      if (!chunks || !chunks.length) continue;
      const known = new Map(index.filter(e => e.live === kind).map(e => [e.text, e.vec]));
      const todo = chunks.filter(c => !known.has(c.text));
      const vecs = [];
      for (let i = 0; i < todo.length; i += BATCH) vecs.push(...await embedBatch(todo.slice(i, i + BATCH), i));
      todo.forEach((c, j) => known.set(c.text, Float32Array.from(vecs[j])));
      const fresh = chunks.map((c) => {
        const v = known.get(c.text);
        return { ...c, live: kind, vec: v, mag: norm(v), tf: termFreq(c.text), len: countTokens(c.text) };
      });
      swaps.push([kind, fresh]);
      console.log(`live sources: ${fresh.length} ${kind} chunks ready (${todo.length} embedded, ${fresh.length - todo.length} unchanged)`);
    }
    if (swaps.length) {
      const replaced = new Set(swaps.map(([kind]) => kind));
      index = index.filter(e => !replaced.has(e.live)).concat(...swaps.map(([, fresh]) => fresh));
      buildKeywordStats();
      cache.clear();
    }
  } catch (err) {
    console.log(`live sources: refresh failed (${err.message}); keeping the previous copy`);
  } finally {
    liveRefreshing = false;
  }
}

/**
 * Hybrid retrieval: embeddings plus BM25-style keyword scoring.
 *
 * Pure vector search is weak exactly where technical documentation needs to be
 * strong. "ram must be a multiple of 100" and "hdd must be a whole number of
 * GB" embed almost identically, and a question about port 16127 finds nothing
 * because a number carries little semantic signal. Keyword scoring pins the
 * literal terms; embeddings handle the paraphrases. Neither alone is enough.
 */
const tokenize = t => (t.toLowerCase().match(/[a-z0-9_.:-]{2,}/g) || []);

/**
 * BM25 needs term frequency and document length, not the token sequence.
 * Keeping the full token array held every one of ~1.95M words as a separate
 * JS string - 94 MB, and the largest single cause of the container being
 * OOM-killed at 86% indexed. A Map of unique term to count answers both
 * questions in a fraction of the space.
 */
function termFreq(text) {
  const m = new Map();
  for (const t of tokenize(text)) m.set(t, (m.get(t) || 0) + 1);
  return m;
}
const countTokens = text => tokenize(text).length;
let df = new Map();
let avgLen = 1;

function buildKeywordStats() {
  df = new Map();
  for (const c of index) {
    for (const term of c.tf.keys()) df.set(term, (df.get(term) || 0) + 1);
  }
  avgLen = index.reduce((a, c) => a + c.len, 0) / Math.max(1, index.length);
}

function bm25(queryTerms, c) {
  const k1 = 1.5; const b = 0.75; const N = index.length;
  let score = 0;
  for (const q of queryTerms) {
    const n = df.get(q) || 0;
    if (!n) continue;
    const tf = c.tf.get(q) || 0;
    if (!tf) continue;
    const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
    score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * c.len) / avgLen)));
  }
  return score;
}

/**
 * `page` is the validated page hint (hints.js cleanPage): a console chunk whose
 * route is the user's page, or a parent of it, has its score multiplied by
 * routeBoost. The hint only reorders; it never enters the prompt. The result
 * carries `bestCos`, the best raw cosine against the whole index (see
 * COVERED_COS).
 */
function retrieve(queryVec, question, page = null) {
  const qm = norm(queryVec);
  const qTerms = tokenize(question);
  const scored = index.map(c => ({
    c,
    vec: dot(queryVec, c.vec) / (qm * c.mag || 1),
    kw: bm25(qTerms, c),
  }));
  // Normalise each signal to its own maximum before combining: BM25 is
  // unbounded while cosine is capped at 1, so raw addition would let keyword
  // scores drown the embeddings entirely.
  const maxKw = Math.max(1e-9, ...scored.map(s => s.kw));
  const maxVec = Math.max(1e-9, ...scored.map(s => s.vec));
  const pageRoute = page && page.route;
  const ranked = scored
    .map(s => {
      const raw = 0.6 * (s.vec / maxVec) + 0.4 * (s.kw / maxKw);
      const boost = pageRoute && s.c.route ? routeBoost(s.c.route, pageRoute) : 1;
      return { ...s.c, raw, cos: s.vec, score: raw * weightOf(s.c.tier) * boost };
    })
    .sort((a, b) => b.score - a.score);
  const top = ranked.slice(0, TOP_K);
  top.bestCos = scored.length ? Math.max(0, maxVec) : 0;
  if (WHITEPAPER_SLOT > 0 && top.length && !top.some(h => h.tier === 'whitepaper')) {
    const wp = ranked.find(h => h.tier === 'whitepaper');
    if (wp && wp.raw >= WHITEPAPER_SLOT * top[top.length - 1].raw) top.push({ ...wp, slot: true });
  }
  return top;
}

/**
 * The refusal instruction is the whole anti-hallucination mechanism: a small
 * model asked to answer only from context reliably says so when the context is
 * silent, which is the failure mode we want.
 */
let pinnedBlock = '';
function buildPinned() {
  // Sources became full paths like RunOnFlux/ownllm/images/docsbot/docs/
  // flux-facts.md when citations moved to GitHub URLs, so matching the whole
  // string against a bare filename silently stopped pinning anything.
  // A pinned document that ships as a file in DOCS_DIR (the generated facts
  // sheet, the hand-written how-to sheet) is read whole from disk; it need not
  // be in the corpus at all. Anything else is looked up among the corpus
  // chunks by filename.
  const base = p => p.split('/').pop();
  const parts = [];
  let n = 0;
  for (const want of PINNED) {
    const file = path.join(DOCS_DIR, base(want));
    if (fs.existsSync(file)) { parts.push(`(${base(want)})\n${fs.readFileSync(file, 'utf8').trim()}`); n += 1; continue; }
    const chunks = index.filter(c => base(c.source) === base(want));
    chunks.forEach(c => parts.push(`(${c.source})\n${c.text}`));
    n += chunks.length;
  }
  pinnedBlock = parts.join('\n\n');
  if (pinnedBlock) console.log(`pinned prefix: ${n} document(s)/chunk(s), ~${Math.round(pinnedBlock.length / 4)} tokens`);
}

/**
 * Conversation history from the widget: up to the last two turns, trimmed
 * hard. It goes into the prompt after the documentation and before the
 * question, so the model can resolve "and on NIMBUS?"; it also joins the
 * previous question to the retrieval query, so the search does too. Kept
 * small on purpose: history is prompt, prompt is prefill, prefill is what a
 * CPU pays for in seconds.
 */
const SMALLTALK = [
  [/^(hi|hello|hey|hiya|yo|good (morning|afternoon|evening)|greetings)\b/i, 'Hi! I answer questions about the Flux, SSP Wallet and Zelcore documentation and show my sources. Try "How do I deploy an application on Flux?" or "What does an app cost per month?"'],
  [/^(how are you|how('s| is) it going|what'?s up|sup)\b/i, 'Doing well, thanks! I\'m here for documentation questions - deployment, FluxNodes, pricing, SSP Wallet, Zelcore. What would you like to know?'],
  [/^(thanks?|thank you|thx|ty|cheers|great|awesome|perfect|cool|nice|ok(ay)?|got it|understood)\b/i, 'You\'re welcome! Ask another question whenever you like.'],
  [/^(who are you|what are you|what can you do|help)\??$/i, 'I\'m the Flux documentation assistant: I answer from the official Flux, SSP Wallet and Zelcore documentation, cite the pages I used, and can check live network figures like the node count. Ask me anything about deploying apps, running nodes, pricing or the wallets.'],
  [/^(bye|goodbye|see you|later)\b/i, 'Bye! Come back any time.'],
  // Replies may be functions, for answers that depend on the moment.
  [/\b(what|which) (is the |is |'s )?(date|day|time)\b|what day is (it|today)|what time is it|today'?s date|current (date|time)\b/i,
    () => { const d = new Date(); return `It is ${d.toUTCString().replace(' GMT', ' UTC')}. (Server time; I don't know your time zone.)`; }],
];
const DOMAIN_WORD = /\b(flux|node|app|application|deploy|docker|git|price|cost|ram|cpu|core|ssd|hdd|wallet|ssp|zelcore|fluxos|arcane|cumulus|nimbus|stratus|token|stake|collateral|api|port|domain|instance|enterprise|marketplace|fluxedge|fluxdrive|orbit)\b/i;
function smallTalk(q) {
  const t = String(q || '').trim();
  if (!t) return null;
  for (const [re, reply] of SMALLTALK) if (re.test(t) && (!DOMAIN_WORD.test(t) || /date|time|day/i.test(t) && re.source.includes('date'))) return typeof reply === 'function' ? reply() : reply;
  if (DOMAIN_WORD.test(t)) return null;
  // Very short, no question mark, no domain word: a reaction, not a question.
  if (t.split(/\s+/).length <= 2 && !/\?/.test(t)) return 'Ask me a question about the Flux, SSP Wallet or Zelcore documentation - for example "How do I run a FluxNode?"';
  return null;
}

const HISTORY_TURNS = Number(process.env.HISTORY_TURNS || 2);
const HISTORY_Q_CHARS = Number(process.env.HISTORY_Q_CHARS || 200);
const HISTORY_A_CHARS = Number(process.env.HISTORY_A_CHARS || 400);
function cleanHistory(raw) {
  if (!Array.isArray(raw) || HISTORY_TURNS <= 0) return [];
  return raw.slice(-HISTORY_TURNS).map(t => ({
    q: String((t && t.q) || '').slice(0, HISTORY_Q_CHARS),
    a: String((t && t.a) || '').replace(/\s+/g, ' ').slice(0, HISTORY_A_CHARS),
  })).filter(t => t.q && t.a);
}
const retrievalQuery = (question, history) => (history.length ? `${history[history.length - 1].q}\n${question}` : question);

function buildPrompt(question, hits, live, history = []) {
  // No URLs or paths in the context: the model only needs the number to cite,
  // and given a "[1] path <url>" line it copied it into answers verbatim.
  // Number only - no heading either. Given headings, the model appended
  // "[1] Deploy an application [2] Build the Docker image ..." after answers.
  const ctx = hits.map((h, i) => `[${i + 1}]\n${h.text}`).join('\n\n');
  // Invariant part first (instruction + pinned), variable part after: anything
  // before the first difference is a cache hit on the next request.
  // Console paths: a passage from the console's knowledge pack starts with its
  // page's path in parentheses ("My rentals (/compute/rentals)", sources.js
  // consoleChunks), so the only paths the model can copy are pages that exist
  // in the current pack. The console renders "(/path)" as a button after
  // checking its own route list; any other link stays forbidden.
  return `You answer strictly from the DOCUMENTATION below. Cite the sources you used as [1], [2]. `
    + `Answer the question that was asked, concisely, in plain prose or as a numbered list of at most eight short steps (1., 2., ...). `
    + `Put citations like [1] at the end of a sentence; never use [1] as a step number. `
    + `State figures as the documentation gives them; do not explain how a figure is derived unless asked. `
    + `When a step is done on a console page that the documentation shows with its path in parentheses, like (/compute/rentals), you may end that step with that path, written exactly as shown; at most one path per step, and never a path the documentation does not show. `
    + `A passage that starts "Team preview:" describes something not open to customers yet: if the question is about it, say it is not available yet and give no steps for it. `
    + `Stop after the last sentence of the answer - no list of sources, no headings, no other links, and do not mention "the documentation". `
    + `If the documentation does not contain the answer, reply exactly: "Not covered in the documentation." `
    + `Never guess and never use outside knowledge.\n\n`
    + (live ? `LIVE NETWORK STATUS (accurate as of now, prefer this over the documentation for current figures):\n${live}\n\n` : '')
    + (pinnedBlock ? `CORE DOCUMENTATION:\n${pinnedBlock}\n\n` : '')
    + `RETRIEVED DOCUMENTATION:\n${ctx}\n\n`
    // An earlier answer is context, not a source. Shown its own wrong answer
    // ("set Russia as a Forbidden location") and told "i mean exclude all other
    // countries other than russia?", the model repeated it word for word.
    + (history.length ? `CONVERSATION SO FAR (for context; the QUESTION below may refer to it. An earlier answer may be wrong: answer from the DOCUMENTATION, and when the user corrects or clarifies, do not repeat the earlier answer unless the documentation supports it):\n${history.map(t => `User: ${t.q}\nAssistant: ${t.a}`).join('\n')}\n\n` : '')
    + `QUESTION: ${question}\n\nANSWER:`;
}

/**
 * Streams the answer.
 *
 * Two reasons, and the first is not cosmetic. FDM gives an app 25 seconds of
 * silence before it cuts the connection (haproxyTemplate.js, `timeout server
 * 25s`), and a non-streamed answer sends nothing until it is complete - on the
 * slowest node measured that is 78 seconds, so every substantial question
 * failed through the load balancer while working fine directly. Streaming
 * resets that timer with every token.
 *
 * The second is that a reader seeing words appear is waiting; a reader seeing
 * a blank page assumes it is broken.
 *
 * Sources go first, so a client can render citations before the prose arrives.
 */
/**
 * Retrieval signals for the done line: `covered` (the best cosine reached
 * COVERED_COS), `bestCos`, and `class` when one is already known (a live
 * lookup answered it). No classifier runs just to fill `class`.
 */
function coverage(hits, live) {
  const bestCos = Number((hits.bestCos || 0).toFixed(3));
  return { covered: bestCos >= COVERED_COS, bestCos, ...(live ? { class: 'live' } : {}) };
}

/**
 * Console pages for the client to render as buttons: `links: [{ route, title }]`,
 * at most two, empty when nothing qualifies (or the pack is off). Any
 * "(/path)" the model writes in the answer still reaches the client as text.
 */
const linksFor = (hits, page) => consoleLinks(hits, { pageRoute: page && page.route, minCos: LINK_COS, max: 2 });

const sourceList = hits => hits.map((h, i) => ({
  n: i + 1, source: h.source, heading: h.heading || undefined,
  url: h.url || undefined, tier: h.tier || undefined, route: h.route || undefined,
}));

async function answerStream(question, res, history = [], qvecIn = null, page = null) {
  const qvec = qvecIn || (await embed([retrievalQuery(question, history)]))[0];
  // The question vector is already computed for retrieval, so routing to a live
  // lookup reuses it - the decision costs a few thousand multiplications, not a
  // second pass through the language model.
  const live = await liveContext(question, qvec);
  const hits = retrieve(qvec, retrievalQuery(question, history), page);
  const signals = { ...coverage(hits, live), links: linksFor(hits, page) };
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(`${JSON.stringify({
    live: live || undefined,
    sources: sourceList(hits),
  })}\n`);

  // FDM cuts a connection after 25 s of silence (haproxy `timeout server
  // 25s`). Streaming covers generation, but prefill on a slow node is 30-40 s
  // of nothing between the sources line and the first token - and the widget
  // reported "lost the connection" on exactly those. A heartbeat line every
  // 10 s until the first token keeps the connection open; clients ignore it.
  const heartbeat = setInterval(() => { if (!res.writableEnded) res.write('{"ping":1}\n'); }, 10000);
  let upstream;
  try {
    upstream = await fetch(`${ENGINE}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: CHAT_MODEL, prompt: buildPrompt(question, hits, live, history),
        stream: true, options: { temperature: 0.1, num_predict: 300, stop: ['\n_', '\nQUESTION:', '\nUser:'] },
      }),
      signal: AbortSignal.timeout(900000),
    });
  } catch (err) {
    // Headers are out, so say so in-band and end the stream cleanly.
    clearInterval(heartbeat);
    console.log(`engine unreachable mid-answer: ${err.message}`);
    res.write(`${JSON.stringify({ error: 'engine unreachable', detail: err.message })}\n`);
    return res.end();
  }

  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  for await (const piece of upstream.body) {
    buf += decoder.decode(piece, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.error) { res.write(`${JSON.stringify({ error: String(obj.error).slice(0, 200) })}\n`); res.end(); return; }
      if (obj.response) { clearInterval(heartbeat); text += obj.response; res.write(`${JSON.stringify({ delta: obj.response })}\n`); }
      if (obj.done) {
        const finished = text.trim();
        // Live answers are deliberately not cached: a node count cached for an
        // hour is exactly the stale number this feature exists to avoid.
        // Neither are refusals and "I don't know" answers (hints.js
        // cacheable): the next live-source refresh may cover the question,
        // and a cached refusal would go on refusing it.
        if (!history.length && cacheable({ answer: finished, live })) {
          if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
          const route = (page && page.route) || '';
          cache.set(cacheKey(question, route), { answer: finished, route, vec: Float32Array.from(qvec), mag: norm(qvec), sources: sourceList(hits), ...signals });
        }
        clearInterval(heartbeat);
        res.write(`${JSON.stringify({ done: true, answer: finished, ...signals })}\n`);
      }
    }
  }
  res.end();
}

async function answer(question, page = null) {
  const [qvec] = await embed([question]);
  const live = await liveContext(question, qvec);
  const hits = retrieve(qvec, question, page);
  const res = await fetch(`${ENGINE}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: CHAT_MODEL, prompt: buildPrompt(question, hits),
      // 500 was generous; measured answers are 40-120 tokens and the tail was
      // the model copying the fact sheet's footer. At 5 tok/s on a slow node
      // each unnecessary token is a fifth of a second of user waiting.
      stream: false, options: { temperature: 0.1, num_predict: 250, stop: ['\n_', '\nQUESTION:'] },
    }),
    signal: AbortSignal.timeout(900000),
  });
  const body = await res.json();
  // An engine error used to become an empty string with a 200 status, so a
  // failure was indistinguishable from a model that had nothing to say. That
  // hid an intermittent fault for an entire deployment.
  if (body.error) throw new Error(`engine: ${String(body.error).slice(0, 200)}`);
  if (!body.response || !body.response.trim()) {
    throw new Error(`engine returned no text (done_reason=${body.done_reason || 'unknown'}, eval_count=${body.eval_count ?? 0})`);
  }
  return {
    answer: (body.response || '').trim(),
    sources: hits.map((h, i) => ({
      n: i + 1, source: h.source, heading: h.heading || undefined, url: h.url || undefined,
      tier: h.tier || undefined, route: h.route || undefined, score: Number(h.score.toFixed(3)),
    })),
    ...coverage(hits, live),
    links: linksFor(hits, page),
  };
}

function authorized(req) {
  const given = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (given.length !== API_KEY.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i += 1) diff |= given.charCodeAt(i) ^ API_KEY.charCodeAt(i);
  return diff === 0;
}

const readBody = req => new Promise(resolve => {
  let b = ''; req.on('data', d => { b += d; }); req.on('end', () => resolve(b));
});

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  // Unauthenticated and answering on '/', because that is the path FDM's
  // default HAProxy check uses.
  if (req.url === '/speed') return send(200, { ...speed, ready });
  if (['/', '/health', '/healthz'].includes(req.url)) {
    res.writeHead(ready ? 200 : 503, { 'Content-Type': 'text/plain' });
    res.end(ready ? 'ok' : status);
    return;
  }
  // Refuse, do not merely withhold (FDM adds a permissive CORS header to any
  // response without one). Requests without an Origin are unaffected.
  const origin = req.headers.origin || '';
  if (origin && !originAllowed(origin)) return send(403, { error: 'origin not allowed' });
  if (PUBLIC_ASK && origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // /ask is open in public mode; the model API and everything else is not.
  const isPublicAsk = PUBLIC_ASK && (req.url.startsWith('/ask') || req.url.startsWith('/search'));
  if (!isPublicAsk && !authorized(req)) return send(401, { error: 'unauthorized' });
  // Public, unauthenticated /ask is rate limited per IP (applied below, after
  // small talk, which costs nothing). Declared here, in handler scope: the
  // 1.4.19 move left `ip` inside this block and every question got 500.
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  const limitByIp = isPublicAsk && !authorized(req);
  if (!ready) return send(503, { error: 'index not ready', detail: status });

  // Retrieval only: the passages /ask would answer from, with no generation.
  // The FluxCloud assistant's flux_search_docs tool reads these and writes the
  // answer itself, so one question costs an embedding, not a second model run.
  if (req.url.startsWith('/search')) {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const query = String(body.query || '').trim().slice(0, 500);
      if (!query) return send(400, { error: 'no query' });
      if (limitByIp && rateLimited(ip)) return send(429, { error: `rate limit: ${RATE_PER_MIN} questions per minute` });
      const k = Math.min(5, Math.max(1, Number(body.k) || 3));
      const [qvec] = await embed([query]);
      // The whitepaper slot rides on top of k rather than displacing a result.
      const all = retrieve(qvec, query);
      const hits = [...all.filter(h => !h.slot).slice(0, k), ...all.filter(h => h.slot)];
      return send(200, { results: hits.map((h, i) => ({
        n: i + 1, title: h.heading || h.source, text: String(h.text || '').replace(/\s+/g, ' ').slice(0, 700), url: h.url || undefined,
        tier: h.tier || undefined, source: h.source || undefined,
      })) });
    } catch (err) {
      return send(500, { error: `search failed: ${String(err.message).slice(0, 120)}` });
    }
  }

  try {
    const body = JSON.parse((await readBody(req)) || '{}');
    // /ask takes {question}; /v1/chat/completions takes the last user message,
    // so existing OpenAI clients work without knowing about this service.
    const question = req.url === '/v1/chat/completions'
      ? (body.messages || []).filter(m => m.role === 'user').pop()?.content
      : body.question;
    if (!question) return send(400, { error: 'no question' });

    // Streaming is the default: a non-streamed answer is silent long enough
    // for FDM to drop it. Pass {"stream": false} for a single JSON body when
    // the caller is going direct to an instance and can wait.
    // Greetings, thanks and one-word reactions are not documentation
    // questions: answer them instantly and never let them inherit the previous
    // question ("oh snap" after a deploy question re-answered the deploy
    // question). Anything with a domain word or a real question goes to the model.
    const small = smallTalk(question);
    if (small) {
      if (body.stream !== false && req.url !== '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ sources: [], smalltalk: true })}\n`);
        res.write(`${JSON.stringify({ delta: small })}\n`);
        res.write(`${JSON.stringify({ done: true, answer: small, smalltalk: true, class: 'smalltalk' })}\n`);
        return res.end();
      }
      return send(200, { answer: small, sources: [], smalltalk: true, class: 'smalltalk' });
    }
    if (limitByIp && rateLimited(ip)) return send(429, { error: `rate limit: ${RATE_PER_MIN} questions per minute` });
    const history = cleanHistory(body.history);
    // Where in the console the question was asked: a retrieval hint, validated
    // and otherwise dropped (hints.js cleanPage).
    const page = req.url === '/v1/chat/completions' ? null : cleanPage(body.page);
    // The question is embedded here, once: the cache lookup needs the vector
    // and retrieval reuses it, so a miss costs nothing extra.
    let qvec = null;
    if (!history.length) {
      try { [qvec] = await embed([question]); } catch { qvec = null; }
    }
    const cached = history.length ? null : cacheLookup(question, qvec, (page && page.route) || '');
    if (cached) {
      const signals = { covered: cached.covered, bestCos: cached.bestCos, ...(cached.class ? { class: cached.class } : {}), links: cached.links || [] };
      if (body.stream !== false && req.url !== '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ sources: cached.sources, cached: true })}\n`);
        res.write(`${JSON.stringify({ delta: cached.answer })}\n`);
        res.write(`${JSON.stringify({ done: true, answer: cached.answer, cached: true, ...signals })}\n`);
        return res.end();
      }
      return send(200, { answer: cached.answer, sources: cached.sources, ...signals, cached: true });
    }

    if (body.stream !== false && req.url !== '/v1/chat/completions') {
      // `return await`, not `return`: a returned promise's rejection escapes
      // the surrounding try/catch, and one "fetch failed" from the engine
      // then took the whole process down - and with it a two-hour index.
      return await answerStream(question, res, history, qvec, page);
    }

    const result = await answer(question, page);
    if (req.url === '/v1/chat/completions') {
      return send(200, {
        object: 'chat.completion',
        model: CHAT_MODEL,
        choices: [{ index: 0, message: { role: 'assistant', content: result.answer }, finish_reason: 'stop' }],
        sources: result.sources,
      });
    }
    return send(200, result);
  } catch (err) {
    return send(500, { error: err.message });
  }
});

/**
 * Two error classes, and they need opposite handling.
 *
 * The engine is a separate component that may still be pulling multi-GB models,
 * so "model not found" and connection failures are expected and retried
 * indefinitely.
 *
 * A failure to read the corpus is not transient. It ships inside this image, so
 * an EIO or ENOENT means the layer is unreadable on this node - retrying reads
 * the same broken bytes forever. One instance sat in exactly that loop
 * reporting "EIO: i/o error, open '/app/docs/corpus.jsonl'" while the other two
 * indexed. Exiting hands the problem to Docker and FluxOS, which can restart the
 * container or replace the instance; staying up cannot fix it.
 */
// Belt and braces: log a stray rejection instead of dying with the index.
process.on('unhandledRejection', (err) => console.error(`unhandled rejection: ${err?.message || err}`));

const FATAL = /^(EIO|ENOENT|EACCES|EISDIR)\b/;

async function start() {
  let corpusFailures = 0;
  for (;;) {
    try { await buildIndex(); return; } catch (err) {
      const fatal = FATAL.test(err.code || '') || FATAL.test(err.message || '');
      if (fatal) {
        corpusFailures += 1;
        console.error(`corpus unreadable (attempt ${corpusFailures}): ${err.message}`);
        // One retry, in case it was a partially-materialised layer.
        if (corpusFailures >= 2) {
          console.error('exiting so the platform can restart or replace this instance');
          process.exit(1);
        }
      }
      status = `waiting for engine: ${err.message}`;
      console.log(status);
      await new Promise(r => { setTimeout(r, 15000); });
    }
  }
}

if (require.main === module) {
  server.listen(PORT, () => console.log(`docsbot on :${PORT} -> ${ENGINE}`));
  start();
} else {
  // Required by the tests (server.test.js): nothing listens and nothing is
  // indexed until they say so.
  module.exports = {
    server, retrieve, buildPrompt, answerStream, cacheLookup, cacheKey, cache, refreshLiveSources,
    _test: {
      entry: (c, vec) => { const v = Float32Array.from(vec); return { ...c, vec: v, mag: norm(v), tf: termFreq(c.text), len: countTokens(c.text) }; },
      setIndex(entries) { index = entries; buildKeywordStats(); },
      getIndex: () => index,
      setReady(v) { ready = v; },
    },
  };
}
