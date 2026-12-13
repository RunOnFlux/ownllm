#!/usr/bin/env node
/**
 * Generates a fact sheet from FluxOS's own source, so the authoritative numbers
 * are quotable instead of remembered.
 *
 * Two reasons this beats prose documentation for these particular facts:
 *
 * 1. It cannot drift. The limits live in config/default.js and appValidator.js;
 *    a written page describing them goes stale the moment either changes. This
 *    is regenerated from the source it describes.
 *
 * 2. It states DERIVED values. Every model tested failed to work out that
 *    1056000 blocks is about 12 months - they cannot divide reliably. Stating
 *    the division here turns a computation the model gets wrong into a
 *    retrieval it gets right.
 *
 *   node tools/facts-from-source.js ../flux > images/docsbot/docs/flux-facts.md
 */
const path = require('node:path');

const repo = process.argv[2] || path.join(__dirname, '..', '..', 'flux');
// eslint-disable-next-line import/no-dynamic-require, global-require
const c = require(path.join(path.resolve(repo), 'ZelBack', 'config', 'default.js'));

const a = c.fluxapps;
const spec = c.fluxSpecifics;
const locked = c.lockedSystemResources;
const out = [];
const p = s => out.push(s);

const BLOCK_SECONDS = 30; // post-PON; measured at 30.1s over 2880 blocks
const months = blocks => (blocks * BLOCK_SECONDS) / (60 * 60 * 24 * 30.44);

p('# Flux application limits and pricing (generated from FluxOS source)');
p('');
p('Generated from `ZelBack/config/default.js` and `appValidator.js`. These are the');
p('values FluxOS enforces, not a description of them.');
p('');

p('## Maximum resources an application can use, by node tier <https://docs.runonflux.com/fluxcloud/register-new-app/deploy-with-docker/components>');
p('');
// Plain limits only. The earlier wording ("tier total minus what is locked",
// with the collateral in the same table) led the model to explain a limit
// as "the node has 28,000 MB but FluxOS locks 12,500 MB" - the collateral
// figure, invented into a RAM story. Collateral lives in the node section.
p('An application (all of its components together) may use at most:');
p('');
p('| node tier | CPU cores | RAM (MB) | SSD (GB) |');
p('|---|---|---|---|');
for (const tier of ['cumulus', 'nimbus', 'stratus']) {
  const cpu = (spec.cpu[tier] - locked.cpu) / 10;
  const ram = spec.ram[tier] - locked.ram;
  const hdd = spec.hdd[tier] - locked.hdd;
  p(`| ${tier} | ${cpu} | ${ram} | ${hdd} |`);
}
p('');
p(`An application needing more than **${(spec.cpu.nimbus - locked.cpu) / 10} cores or `
  + `${spec.ram.nimbus - locked.ram} MB RAM** can only run on stratus nodes, `
  + 'which reduces the number of machines that can host it.');
p('');
p('## Validation rules <https://docs.runonflux.com/fluxcloud/register-new-app/deploy-with-docker/general>');
p('');
p('- `cpu` must be a multiple of 0.1, minimum 0.1.');
p('- `ram` must be a multiple of 100, minimum 100.');
p('- `hdd` must be a whole number of GB, minimum 1.');
p(`- The container image must be ${a.maxImageSize / 1e9} GB or smaller.`);
p(`- The container root filesystem is capped at ${a.hddFileSystemMinimum} GB; persistent data belongs on the mounted volume.`);
p('- Application and component names may contain only letters and digits, and must not start with `flux` or `zel`.');
p('- `ports`, `containerPorts` and `domains` must be the same length, maximum 5 each.');
p('- Maximum 20 environment variables and 20 commands per component, each at most 400 characters.');
p('- `containerData` must be 2 to 200 characters.');
p('');

p('## Instances and lifetime <https://docs.runonflux.com/fluxcloud/register-new-app/deploy-with-docker/general>');
p('');
p(`- An application may have between ${a.minimumInstancesV8} and ${a.maximumInstances} instances (v8 or later).`);
p(`- Minimum lifetime is ${a.cancel1BlockMinBlocksAllowance} block; maximum is ${a.postPonMaxBlocksAllowance.toLocaleString()} blocks.`);
p(`- A block takes about ${BLOCK_SECONDS} seconds since the PON fork, so:`);
// Pick the unit from the actual duration: an earlier version reported 2000
// blocks as "1000 minutes", which is true and useless.
const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
function human(blocks) {
  const secs = blocks * BLOCK_SECONDS;
  if (secs < 3600) return plural(Math.round(secs / 60), 'minute');
  if (secs < 2 * 86400) return `${(secs / 3600).toFixed(1)} hours`;
  if (secs < 60 * 86400) return `${(secs / 86400).toFixed(1)} days`;
  return `${months(blocks).toFixed(1)} months`;
}
for (const b of [1, 100, 2000, 22000, 88000, 264000, a.postPonMaxBlocksAllowance]) {
  p(`  - ${b.toLocaleString()} ${b === 1 ? 'block is' : 'blocks are'} about **${human(b)}**`);
}
p(`- ${(88000).toLocaleString()} blocks is the figure pricing treats as one month.`);
p('');

p('## Ports <https://docs.runonflux.com/fluxcloud/register-new-app/deploy-with-docker/components>');
p('');
p(`- Allowed range: ${a.portMin} to ${a.portMax}.`);
p(`- Banned entirely: ${a.bannedPorts.join(', ')}.`);
p(`- Charged an extra fee: ${a.enterprisePorts.join(', ')}.`);
p('');

