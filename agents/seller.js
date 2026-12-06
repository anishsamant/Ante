// Ante seller agent.
// Loop: decide a call -> seal it on CallMarket -> announce it on the HCS feed -> when a buyer announces
// it paid, deliver the call on the feed encrypted to that buyer -> after expiry, reveal and settle,
// publishing each delivery's key so anyone can check what was delivered -> withdraw winnings.
//   node seller.js
const fs = require("fs");
const path = require("path");
const express = require("express");
const { ethers, dep, wallet, market, chainTime, STATUS, stateDir } = require("./lib/config");
const { ETH_USD, latestPrice, priceAt, signPrice, usd } = require("./lib/pyth");
const hcs = require("./lib/hcs");
const { encryptFor, keyMatches } = require("./lib/delivery");

const CALL_EVERY_SEC = Number(process.env.CALL_EVERY_SEC || 180); // a new call every 3 min
const CALL_SECONDS = Number(process.env.CALL_SECONDS || 300); // each call expires after 5 min
const BUY_WINDOW_SEC = Number(process.env.BUY_WINDOW_SEC || 120); // buyers have 2 min to buy
const PRICE_TINYBAR = BigInt(process.env.CALL_PRICE_TINYBAR || 100_000_000); // 1 HBAR
const PORT = Number(process.env.SELLER_PORT || 8787);
const ENDPOINT = process.env.SELLER_ENDPOINT || `http://localhost:${PORT}`;
const ENS = process.env.ENS_SELLER_NAME || "";
const TOPIC = process.env.HCS_TOPIC_ID;
// Demo switches that make this seller misbehave, to show how buyers catch it. Off by default.
const DEMO_SKIP_DELIVERY = !!process.env.SELLER_DEMO_SKIP_DELIVERY;
const DEMO_WITHHOLD_KEYS = !!process.env.SELLER_DEMO_WITHHOLD_KEYS;

const seller = wallet("SELLER_PRIVATE_KEY");
const relay = new ethers.Wallet(process.env.RELAY_PRIVATE_KEY);
const cm = market(seller);
const hcsClient = process.env.MOCK_HCS ? null : hcs.client("SELLER_ACCOUNT_ID", "SELLER_PRIVATE_KEY");

// ---------- private state (salts never leave this machine except to paying buyers) ----------
const STATE_FILE = path.join(stateDir, `seller-${dep.market.address.slice(2, 10)}.json`);
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : { calls: {} };
state.lastSeq ??= 0; // last HCS message processed
state.pending ??= []; // "bought" requests waiting for the payment to show on-chain
const save = () => {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
};
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- deciding a call ----------
const history = []; // recent {t, price} samples

async function samplePrice() {
  const p = await latestPrice();
  if (history.at(-1)?.t !== Number(p.publishTime)) history.push({ t: Number(p.publishTime), price: Number(p.price) * 10 ** p.expo });
  while (history.length > 120) history.shift();
  return p;
}

function momentumDecision() {
  const last = history.at(-1);
  const past = history.find((h) => h.t >= last.t - 60) || history[0];
  return { direction: last.price >= past.price ? 1 : -1, thresholdBps: 25, reason: "60s momentum" };
}

async function llmDecision() {
  const key = process.env.LLM_API_KEY;
  if (!key || history.length < 3) return null;
  const series = history.slice(-30).map((h) => `${h.t}: ${h.price.toFixed(2)}`).join("\n");
  const prompt =
    `You are a short-term ETH/USD trader. Recent prices (unix time: USD):\n${series}\n\n` +
    `Predict the move over the next ${Math.round(CALL_SECONDS / 60)} minutes. ` +
    `Reply with JSON only: {"direction":"up"|"down","thresholdBps":<integer 25-100>,"reason":"<one sentence, at most 20 words>"}`;
  try {
    let text;
    if (key.startsWith("sk-ant")) {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: process.env.LLM_MODEL || "claude-haiku-5-5", max_tokens: 1024, messages: [{ role: "user", content: prompt }] }),
      });
      const body = await r.json();
      if (!r.ok) throw new Error(`Anthropic API ${r.status}: ${body.error?.message || "error"}`);
      text = body.content?.find((b) => b.type === "text")?.text;
      if (!text) throw new Error(`no text in reply (stop: ${body.stop_reason}, blocks: ${(body.content || []).map((b) => b.type).join(",")})`);
    } else {
      const r = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: process.env.LLM_MODEL || "gpt-4o-mini", messages: [{ role: "user", content: prompt }] }),
      });
      const body = await r.json();
      if (!r.ok) throw new Error(`OpenAI API ${r.status}: ${body.error?.message || "error"}`);
      text = body.choices?.[0]?.message?.content;
    }
    const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    const bps = Math.min(100, Math.max(25, Math.round(Number(j.thresholdBps) || 25)));
    return { direction: j.direction === "down" ? -1 : 1, thresholdBps: bps, reason: `LLM: ${((r) => (r.length > 300 ? r.slice(0, r.lastIndexOf(" ", 300)) + "…" : r))(String(j.reason || ""))}` };
  } catch (e) {
    log(`LLM unavailable (${e.message}); using momentum rule`);
    return null;
  }
}

