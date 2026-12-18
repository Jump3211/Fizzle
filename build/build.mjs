// Fizzle nightly data build.
// Asks Scryfall for every prompt's cards once, and writes them as files the website serves,
// so players load them from the site instead of each downloading from Scryfall.
//
//   node build/build.mjs <index.html> <output folder> [live site URL]
//
// The live site URL lets the build keep today's published daily exactly as it was (so the tiers
// don't shift for people mid-day) and keep the list of every past day's prompts.
//
// It reuses the game's own code (the part of index.html between SHARED START and SHARED END),
// so prompts, difficulty and the daily pick always follow the same rules as the game.

import fs from "node:fs";
import path from "node:path";

const [, , htmlPath = "index.html", outDir = "_site", liveUrl = ""] = process.argv;
const LIMIT = +process.env.FIZZLE_LIMIT || 0;            // testing only: build just the first N prompts

/* ---------- load the game's shared code ---------- */
const html = fs.readFileSync(htmlPath, "utf8");
const m = html.match(/\/\* ==== SHARED START ==== \*\/([\s\S]*?)\/\* ==== SHARED END ==== \*\//);
if (!m) throw new Error("Couldn't find the SHARED START / SHARED END markers in " + htmlPath);
const F = new Function(m[1] + `
  return {BANK,TUTORIAL,BASE,MAX_PAGES,MIN_POOL,DAILY_MIX,diffOf,shuffle,rng,searchUrl,toCard,weightNew,
          isKeywordPrompt,fiveYearsBefore,dateKey};`)();

/* ---------- dates (New York, like the game) ---------- */
const today = F.dateKey();
const addDays = (key, n) => { const [y, mo, d] = key.split("-").map(Number); return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10); };
const tomorrow = addDays(today, 1);
console.log(`Building for today ${today} and tomorrow ${tomorrow}`);

/* ---------- Scryfall, politely: requests start at least 110 ms apart ---------- */
const UA = "FizzleDailyBuild/1.0 (fan trivia game, GitHub Pages)";
const sleep = ms => new Promise(r => setTimeout(r, ms));
let nextSlot = 0, calls = 0;
async function sf(p, tries = 0) {
  const now = Date.now(), at = Math.max(now, nextSlot); nextSlot = at + 110;
  if (at > now) await sleep(at - now);
  const url = p.startsWith("http") ? p : (process.env.FIZZLE_API || "https://api.scryfall.com") + p;     // FIZZLE_API: testing only
  calls++;
  let r;
  try { r = await fetch(url, { headers: { Accept: "application/json", "User-Agent": UA } }); }
  catch (e) { if (tries < 4) { await sleep(2000 * (tries + 1)); return sf(p, tries + 1); } throw e; }
  if (r.status === 404) return null;
  if ((r.status === 429 || r.status >= 500) && tries < 4) { await sleep(2000 * (tries + 1)); return sf(p, tries + 1); }
  if (!r.ok) { const e = new Error(`Scryfall answered ${r.status} for ${url}`); e.status = r.status; throw e; }
  return r.json();
}

/* ---------- every prompt's cards ---------- */
// Same steps as the game's firstPage + completePool. Returns {total, raw} or {failed:true}.
async function fetchPrompt(b) {
  try {
    if (F.isKeywordPrompt(b)) {
      const r = await sf("/cards/search?unique=prints&q=" + encodeURIComponent("(" + b.q + ")" + F.BASE + " date>=" + F.fiveYearsBefore(tomorrow)));
      if (!(r && r.total_cards > 0)) return { total: 0 };
    }
    const first = await sf(F.searchUrl(b));
    if (!first) return { total: 0 };
    if (first.total_cards < F.MIN_POOL) return { total: first.total_cards };
    const n = Math.max(0, Math.min(F.MAX_PAGES, Math.ceil(first.total_cards / 175)) - 1);
    const rest = await Promise.all(Array.from({ length: n }, (_, k) => sf(F.searchUrl(b) + "&page=" + (k + 2))));
    const raw = first.data.map(F.toCard);
    for (const r of rest) if (r) raw.push(...r.data.map(F.toCard));
    return { total: first.total_cards, raw };
  } catch (e) {
    if (e.status) return { total: 0 };               // a query Scryfall rejects is skipped, as in the game
    console.warn(`  ${b.id}: ${e.message}`);
    return { failed: true };
  }
}
const poolFor = (b, res, day) => ({
  cards: F.weightNew(res.raw, day), total: res.total, truncated: res.raw.length < res.total,
  url: F.searchUrl(b), day, v: 7
});