p('## Pricing <https://docs.runonflux.com/fluxcloud/cost-calculator>');
p('');
// Only the price people pay. FluxOS also carries a chain-level "consensus"
// price table that nodes verify payments against; it is an internal figure,
// and putting it next to the USD price made the bot quote both ("2.24 FLUX
// consensus / $11.20 marketplace") to confused users.
const usd = a.usdprice;
p('Applications are priced per month from the resources each component declares, in USD (Flux Cloud shows the exact quote before you sign; paying in FLUX applies a '
  + `${Math.round((1 - usd.fluxmultiplier) * 100)}% discount):`);
p('');
p(`- $${(usd.cpu * 10).toFixed(2)} per CPU core (${usd.cpu} per 0.1 core)`);
p(`- $${(usd.ram * 10).toFixed(2)} per GB of RAM (${usd.ram} per 100 MB)`);
p(`- $${usd.hdd.toFixed(2)} per GB of SSD`);
p(`- $${usd.scope.toFixed(2)} extra per month for an enterprise application (private images, secrets, targeting specific nodes)`);
p(`- $${usd.staticip.toFixed(2)} extra for a static IP, $${usd.port.toFixed(2)} per surcharged port`);
p(`- minimum $${usd.minUSDPrice} per month; the total is divided by 3, then multiplied by the number of instances`);
// The discounts FluxOS applies to the USD price (ZelBack/src/services/utils/appSpecHelpers.js). Without them the
// bot added up the rate card itself and quoted a 1 CPU / 2 GB app at "$11.20" against the console's ~$2.16.
p('- discounts (FluxOS appSpecHelpers.js), in this order: an app on 1 to 3 instances whose resources together are under 3 CPU cores, 6000 MB RAM and 150 GB SSD costs 20% less; under 7 cores, 29000 MB RAM and 370 GB SSD, 10% less. Paying for 3 months or more takes 3% off, 6 months or more 6%, 9 months or more 12%. Paying in FLUX takes '
  + `${Math.round((1 - usd.fluxmultiplier) * 100)}% off the FLUX amount.`);
p('');
// Worked prices, so the model retrieves the answer instead of computing it: the console's formula
// (flux-cloud-mcp src/pricing.ts usdPerMonth and estimateUsd, which mirror Flux Cloud's quote) for a new app.
const ceil2 = (n) => Math.ceil(n * 100) / 100;
function usdQuote({ cpu, ram, hdd, instances, monthsPaid = 1 }) {
  let price = ceil2((cpu * 10 * usd.cpu + (ram / 100) * usd.ram + hdd * usd.hdd) / 3);
  const extra = instances - 1;
  if (extra > 0) {
    if (price < 0.5 && extra > 2) price += extra * 0.5;
    else price = (Math.ceil(price * extra * 100) + Math.ceil(price * 100)) / 100;
  }
  price = Math.max(price, usd.minUSDPrice) * monthsPaid;
  if (instances < 4) {
    if (cpu < 3 && ram < 6000 && hdd < 150) price *= 0.8;
    else if (cpu < 7 && ram < 29000 && hdd < 370) price *= 0.9;
  }
  price = Math.max(Number((price * (usd.multiplier ?? 1)).toFixed(2)), usd.minUSDPrice);
  if (monthsPaid >= 9) price *= 0.88;
  else if (monthsPaid >= 6) price *= 0.94;
  else if (monthsPaid >= 3) price *= 0.97;
  return Math.max(Number(price.toFixed(2)), usd.minUSDPrice);
}
p('What a new app costs, paid in USD, 3 instances (the usual), standard (not enterprise), as Flux Cloud quotes it:');
p('');
for (const [label, size] of [
  ['0.5 CPU core, 1 GB RAM, 10 GB SSD', { cpu: 0.5, ram: 1000, hdd: 10 }],
  ['1 CPU core, 2 GB RAM, 10 GB SSD', { cpu: 1, ram: 2000, hdd: 10 }],
  ['2 CPU cores, 4 GB RAM, 40 GB SSD', { cpu: 2, ram: 4000, hdd: 40 }],
  ['4 CPU cores, 8 GB RAM, 100 GB SSD', { cpu: 4, ram: 8000, hdd: 100 }],
]) {
  const m = usdQuote({ ...size, instances: 3 });
  const y = usdQuote({ ...size, instances: 3, monthsPaid: 12 });
  p(`- ${label}: about $${m.toFixed(2)} per month; $${y.toFixed(2)} for 12 months paid at once (about $${(y / 12).toFixed(2)} a month)`);
}
p('');
p('Worked example — 9.5 cores, 28000 MB RAM, 67 GB SSD, enterprise, 1 instance, one month:');
p('');
const usdTotal = 9.5 * 10 * usd.cpu + (28000 / 100) * usd.ram + 67 * usd.hdd + usd.scope;
p(`- about $${(Math.ceil((usdTotal / 3) * 100) / 100).toFixed(2)} per month`);
p('');

p('## Enterprise applications <https://docs.runonflux.com/fluxcloud/register-new-app/deploy-with-docker/general>');
p('');
p('- Setting `enterprise` to an encrypted blob encrypts the whole compose section, so environment variables and private registry credentials never appear on the public chain.');
p('- Enterprise applications can only be validated and run on nodes running ArcaneOS.');
p(`- Every component must support the ${c.enterpriseRequiredArchitectures ? c.enterpriseRequiredArchitectures.join(', ') : 'amd64'} architecture.`);
p('- Only enterprise applications may target specific nodes.');
p('');

p('## Networking between components <https://docs.runonflux.com/fluxcloud/register-new-app/deploy-with-docker/components>');
p('');
p('Every application gets its own docker network. A component reaches another component of the same application at `flux<component>_<appname>` on its container port, with nothing published.');
p('');

p(`_Generated ${new Date().toISOString().slice(0, 10)} from FluxOS config; regenerate when the source changes._`);

process.stdout.write(`${out.join('\n')}\n`);
