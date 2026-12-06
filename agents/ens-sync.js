// Mirrors the seller's on-chain record (CallMarket.stats) into its ENS text records on Sepolia,
// and publishes its endpoint and market there so buyer agents can discover it by name.
// Only records whose value changed are written.
//   node ens-sync.js
const { dep, wallet, market } = require("./lib/config");
const { readProfile, writeTexts } = require("./lib/ens");

const NAME = process.env.ENS_SELLER_NAME;
const ENDPOINT = process.env.SELLER_ENDPOINT || `http://localhost:${process.env.SELLER_PORT || 8787}`;
const EVERY_MS = Number(process.env.ENS_SYNC_MS || 30_000);
const DASHBOARD_URL = (process.env.DASHBOARD_URL || "https://ante-delta.vercel.app").replace(/\/$/, "");
const seller = wallet("SELLER_PRIVATE_KEY");
const cm = market();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

let current = {}; // what ENS holds now

async function wanted() {
  const s = await cm.stats(seller.address);
  const hit = Number(await cm.hitRateBps(seller.address));
  const total = Number(s.wins) + Number(s.losses) + Number(s.noReveals);
  return {
    url: `${DASHBOARD_URL}/?seller=${NAME}`, // for people: this seller's page on the dashboard
    "ante.endpoint": ENDPOINT, // for buyer agents: where to fetch a call after paying
    description: "Ante seller agent: pay-only-if-right ETH/USD calls",
    "ante.market": `hedera-testnet:${dep.market.address}`,
    "ante.stats": JSON.stringify({ wins: Number(s.wins), losses: Number(s.losses), noReveals: Number(s.noReveals), hitRateBps: hit }),
    "ante.hitrate": `${s.wins}/${total} (${(hit / 100).toFixed(1)}%)`,
  };
}

async function sync() {
  const want = await wanted();
  const changed = Object.fromEntries(Object.entries(want).filter(([k, v]) => current[k] !== v));
  if (!Object.keys(changed).length) return;
  log(`writing ${NAME}: ${Object.keys(changed).join(", ")} (hit rate ${want["ante.hitrate"]})`);
  const txs = await writeTexts(process.env.SELLER_PRIVATE_KEY, NAME, changed);
  Object.assign(current, changed);
  log(`  ENS updated (Sepolia tx ${txs.join(", ")})`);
}

async function main() {
  if (!NAME) throw new Error("ENS_SELLER_NAME missing in .env");
  const p = await readProfile(NAME);
  if (!p) throw new Error(`${NAME} does not resolve on Sepolia`);
  if (p.address?.toLowerCase() !== seller.address.toLowerCase()) {
    log(`warning: ${NAME} resolves to ${p.address}, not the seller ${seller.address}. Buyers will reject it.`);
  }
  current = p.texts;
  log(`ENS sync for ${NAME} -> ${seller.address}, current hit rate: ${p.texts["ante.hitrate"] || "(none yet)"}`);
  const loop = async () => {
    try {
      await sync();
    } catch (e) {
      log(`ENS sync failed: ${e.shortMessage || e.message}`);
    }
  };
  await loop();
  setInterval(loop, EVERY_MS);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