/* ---------- the live site's current files ---------- */
async function live(p) {
  if (!liveUrl) return null;
  try {
    const r = await fetch(liveUrl.replace(/\/?$/, "/") + p, { headers: { "Cache-Control": "no-cache" } });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}

/* ---------- the daily pick, same rules as the game's prepareDay ---------- */
function chooseDay(key, totals) {
  const order = F.shuffle(F.BANK, F.rng("fizzle-day-" + key)), need = { ...F.DAILY_MIX };
  const got = { easy: [], medium: [], hard: [] }, spare = [];
  for (let at = 0; at < Math.min(order.length, 60) && (need.easy || need.medium || need.hard); at += 12) {
    for (const b of order.slice(at, at + 12)) {
      const n = totals.get(b.id) || 0; if (n < F.MIN_POOL) continue;
      const d = F.diffOf(n);
      if (need[d] > 0) { need[d]--; got[d].push(b); } else spare.push(b);
    }
  }
  let chosen = [...got.easy, ...got.medium, ...got.hard];
  while (chosen.length < 7 && spare.length) chosen.push(spare.shift());
  chosen = F.shuffle(chosen, F.rng("fizzle-order-" + key));
  return chosen.length === 7 ? chosen.map(b => b.id) : null;
}

/* ---------- build ---------- */
const prompts = [...F.BANK, ...F.TUTORIAL.filter(t => typeof t === "object")];
const todo = LIMIT ? prompts.slice(0, LIMIT) : prompts;
const t0 = Date.now();
let doneCount = 0;
const results = new Map();
await Promise.all(todo.map(async b => {
  results.set(b.id, await fetchPrompt(b));
  if (++doneCount % 50 === 0) console.log(`  ${doneCount}/${todo.length} prompts, ${calls} requests, ${Math.round((Date.now() - t0) / 1000)}s`);
}));

const cmdrBans = [];
try {
  let page = await sf("/cards/search?q=" + encodeURIComponent("banned:commander"));
  while (page) { for (const x of page.data) cmdrBans.push(x.name); page = page.has_more ? await sf(page.next_page) : null; }
} catch (e) { console.warn("  Commander bans: " + e.message); }

const failed = [...results.values()].filter(r => r.failed).length;
if (failed > todo.length * 0.25) throw new Error(`${failed} of ${todo.length} prompts failed to load; not publishing a broken build.`);

const built = new Date().toISOString();
fs.mkdirSync(path.join(outDir, "data", "pools"), { recursive: true });
fs.mkdirSync(path.join(outDir, "data", "daily"), { recursive: true });
const write = (p, obj) => fs.writeFileSync(path.join(outDir, "data", p), JSON.stringify(obj));

const index = { built, day: tomorrow, cmdrBans: cmdrBans.length ? cmdrBans : undefined, prompts: {} };
const totals = new Map();
for (const b of todo) {
  const r = results.get(b.id);
  if (r.failed) continue;                               // left out: the game asks Scryfall for it instead
  index.prompts[b.id] = { q: b.q, total: r.total };
  totals.set(b.id, r.total);
  if (r.raw) write(`pools/${b.id}.json`, poolFor(b, r, tomorrow));
}
write("index.json", index);

/* Today's daily is kept exactly as published; tomorrow's is picked fresh, since nobody has played it yet. */
const plans = (await live("data/plans.json")) || {};
const dailyFile = (key, plan) => {
  const pools = {};
  for (const id of plan) { const b = prompts.find(x => x.id === id), r = results.get(id); if (b && r && r.raw) pools[id] = poolFor(b, r, key); }
  return { key, built, plan, pools };
};
const oldToday = await live(`data/daily/${today}.json`);
if (oldToday && Array.isArray(oldToday.plan) && oldToday.plan.length === 7) {
  write(`daily/${today}.json`, oldToday); plans[today] = oldToday.plan;
  console.log(`Kept today's published daily (${today}).`);
} else {
  const plan = Array.isArray(plans[today]) && plans[today].length === 7 ? plans[today] : chooseDay(today, totals);
  if (plan) { write(`daily/${today}.json`, dailyFile(today, plan)); plans[today] = plan; }
}
const planT = chooseDay(tomorrow, totals);
if (planT) { write(`daily/${tomorrow}.json`, dailyFile(tomorrow, planT)); plans[tomorrow] = planT; }
else console.warn("Couldn't pick tomorrow's prompts; the game will pick them itself.");
write("plans.json", plans);

console.log(`Done: ${Object.keys(index.prompts).length} prompts, ${failed} failed, ${cmdrBans.length} Commander bans, ${calls} Scryfall requests in ${Math.round((Date.now() - t0) / 1000)}s.`);
console.log(`Today ${today}: ${plans[today] ? plans[today].join(", ") : "none"}`);
console.log(`Tomorrow ${tomorrow}: ${planT ? planT.join(", ") : "none"}`);
