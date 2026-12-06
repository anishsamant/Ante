// Ante buyer agent.
// Loop: read the HCS call feed -> check the seller on ENS and its on-chain record -> buy within budget ->
// fetch the hidden call and verify it against the sealed hash -> claim refunds for wrong or unrevealed calls.
//   node buyer.js
const fs = require("fs");
const path = require("path");
const { ethers, dep, wallet, market, chainTime, scale, STATUS, stateDir } = require("./lib/config");
const hcs = require("./lib/hcs");
const { readProfile } = require("./lib/ens");

const TOPIC = process.env.HCS_TOPIC_ID;
const MIN_HITRATE_BPS = Number(process.env.BUYER_MIN_HITRATE_BPS || 3000); // trust sellers right >= 30% of the time
const BOOTSTRAP_CALLS = Number(process.env.BUYER_BOOTSTRAP_CALLS || 3); // try new sellers until they have this many results
const MAX_PRICE_TINYBAR = BigInt(process.env.BUYER_MAX_PRICE_TINYBAR || 200_000_000); // 2 HBAR per call
const BUDGET_TINYBAR = BigInt(process.env.BUYER_BUDGET_TINYBAR || 2_000_000_000); // 20 HBAR at risk at once
const POLL_MS = Number(process.env.BUYER_POLL_MS || 5_000);

const buyer = wallet("BUYER_PRIVATE_KEY");
const cm = market(buyer);
const hcsClient = process.env.MOCK_HCS ? null : hcs.client("BUYER_ACCOUNT_ID", "BUYER_PRIVATE_KEY");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const STATE_FILE = path.join(stateDir, `buyer-${dep.market.address.slice(2, 10)}.json`);
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : { lastSeq: 0, bought: {} };
const save = () => {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
};

let revealWindow = 0n;
const ensCache = new Map(); // name -> { profile, at }

async function sellerProfile(name) {
  const hit = ensCache.get(name);
  if (hit && Date.now() - hit.at < 60_000) return hit.profile;
  const profile = await readProfile(name).catch(() => null);
  ensCache.set(name, { profile, at: Date.now() });
  return profile;
}

function atRisk() {
  return Object.values(state.bought)
    .filter((b) => !b.closed)
    .reduce((sum, b) => sum + BigInt(b.price), 0n);
}

// ---------- deciding whether to buy ----------
async function consider(msg) {
  const id = msg.callId;
  if (msg.market?.toLowerCase() !== dep.market.address.toLowerCase() || state.bought[id]) return;
  const who = msg.ens || msg.seller;
  const tag = `call #${id} from ${who}`;
  const now = await chainTime();
  if (BigInt(msg.buyDeadline) <= now + 10n) {
    state.bought[id] = { skipped: true, closed: true, price: "0" };
    return log(`skip ${tag}: buying window already closed`);
  }

  // 1. Identity: the ENS name must resolve to the address that committed the call.
  const skip = (why) => {
    state.bought[id] = { skipped: true, closed: true, price: "0" };
    log(`skip ${tag}: ${why}`);
  };
  if (!msg.ens) return skip("seller has no ENS name");
  const profile = await sellerProfile(msg.ens);
  if (!profile || profile.address?.toLowerCase() !== msg.seller.toLowerCase()) {
    return skip("ENS name does not resolve to the seller's address");
  }

  // 2. Discovery: the delivery endpoint comes from the seller's ENS `ante.endpoint` record (controlled
  //    by the name's owner), not from the feed message, which anyone could post.
  const endpoint = (profile.texts["ante.endpoint"] || profile.texts.url || "").replace(/\/$/, "");
  if (!endpoint) return skip("ENS name has no ante.endpoint record to fetch calls from");

  // 3. Reputation: the seller's record lives in the contract, where only settlements can change it.
  const s = await cm.stats(msg.seller);
  const total = Number(s.wins) + Number(s.losses) + Number(s.noReveals);
  const hit = Number(await cm.hitRateBps(msg.seller));
  const record = `${s.wins}/${total} right (${(hit / 100).toFixed(1)}%)`;
  if (total >= BOOTSTRAP_CALLS && hit < MIN_HITRATE_BPS) {
    return skip(`record ${record} is below ${MIN_HITRATE_BPS / 100}%`);
  }

  // 4. Budget.
  const price = BigInt(msg.priceTinybar);
  if (price > MAX_PRICE_TINYBAR) return skip(`price ${Number(price) / 1e8} HBAR too high`);
  if (atRisk() + price > BUDGET_TINYBAR) return skip("budget full");

  const why = total < BOOTSTRAP_CALLS ? `new seller, trying it (${record})` : `record ${record}`;
  log(`BUY ${tag} for ${Number(price) / 1e8} HBAR: ${why}`);
  const tx = await cm.buy(id, { value: price * scale });
  await tx.wait();
  state.bought[id] = { seller: msg.seller, ens: msg.ens, endpoint, commitHash: msg.commitHash, expiry: msg.expiry, price: price.toString(), tx: tx.hash, attempts: 0 };
  save();
  log(`  paid into escrow (tx ${tx.hash})`);
}

