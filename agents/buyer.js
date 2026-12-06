// Ante buyer agent.
// Loop: read the HCS call feed -> check the seller on ENS and its on-chain record -> buy within budget ->
// announce the purchase with its public key -> receive the call on the feed, encrypted to it, and verify it
// against the sealed hash -> complain publicly if it never arrives -> claim refunds for wrong or unrevealed calls.
//   node buyer.js
const fs = require("fs");
const path = require("path");
const { ethers, dep, wallet, market, chainTime, scale, STATUS, stateDir } = require("./lib/config");
const hcs = require("./lib/hcs");
const { readProfile } = require("./lib/ens");
const { decryptAsBuyer, buyerKey } = require("./lib/delivery");

const TOPIC = process.env.HCS_TOPIC_ID;
const MIN_HITRATE_BPS = Number(process.env.BUYER_MIN_HITRATE_BPS || 3000); // trust sellers right >= 30% of the time
const BOOTSTRAP_CALLS = Number(process.env.BUYER_BOOTSTRAP_CALLS || 3); // try new sellers until they have this many results
const MAX_PRICE_TINYBAR = BigInt(process.env.BUYER_MAX_PRICE_TINYBAR || 200_000_000); // 2 HBAR per call
const BUDGET_TINYBAR = BigInt(process.env.BUYER_BUDGET_TINYBAR || 2_000_000_000); // 20 HBAR at risk at once
const POLL_MS = Number(process.env.BUYER_POLL_MS || 5_000);
const DELIVERY_GRACE_SEC = BigInt(process.env.BUYER_DELIVERY_GRACE_SEC || 120); // after the buy deadline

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

  // 2. Reputation: the seller's record lives in the contract, where only settlements can change it.
  const s = await cm.stats(msg.seller);
  const total = Number(s.wins) + Number(s.losses) + Number(s.noReveals);
  const hit = Number(await cm.hitRateBps(msg.seller));
  const record = `${s.wins}/${total} right (${(hit / 100).toFixed(1)}%)`;
  if (total >= BOOTSTRAP_CALLS && hit < MIN_HITRATE_BPS) {
    return skip(`record ${record} is below ${MIN_HITRATE_BPS / 100}%`);
  }

  // 3. Budget.
  const price = BigInt(msg.priceTinybar);
  if (price > MAX_PRICE_TINYBAR) return skip(`price ${Number(price) / 1e8} HBAR too high`);
  if (atRisk() + price > BUDGET_TINYBAR) return skip("budget full");

  const why = total < BOOTSTRAP_CALLS ? `new seller, trying it (${record})` : `record ${record}`;
  log(`BUY ${tag} for ${Number(price) / 1e8} HBAR: ${why}`);
  const tx = await cm.buy(id, { value: price * scale });
  await tx.wait();
  state.bought[id] = { seller: msg.seller, ens: msg.ens, commitHash: msg.commitHash, buyDeadline: msg.buyDeadline, expiry: msg.expiry, price: price.toString(), tx: tx.hash };
  save();
  log(`  paid into escrow (tx ${tx.hash})`);
  // Tell the seller where to deliver: our public key, which anyone can check belongs to our address.
  const seq = await hcs.publish(hcsClient, TOPIC, { type: "bought", market: dep.market.address, callId: id, seller: msg.seller, buyer: buyer.address, publicKey: buyer.signingKey.compressedPublicKey, reason: why, tx: tx.hash });
  log(`  announced the purchase on HCS (seq ${seq}); waiting for the encrypted delivery`);
}

// ---------- receiving the call ----------
async function receiveDelivery(m) {
  const d = m.data;
  const b = state.bought[d.callId];
  if (!b || b.skipped || b.reveal || d.buyer?.toLowerCase() !== buyer.address.toLowerCase()) return;
  try {
    const r = decryptAsBuyer(buyer.signingKey, d);
    const c = await cm.getCall(d.callId);
    const check = await cm.commitmentOf(c.seller, c.feedId, r.direction, r.thresholdBps, r.salt);
    if (check !== b.commitHash) throw new Error("delivered call does not match the sealed hash");
    b.reveal = r;
    b.deliverySeq = m.seq;
    b.deliveryKey = buyerKey(buyer.signingKey, d); // the same key the seller holds; lets us prove the delivery later
    const target = (Number(c.entryPrice) * 10 ** Number(c.expo) * (1 + (r.direction * r.thresholdBps) / 10_000)).toFixed(2);
    log(`  call #${d.callId} delivered on HCS (seq ${m.seq}) and verified: ETH ${r.direction > 0 ? "UP" : "DOWN"} >= ${r.thresholdBps / 100}% (target $${target})`);
  } catch (e) {
    log(`  call #${d.callId} delivery at seq ${m.seq} rejected: ${e.message}`);
  }
}

// After settlement the seller should publish each delivery's key. If ours is missing, we publish it:
// ECDH gives the buyer the same key, so the delivery can be audited either way.
async function publishKeyIfWithheld(m) {
  const d = m.data;
  const b = state.bought[d.callId];
  if (!b?.deliveryKey || b.keyPublished) return;
  const mine = (d.deliveryKeys || []).some((k) => k.buyer.toLowerCase() === buyer.address.toLowerCase());
  b.keyPublished = true;
  if (mine) return;
  const seq = await hcs.publish(hcsClient, TOPIC, { type: "deliveryKey", market: dep.market.address, callId: d.callId, seller: b.seller, buyer: buyer.address, key: b.deliveryKey });
  log(`  seller withheld the key for call #${d.callId}; published ours so anyone can check the delivery (seq ${seq})`);
}

async function complainIfLate(id, b, now) {
  if (!b.buyDeadline || b.reveal || b.complained || now <= BigInt(b.buyDeadline) + DELIVERY_GRACE_SEC) return;
  // Public, timestamped record that this seller took payment and did not deliver.
  b.complained = true;
  const seq = await hcs.publish(hcsClient, TOPIC, { type: "undelivered", market: dep.market.address, callId: id, seller: b.seller, ens: b.ens, buyer: buyer.address });
  log(`  call #${id} was NOT delivered; posted a public complaint to HCS (seq ${seq})`);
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
      if (m.data?.type === "delivery") await receiveDelivery(m);
      if (m.data?.type === "settled") await publishKeyIfWithheld(m).catch((e) => log(`key publish failed: ${e.message}`));
      state.lastSeq = m.seq;
    }
    if (msgs.length) save();
    const now = await chainTime();
    for (const [id, b] of Object.entries(state.bought)) {
      if (b.closed) continue;
      await complainIfLate(id, b, now).catch((e) => log(`complaint #${id} failed: ${e.message}`));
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