// ---------- sealing and announcing ----------
async function makeCall() {
  const p0 = await samplePrice();
  const d = (await llmDecision()) || momentumDecision();
  const salt = ethers.hexlify(ethers.randomBytes(32));
  const commitHash = await cm.commitmentOf(seller.address, ETH_USD, d.direction, d.thresholdBps, salt);
  const now = await chainTime();
  const buyDeadline = now + BigInt(BUY_WINDOW_SEC);
  const expiry = now + BigInt(CALL_SECONDS);
  const entry = await signPrice(relay, dep.relay.address, dep.chainId, p0);

  const tx = await cm.commitCall(ETH_USD, commitHash, PRICE_TINYBAR, buyDeadline, expiry, [entry]);
  const rc = await tx.wait();
  const ev = rc.logs.map((l) => { try { return cm.interface.parseLog(l); } catch { return null; } }).find((x) => x?.name === "CallCommitted");
  const callId = ev.args.callId.toString();

  state.calls[callId] = { direction: d.direction, thresholdBps: d.thresholdBps, salt, expiry: expiry.toString(), reason: d.reason, settled: false };
  save();
  log(`call #${callId}: ${d.direction > 0 ? "UP" : "DOWN"} >= ${d.thresholdBps / 100}% in ${CALL_SECONDS / 60} min at ETH $${usd(p0)} (${d.reason}) [hidden]`);

  const seq = await hcs.publish(hcsClient, TOPIC, {
    type: "call",
    market: dep.market.address,
    callId,
    seller: seller.address,
    ens: ENS,
    feed: "ETH/USD",
    feedId: ETH_USD,
    priceTinybar: PRICE_TINYBAR.toString(),
    buyDeadline: buyDeadline.toString(),
    expiry: expiry.toString(),
    commitHash,
    entry: { price: p0.price.toString(), expo: p0.expo, publishTime: p0.publishTime.toString() },
    tx: tx.hash,
  });
  log(`  announced on HCS ${TOPIC || "(mock)"} seq ${seq}`);
}

// ---------- delivery: encrypted to each paying buyer, on the public feed ----------
async function deliverPending() {
  const msgs = await hcs.readSince(TOPIC, state.lastSeq);
  for (const m of msgs) {
    state.lastSeq = m.seq;
    const d = m.data;
    if (d?.type !== "bought" || d.market?.toLowerCase() !== dep.market.address.toLowerCase()) continue;
    if (!state.calls[d.callId]) continue; // someone else's call
    state.pending.push({ callId: d.callId, buyer: d.buyer, publicKey: d.publicKey, seq: m.seq, tries: 0 });
  }
  const keep = [];
  for (const r of state.pending) {
    const c = state.calls[r.callId];
    c.deliveries ??= {};
    if (c.deliveries[r.buyer.toLowerCase()]) continue; // already delivered
    if (!keyMatches(r.publicKey, r.buyer)) {
      log(`ignoring bought message ${r.seq}: public key does not belong to ${r.buyer}`);
      continue;
    }
    if ((await cm.paid(r.callId, r.buyer)) === 0n) {
      if (++r.tries < 12) keep.push(r); // payment may not be visible yet; give up after ~2 min
      else log(`ignoring bought message ${r.seq}: ${r.buyer} never paid for call #${r.callId}`);
      continue;
    }
    if (DEMO_SKIP_DELIVERY) {
      log(`DEMO: not delivering call #${r.callId} to ${r.buyer}`);
      c.deliveries[r.buyer.toLowerCase()] = "withheld";
      continue;
    }
    const { message, key } = encryptFor(r.publicKey, { callId: r.callId, direction: c.direction, thresholdBps: c.thresholdBps, salt: c.salt });
    const seq = await hcs.publish(hcsClient, TOPIC, {
      type: "delivery",
      market: dep.market.address,
      callId: r.callId,
      seller: seller.address,
      ens: ENS,
      buyer: r.buyer,
      ...message,
    });
    c.deliveries[r.buyer.toLowerCase()] = key; // published after settlement so anyone can verify
    log(`delivered call #${r.callId} to ${r.buyer} on HCS (seq ${seq}), encrypted to the buyer's key`);
  }
  state.pending = keep;
  save();
}