// ---------- getting the hidden call ----------
async function fetchReveal(id, b) {
  b.attempts += 1;
  try {
    const msg = `Ante reveal request\nmarket:${dep.market.address.toLowerCase()}\ncall:${id}`;
    const sig = await buyer.signMessage(msg);
    const res = await fetch(`${b.endpoint}/reveal/${id}?buyer=${buyer.address}&sig=${sig}`);
    if (!res.ok) throw new Error(`seller replied ${res.status}`);
    const r = await res.json();
    const c = await cm.getCall(id);
    const check = await cm.commitmentOf(c.seller, c.feedId, r.direction, r.thresholdBps, r.salt);
    if (check !== b.commitHash) throw new Error("reveal does not match the sealed hash");
    b.reveal = r;
    const target = (Number(c.entryPrice) * 10 ** Number(c.expo) * (1 + (r.direction * r.thresholdBps) / 10_000)).toFixed(2);
    log(`  call #${id} delivered and verified: ETH ${r.direction > 0 ? "UP" : "DOWN"} >= ${r.thresholdBps / 100}% (target $${target})`);
  } catch (e) {
    if (b.attempts === 6 && !b.complained) {
      // Public, timestamped record that this seller took payment and did not deliver.
      b.complained = true;
      await hcs.publish(hcsClient, TOPIC, { type: "undelivered", market: dep.market.address, callId: id, seller: b.seller, ens: b.ens, buyer: buyer.address, reason: e.message });
      log(`  call #${id} NOT delivered after 6 tries (${e.message}); posted a public complaint to HCS`);
    } else if (b.attempts < 6) {
      log(`  call #${id} reveal pending: ${e.message}`);
    }
  }
}

// ---------- refunds ----------
async function closeOut(id, b) {
  const c = await cm.getCall(id);
  let status = STATUS[Number(c.status)];
  if (status === "Open" && (await chainTime()) > BigInt(b.expiry) + revealWindow) {
    await (await cm.closeUnrevealed(id)).wait();
    log(`  call #${id} was never revealed; closed it`);
    status = "NoReveal";
  }
  if (status === "Won") {
    b.closed = true;
    log(`  call #${id} was RIGHT: seller earned the payment`);
  } else if (status === "Lost" || status === "NoReveal") {
    const tx = await cm.claimRefund(id);
    await tx.wait();
    b.closed = true;
    log(`  call #${id} was ${status === "Lost" ? "WRONG" : "NOT REVEALED"}: refunded ${Number(b.price) / 1e8} HBAR (tx ${tx.hash})`);
  }
  if (b.closed) save();
}

// ---------- main loop ----------
let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const msgs = await hcs.readSince(TOPIC, state.lastSeq);
    for (const m of msgs) {
      if (m.data?.type === "call") await consider(m.data).catch((e) => log(`buy #${m.data.callId} failed: ${e.shortMessage || e.message}`));
      state.lastSeq = m.seq;
    }
    if (msgs.length) save();
    const now = await chainTime();
    for (const [id, b] of Object.entries(state.bought)) {
      if (b.closed) continue;
      if (!b.reveal && !b.complained) await fetchReveal(id, b);
      if (now > BigInt(b.expiry)) await closeOut(id, b).catch((e) => log(`close #${id} failed: ${e.shortMessage || e.message}`));
    }
    save();
  } catch (e) {
    log(`error: ${e.shortMessage || e.message}`);
  } finally {
    busy = false;
  }
}

async function main() {
  if (!TOPIC && !process.env.MOCK_HCS) throw new Error("HCS_TOPIC_ID missing in .env");
  revealWindow = await cm.revealWindow();
  const bal = await buyer.provider.getBalance(buyer.address);
  log(`Ante buyer ${buyer.address} on ${dep.network}, balance ${ethers.formatEther(bal)} HBAR`);
  log(`  policy: buy if seller is new (< ${BOOTSTRAP_CALLS} results) or right >= ${MIN_HITRATE_BPS / 100}%, max ${Number(MAX_PRICE_TINYBAR) / 1e8} HBAR/call, ${Number(BUDGET_TINYBAR) / 1e8} HBAR at risk`);
  log(`  reading HCS topic ${TOPIC || "(mock)"} from message ${state.lastSeq + 1}`);
  await tick();
  setInterval(tick, POLL_MS);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
