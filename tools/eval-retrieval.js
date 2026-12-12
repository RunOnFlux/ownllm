#!/usr/bin/env node
/**
 * Retrieval hit rate (research/cpu-native-models.md, experiment E5).
 *
 * Asks a docs bot the questions below and checks whether the source the
 * answer *should* cite appears among the streamed `sources` (the bot's top-K
 * after hybrid retrieval). This isolates the embedder + retrieval from the
 * chat model: the same corpus indexed with two embedders can be compared by
 * this number alone. Run it against two bots and diff the tables.
 *
 *   node tools/eval-retrieval.js http://<host>:<docsbot port> [--rank] [--console]
 *
 * --rank also prints the rank of the first matching source.
 * --console adds the Flux Cloud console cases (CONSOLE_CASES), which need the
 * bot to have a console knowledge pack. To test against the fixture pack,
 * serve it and point a local rig's CONSOLE_KNOWLEDGE_URL at it:
 *
 *   node tools/eval-retrieval.js --serve-pack tools/fixtures/console-pack.json [--port 8787]
 *   CONSOLE_KNOWLEDGE_URL=http://127.0.0.1:8787/knowledge/console.json node images/docsbot/server.js
 *   node tools/eval-retrieval.js http://127.0.0.1:8080 --console --only "rental|invoice|top-up"
 *
 * Each line also shows the done line's `covered`, `bestCos` and `links`.
 */
if (process.argv[2] === '--serve-pack') {
  const fs = require('node:fs');
  const file = process.argv[3];
  const portArg = process.argv.indexOf('--port');
  const port = Number(portArg >= 0 ? process.argv[portArg + 1] : 8787);
  require('node:http').createServer((req, res) => {
    if (req.url !== '/knowledge/console.json') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(fs.readFileSync(file));
  }).listen(port, '127.0.0.1', () => console.log(`serving ${file} at http://127.0.0.1:${port}/knowledge/console.json`));
  return;
}
const HOST = process.argv[2];
if (!HOST) { console.error('usage: node tools/eval-retrieval.js http://host:port [--console] | --serve-pack <file>'); process.exit(1); }
const base = HOST.startsWith('http') ? HOST : `http://${HOST}`;
// --only <regex>: run the subset of questions whose text matches.
const onlyArg = process.argv.indexOf('--only');
const ONLY = onlyArg >= 0 ? new RegExp(process.argv[onlyArg + 1], 'i') : null;

// expect: regex over "<tier> <source path> <heading>" of a hit.
const CASES = [
  { q: 'How much RAM can an application use on a NIMBUS node?', expect: /flux-facts\.md.*by node tier|app-spec-v8.*Resource limits/i },
  { q: 'What is the maximum size of a container image?', expect: /flux-facts\.md|app-spec-v8\.md/i },
  { q: 'How many instances can an application have?', expect: /flux-facts\.md|app-spec-v8\.md/i },
  { q: 'What is the maximum expire value for an application, in blocks?', expect: /flux-facts\.md|app-spec-v8\.md/i },
  { q: 'What is the collateral required to run a Stratus node?', expect: /fluxnodes|flux-facts\.md.*collateral|whitepaper/i },
  { q: 'What is SSP Wallet and how does its two-factor security work?', expect: /ssp-docs|sspwallet\.io|ssp-wallet/i },
  { q: 'How do I deploy an application on Flux?', expect: /flux-docs\/docs\/fluxcloud|cloud\.runonflux|runonflux\.com/i },
  { q: 'What is FluxEdge?', expect: /fluxedge/i },
  { q: 'How do I run a Flux node on ArcaneOS?', expect: /arcaneos/i },
  { q: 'What is Zelcore?', expect: /zelcore/i },
];
// The console's knowledge pack (tier console). The expectations match the
// fixture pack's titles, which follow the real console's menu labels. `page`
// is sent as the /ask page hint.
const CONSOLE_CASES = [
  { q: 'How do I stop my GPU rental?', page: { route: '/compute/rentals', mode: 'customer', signedIn: true }, expect: /^console .*My rentals/i },
  { q: 'Where can I download an invoice for my payment?', expect: /^console .*Invoices/i },
  { q: 'How do I turn on automatic top-ups?', page: { route: '/balance' }, expect: /^console .*Balance/i },
];
if (process.argv.includes('--console')) CASES.push(...CONSOLE_CASES);

async function sources(q, page) {
  const res = await fetch(`${base}/ask`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: q, page }), signal: AbortSignal.timeout(300000),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 120)}`);
  const decoder = new TextDecoder();
  let buf = '';
  // The sources line comes first. The rest of the stream is drained rather
  // than cancelled: a burst of cancelled streams coincided with the rig's
  // chat server exiting, and draining costs a few seconds per question.
  let first = null;
  for await (const piece of res.body) {
    buf += decoder.decode(piece, { stream: true });
    const nl = buf.indexOf('\n');
    if (!first && nl >= 0) first = JSON.parse(buf.slice(0, nl));
  }
  const done = buf.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }).find(l => l.done) || {};
  return { srcs: (first && first.sources) || [], done };
}

(async () => {
  let hits = 0;
  let rankSum = 0;
  console.log(`retrieval hit rate against ${base}\n`);
  for (const c of CASES.filter(c => !ONLY || ONLY.test(c.q))) {
    const t = Date.now();
    let srcs;
    let done = {};
    // Public mode rate-limits to 6 questions per minute per IP; wait it out
    // rather than count a 429 as a miss.
    for (let attempt = 0; ; attempt += 1) {
      try { ({ srcs, done } = await sources(c.q, c.page)); break; } catch (err) {
        if (/^429/.test(err.message) && attempt < 3) { await new Promise(r => { setTimeout(r, 61000); }); continue; }
        console.log(`  ERROR  ${c.q}  (${err.message})`); srcs = null; break;
      }
    }
    if (!srcs) continue;
    const rank = srcs.findIndex(s => c.expect.test(`${s.tier} ${s.source} ${s.heading || ''}`)) + 1;
    if (rank) { hits += 1; rankSum += rank; }
    const cov = (done.bestCos === undefined ? '' : `, covered ${done.covered} bestCos ${done.bestCos}`)
      + (done.links && done.links.length ? `, links ${done.links.map(l => l.route).join(' ')}` : '');
    console.log(`  ${rank ? `HIT@${rank}` : 'MISS '}  ${c.q}  (${((Date.now() - t) / 1000).toFixed(1)}s${cov})`);
    if (!rank) srcs.slice(0, 4).forEach(s => console.log(`          got ${s.tier.padEnd(10)} ${s.source.slice(0, 90)}`));
  }
  console.log(`\n${hits}/${CASES.filter(c => !ONLY || ONLY.test(c.q)).length} hit${hits ? `, mean rank of hits ${(rankSum / hits).toFixed(2)}` : ''}`);
})();