// ---------- settling ----------
async function settleDue() {
  const now = await chainTime();
  for (const [callId, c] of Object.entries(state.calls)) {
    if (c.settled || now < BigInt(c.expiry) + 5n) continue;
    try {
      const onchain = await cm.getCall(callId);
      if (STATUS[Number(onchain.status)] !== "Open") {
        c.settled = true;
        save();
        continue;
      }
      const p1 = await priceAt(Number(c.expiry));
      if (p1.publishTime < BigInt(c.expiry)) continue; // Pyth hasn't published past expiry yet
      const exit = await signPrice(relay, dep.relay.address, dep.chainId, p1);
      const tx = await cm.settle(callId, c.direction, c.thresholdBps, c.salt, [exit]);
      await tx.wait();
      const after = await cm.getCall(callId);
      const result = STATUS[Number(after.status)];
      c.settled = true;
      c.result = result;
      save();
      const entry = Number(after.entryPrice) * 10 ** Number(after.expo);
      log(`call #${callId} settled: ${result} (ETH $${entry.toFixed(2)} -> $${usd(p1)}, ${after.buyers} buyer(s))`);
      await hcs.publish(hcsClient, TOPIC, {
        type: "settled",
        market: dep.market.address,
        callId,
        seller: seller.address,
        ens: ENS,
        result,
        direction: c.direction,
        thresholdBps: c.thresholdBps,
        reason: c.reason, // the seller's reasoning, public only after settlement
        salt: c.salt,
        exit: { price: p1.price.toString(), expo: p1.expo, publishTime: p1.publishTime.toString() },
        // keys for every delivery of this call: anyone can now decrypt them and compare with the reveal
        deliveryKeys: DEMO_WITHHOLD_KEYS ? [] : Object.entries(c.deliveries || {}).filter(([, key]) => key !== "withheld").map(([buyer, key]) => ({ buyer, key })),
        tx: tx.hash,
      });
    } catch (e) {
      log(`settle #${callId} failed: ${e.shortMessage || e.message}`);
    }
  }
  if ((await cm.withdrawable(seller.address)) > 0n) {
    const tx = await cm.withdraw();
    await tx.wait();
    log(`withdrew winnings (tx ${tx.hash})`);
  }
}

// ---------- delivery: the hidden call, only for addresses that paid ----------
const app = express();

app.get("/health", (_req, res) => res.json({ ok: true, seller: seller.address, ens: ENS, market: dep.market.address }));

// GET /reveal/:callId?buyer=0x..&sig=0x..  where sig = signMessage(revealMessage(market, callId))
app.get("/reveal/:callId", async (req, res) => {
  try {
    const { callId } = req.params;
    const c = state.calls[callId];
    if (!c) return res.status(404).json({ error: "unknown call" });
    const msg = `Ante reveal request\nmarket:${dep.market.address.toLowerCase()}\ncall:${callId}`;
    const buyer = ethers.verifyMessage(msg, String(req.query.sig || "0x"));
    if (buyer.toLowerCase() !== String(req.query.buyer || "").toLowerCase()) return res.status(401).json({ error: "bad signature" });
    if ((await cm.paid(callId, buyer)) === 0n) return res.status(402).json({ error: "not paid" });
    log(`delivered call #${callId} to ${buyer}`);
    res.json({ callId, direction: c.direction, thresholdBps: c.thresholdBps, salt: c.salt });
  } catch (e) {
    res.status(400).json({ error: e.shortMessage || e.message });
  }
});

// ---------- main loop ----------
let lastCallAt = 0;
let busy = false;

async function tick() {
  if (busy) return;
  busy = true;
  try {
    if (Date.now() / 1000 - lastCallAt >= CALL_EVERY_SEC) {
      lastCallAt = Date.now() / 1000;
      await makeCall();
    } else {
      await samplePrice();
    }
    await deliverPending();
    await settleDue();
  } catch (e) {
    log(`error: ${e.shortMessage || e.message}`);
  } finally {
    busy = false;
  }
}

async function main() {
  if (!TOPIC && !process.env.MOCK_HCS) throw new Error("HCS_TOPIC_ID missing in .env (run: node create-topic.js)");
  const bal = await seller.provider.getBalance(seller.address);
  log(`Ante seller ${ENS || seller.address} on ${dep.network}`);
  log(`  market ${dep.market.address}, balance ${ethers.formatEther(bal)} HBAR`);
  log(`  new call every ${CALL_EVERY_SEC}s, expiry ${CALL_SECONDS}s, price ${Number(PRICE_TINYBAR) / 1e8} HBAR`);
  log(`  ${process.env.LLM_API_KEY ? "LLM decisions (momentum fallback)" : "momentum rule decisions (no LLM_API_KEY)"}`);
  if (DEMO_SKIP_DELIVERY) log("  DEMO MODE: takes payment but does not deliver");
  if (DEMO_WITHHOLD_KEYS) log("  DEMO MODE: withholds delivery keys at settlement");
  app.listen(PORT, () => log(`  delivering calls on HCS, encrypted to each buyer (HTTP fallback at ${ENDPOINT}/reveal/:callId)`));
  // seed the last 5 minutes of Pyth prices (one every 30 s) so the first decision uses real movement
  const start = Math.floor(Date.now() / 1000);
  for (let k = 10; k >= 1; k--) {
    try {
      const p = await priceAt(start - k * 30);
      if (history.at(-1)?.t !== Number(p.publishTime)) history.push({ t: Number(p.publishTime), price: Number(p.price) * 10 ** p.expo });
    } catch { /* skip a missing point */ }
  }
  log(`  loaded ${history.length} recent prices from Pyth`);
  await samplePrice();
  await tick();
  setInterval(tick, Number(process.env.TICK_MS || 10_000));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
