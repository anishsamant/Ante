// Ante dashboard: reads the HCS call feed and the escrow contract through Hedera's public mirror node,
// and seller profiles from ENS on Sepolia. No backend; everything here is public data.
import { ethers } from "./vendor/ethers.min.js";
import { CONFIG } from "./config.js";

const ABI = [
  "function stats(address) view returns (uint32 wins, uint32 losses, uint32 noReveals, uint128 earned)",
  "function hitRateBps(address) view returns (uint256)",
  "function revealWindow() view returns (uint64)",
  "function getCall(uint256) view returns ((address seller, bytes32 feedId, bytes32 commitHash, uint64 createdAt, uint64 buyDeadline, uint64 expiry, int64 entryPrice, int64 exitPrice, int32 expo, uint16 thresholdBps, int8 direction, uint8 status, uint128 price, uint128 escrowed, uint32 buyers))",
];
const iface = new ethers.Interface(ABI);
const STATUS = ["None", "Open", "Won", "Lost", "NoReveal"];
const params = new URLSearchParams(location.search);
const MOCK = params.has("mock");
const SELLER = (params.get("seller") || "").trim().toLowerCase(); // ?seller=name.eth or 0x address

const $ = (id) => document.getElementById(id);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const usd = (price, expo) => (Number(price) * 10 ** Number(expo)).toLocaleString("en-US", { style: "currency", currency: "USD" });
const hbar = (tinybar) => `${(Number(tinybar) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 2 })} HBAR`;
const clock = (unix) => new Date(Number(unix) * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

$("link-market").href = `${CONFIG.hashscan}/contract/${CONFIG.market}`;
$("link-topic").href = `${CONFIG.hashscan}/topic/${CONFIG.topic}`;
if (SELLER) {
  const p = document.createElement("p");
  p.className = "filter";
  p.innerHTML = `Showing calls from <strong>${esc(SELLER)}</strong>. <a href="./">Show all sellers</a>`;
  $("slips").before(p);
  document.title = `${SELLER} on Ante`;
}
// ---------- theme: dark by default, remembered per browser ----------
const THEME_KEY = "ante-theme";
function savedTheme() {
  try { return localStorage.getItem(THEME_KEY); } catch { return null; }
}
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  $("theme-toggle").textContent = t === "dark" ? "Switch to light theme" : "Switch to dark theme";
  try { localStorage.setItem(THEME_KEY, t); } catch { /* storage unavailable */ }
}
applyTheme(savedTheme() || "dark");
$("theme-toggle").addEventListener("click", () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));

// ---------- pagination ----------
const PAGE_SIZE = 10;
let page = 1;
let lastCalls = [];
let lastSettled = new Map();
let lastFeedInfo = new Map(); // callId -> { bought: [], deliveries: [], complaints: n }
const pagers = [...document.querySelectorAll(".pager")];
for (const nav of pagers) {
  nav.querySelector(".prev").addEventListener("click", () => { page = Math.max(1, page - 1); renderPage(true); });
  nav.querySelector(".next").addEventListener("click", () => { page += 1; renderPage(true); });
}

const bySeller = (d) => !SELLER || d.ens?.toLowerCase() === SELLER || d.seller?.toLowerCase() === SELLER;

// ---------- data access ----------
async function readFeed() {
  if (MOCK) return (await import("./mock.js")).feed();
  const out = [];
  let url = `${CONFIG.mirror}/api/v1/topics/${CONFIG.topic}/messages?limit=100&order=desc`;
  for (let page = 0; page < 50 && url; page++) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`mirror node answered ${res.status}`);
    const body = await res.json();
    for (const m of body.messages || []) {
      try {
        out.push({ seq: m.sequence_number, ts: m.consensus_timestamp, data: JSON.parse(atob(m.message)) });
      } catch { /* not one of ours */ }
    }
    url = body.links?.next ? `${CONFIG.mirror}${body.links.next}` : null;
  }
  return out;
}

async function readContract(fn, args) {
  if (MOCK) return (await import("./mock.js")).contract(fn, args);
  const res = await fetch(`${CONFIG.mirror}/api/v1/contracts/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to: CONFIG.market, data: iface.encodeFunctionData(fn, args), block: "latest", estimate: false }),
  });
  if (!res.ok) throw new Error(`contract read ${fn} failed (${res.status})`);
  return iface.decodeFunctionResult(fn, (await res.json()).result);
}

const sepolia = new ethers.JsonRpcProvider(CONFIG.sepoliaRpc, ethers.Network.from("sepolia"), { staticNetwork: true });
const ensCache = new Map(); // name -> { p, at }; refreshed every 60 s
async function ensProfile(name) {
  if (MOCK) return (await import("./mock.js")).ens(name);
  const hit = ensCache.get(name);
  if (hit && Date.now() - hit.at < 60_000) return hit.p;
  const p = (async () => {
    const r = await sepolia.getResolver(name);
    if (!r) return null;
    return { address: await r.getAddress(), hitrate: (await r.getText("ante.hitrate")) || "" };
  })().catch(() => null);
  ensCache.set(name, { p, at: Date.now() });
  return p;
}

// ---------- rendering ----------
const callCache = new Map(); // settled calls never change
async function callState(id) {
  if (callCache.has(id)) return callCache.get(id);
  const [c] = await readContract("getCall", [id]);
  const status = STATUS[Number(c.status)];
  if (status !== "Open") callCache.set(id, c);
  return c;
}

// ---------- delivery checks: decrypt each delivery with the key the seller published at settlement ----------
const verifyCache = new Map(); // "callId:buyer" -> true/false
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function deliveryMatches(delivery, keyHex, settled) {
  const id = `${delivery.callId}:${delivery.buyer.toLowerCase()}`;
  if (verifyCache.has(id)) return verifyCache.get(id);
  let ok = false;
  try {
    const key = await crypto.subtle.importKey("raw", ethers.getBytes(keyHex), "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(delivery.iv) }, key, b64(delivery.ct));
    const p = JSON.parse(new TextDecoder().decode(plain));
    ok = p.direction === settled.direction && p.thresholdBps === settled.thresholdBps && p.salt === settled.salt;
  } catch { ok = false; }
  verifyCache.set(id, ok);
  return ok;
}

async function deliveryLine(call, settled, info) {
  const buyers = info.bought.length;
  if (!buyers) return { html: "", badge: "", cls: "" }; // calls from before on-chain-feed delivery, or no buyers
  const delivered = info.deliveries.length;
  const first = info.deliveries[0];
  const link = first ? ` <a href="${CONFIG.hashscan}/transaction/${esc(first.ts)}/message" target="_blank" rel="noopener">Delivery (feed message ${esc(first.seq)})</a>` : "";
  const who = buyers === 1 ? "the buyer" : `${delivered} of ${buyers} buyers`;
  let text = delivered ? `Delivered to ${who}, encrypted.` : `Not delivered to ${who}.`;
  let cls = delivered === buyers ? "ok" : "warn";
  let title = "Sent on the public feed, encrypted so only the buyer can read it until settlement.";
  let badge = delivered === buyers ? "Delivered, encrypted" : delivered ? "Partly delivered" : "Not delivered";
  if (settled && delivered) {
    // keys come from the seller's result message, or from a buyer if the seller withheld one
    const keys = [...(settled.deliveryKeys || []), ...info.buyerKeys];
    const checks = await Promise.all(
      info.deliveries.map((d) => {
        const k = keys.find((x) => x.buyer.toLowerCase() === d.buyer.toLowerCase());
        return k ? deliveryMatches(d, k.key, settled) : null;
      })
    );
    const good = checks.filter((c) => c === true).length;
    const bad = checks.filter((c) => c === false).length;
    if (bad) { text = `Delivery does not match the revealed call.`; cls = "warn"; badge = "Delivery mismatch"; }
    else if (good === buyers) { text = "Delivery verified: it matches the revealed call."; badge = "Delivery verified"; }
    else if (good) text += " Verified against the revealed call.";
    if (good) title = "Decrypted in your browser with the key published at settlement, and compared with the revealed call.";
    if (info.buyerKeys.length) text += " The buyer published the key the seller withheld.";
  }
  if (info.complaints) text += ` ${info.complaints} complaint${info.complaints === 1 ? "" : "s"} filed.`;
  return { html: `<p class="delivery ${cls}" title="${title}">${text}${link}</p>`, badge, cls };
}

function trackSvg(entry, target, exit, expo, direction) {
  const vals = [entry, target, exit ?? entry].map(Number);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo || Math.abs(entry) * 0.002) * 0.25;
  lo -= pad; hi += pad;
  const W = 600, x = (v) => 12 + ((Number(v) - lo) / (hi - lo)) * (W - 24);
  const zoneFrom = direction > 0 ? x(target) : 12, zoneTo = direction > 0 ? W - 12 : x(target);
  return `<svg viewBox="0 0 ${W} 32" preserveAspectRatio="none" role="img" aria-label="Entry ${usd(entry, expo)}, target ${usd(target, expo)}${exit != null ? `, price at expiry ${usd(exit, expo)}` : ""}">
    <rect class="zone" x="${zoneFrom}" y="6" width="${Math.max(0, zoneTo - zoneFrom)}" height="20" />
    <line class="axis" x1="12" x2="${W - 12}" y1="16" y2="16" />
    <line class="target" x1="${x(target)}" x2="${x(target)}" y1="4" y2="28" />
    <circle class="entry" cx="${x(entry)}" cy="16" r="6" />
    ${exit != null ? `<rect class="exit" x="${x(exit) - 6}" y="10" width="12" height="12" transform="rotate(45 ${x(exit)} 16)" />` : ""}
  </svg>`;
}

function slipHtml(call, settled, chain, delivery = { html: "", badge: "", cls: "" }) {
  const id = call.callId;
  const expo = call.entry.expo;
  const status = chain ? STATUS[Number(chain.status)] : settled ? settled.result : "Open";
  const state = { Open: "sealed", Won: "right", Lost: "wrong", NoReveal: "unrevealed" }[status] || "sealed";
  const verdict = {
    sealed: Date.now() / 1000 > Number(call.expiry) ? "Expired, waiting for reveal" : `Sealed until ${clock(call.expiry)}`,
    right: "Right: seller paid",
    wrong: "Wrong: buyers refunded",
    unrevealed: "Never revealed: buyers refunded",
  }[state];
  const buyers = chain ? Number(chain.buyers) : null;

  let claim, track = "";
  const dir = settled?.direction ?? (chain && Number(chain.direction)) ?? 0;
  const bps = settled?.thresholdBps ?? (chain && Number(chain.thresholdBps)) ?? 0;
  if (dir) {
    const target = (Number(call.entry.price) * (10_000 + dir * bps)) / 10_000;
    const exit = settled?.exit?.price ?? (chain && Number(chain.exitPrice) ? chain.exitPrice : null);
    claim = `<p class="claim">ETH ${dir > 0 ? "up" : "down"} at least ${(bps / 100).toFixed(2)}% by ${clock(call.expiry)}. Needed ${usd(target, expo)}${exit != null ? `, was ${usd(exit, expo)}` : ""}.</p>`;
    track = `<div class="track">${trackSvg(call.entry.price, target, exit, expo, dir)}
      <p class="legend"><span class="k-entry">Entry ${usd(call.entry.price, expo)}</span><span class="k-target">Needed ${usd(target, expo)}</span><span class="k-zone">Winning zone</span>${exit != null ? `<span class="k-exit">At expiry ${usd(exit, expo)}</span>` : ""}</p></div>`;
  } else {
    claim = `<p class="claim sealed">The prediction is sealed. Only buyers see it until expiry. <span class="seal-hash" title="${esc(call.commitHash)}">Seal ${esc(call.commitHash.slice(0, 10))}…${esc(call.commitHash.slice(-6))}</span></p>`;
  }

  return `<li class="slip" data-state="${state}" data-id="${esc(id)}">
    <div class="slip-top">
      <span class="slip-id">Call ${esc(id)}</span>
      <span class="slip-seller">${esc(call.ens || short(call.seller))}</span>
      <span class="verdict">${verdict}</span>
    </div>
    ${claim}
    <dl class="facts">
      <div><dt>Asset</dt><dd>${esc(call.feed)}</dd></div>
      <div><dt>Price to see it</dt><dd>${hbar(call.priceTinybar)}</dd></div>
      <div><dt>Entry price</dt><dd>${usd(call.entry.price, expo)}</dd></div>
      <div><dt>Buyers</dt><dd>${buyers ?? "…"}</dd></div>
    </dl>
    ${track}
    <details class="more"${openIds.has(String(id)) ? " open" : ""}>
      <summary>${delivery.badge ? `<span class="badge ${delivery.cls}">${delivery.badge}</span>` : ""}<span class="more-label">Details</span></summary>
      ${settled?.reason ? `<p class="reason"><strong>Seller's reasoning</strong> (unsealed at settlement): ${esc(settled.reason)}</p>` : ""}
      ${delivery.html}
      <div class="links">
      <a href="${CONFIG.hashscan}/transaction/${esc(call.tx)}" target="_blank" rel="noopener">Sealed on Hedera</a>
      <a href="${CONFIG.hashscan}/transaction/${esc(call.ts)}/message" target="_blank" rel="noopener">Announcement (feed message ${esc(call.seq)})</a>
      ${settled ? `<a href="${CONFIG.hashscan}/transaction/${esc(settled.tx)}" target="_blank" rel="noopener">Settlement</a>` : ""}
      ${settled?.ts ? `<a href="${CONFIG.hashscan}/transaction/${esc(settled.ts)}/message" target="_blank" rel="noopener">Result (feed message ${esc(settled.seq)})</a>` : ""}
      </div>
    </details>
  </li>`;
}

async function renderSellers(calls) {
  const sellers = new Map();
  for (const c of calls) if (!sellers.has(c.seller)) sellers.set(c.seller, c.ens);
  const rows = await Promise.all(
    [...sellers].map(async ([addr, ens]) => {
      const [s, [hit], profile] = await Promise.all([readContract("stats", [addr]), readContract("hitRateBps", [addr]), ens ? ensProfile(ens) : null]);
      const total = Number(s.wins) + Number(s.losses) + Number(s.noReveals);
      const chainText = `${s.wins}/${total}`;
      const ensText = profile?.hitrate || "";
      const resolves = profile && profile.address?.toLowerCase() === addr.toLowerCase();
      const ensCell = !ens
        ? `<span class="ens">No name</span>`
        : !resolves
          ? `<span class="ens mismatch">Name doesn't point to this seller</span>`
          : `<span class="ens ${ensText.startsWith(chainText + " ") ? "match" : ""}">${esc(ensText || "No record yet")}</span>`;
      return `<tr>
        <td>${ens ? `<a href="${CONFIG.ensApp}/${esc(ens)}" target="_blank" rel="noopener">${esc(ens)}</a>` : short(addr)}</td>
        <td class="num">${chainText}</td>
        <td class="num">${(Number(hit) / 100).toFixed(1)}%</td>
        <td>${ensCell}</td>
      </tr>`;
    })
  );
  $("sellers").querySelector("tbody").innerHTML = rows.join("") || `<tr><td colspan="4" class="empty">No sellers yet.</td></tr>`;
}

// Every call is in exactly one bucket, so the numbers always add up to "Calls sealed".
let revealWindow = 900; // seconds a seller has to reveal after expiry; read from the contract below
readContract("revealWindow", []).then(([w]) => { revealWindow = Number(w); }).catch(() => {});
function renderTotals(calls, settledById, complaints) {
  const now = Date.now() / 1000;
  let right = 0, wrong = 0, open = 0;
  for (const c of calls) {
    const s = settledById.get(c.callId);
    if (s?.result === "Won") right++;
    else if (s?.result === "Lost") wrong++;
    else if (!s && now < Number(c.expiry) + revealWindow) open++;
  }
  const items = [
    ["Calls sealed", calls.length],
    ["Right, seller paid", right],
    ["Wrong, buyers refunded", wrong],
    ["Never revealed, buyers refunded", calls.length - right - wrong - open],
    ["Open, waiting for result", open],
    ["Delivery complaints", complaints],
  ];
  $("totals").innerHTML = items.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
}

let seen = new Set();

// ---------- filter chips ----------
const FILTERS = [["all", "All"], ["open", "Open"], ["right", "Right"], ["wrong", "Wrong"], ["unrevealed", "Never revealed"], ["undelivered", "Not delivered"]];
let filter = "all";
const filterBar = document.createElement("div");
filterBar.className = "chips";
filterBar.setAttribute("role", "group");
filterBar.setAttribute("aria-label", "Show calls");
pagers[0].before(filterBar);
filterBar.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-f]");
  if (!b || b.dataset.f === filter) return;
  filter = b.dataset.f;
  page = 1;
  renderFilters();
  renderPage();
});
function bucketOf(c) {
  const s = lastSettled.get(c.callId);
  if (s?.result === "Won") return "right";
  if (s?.result === "Lost") return "wrong";
  if (!s && Date.now() / 1000 < Number(c.expiry) + revealWindow) return "open";
  return "unrevealed";
}
function matches(c, f) {
  if (f === "all") return true;
  if (f === "undelivered") {
    const i = lastFeedInfo.get(c.callId);
    return !!i && i.bought.length > i.deliveries.length;
  }
  return bucketOf(c) === f;
}
function renderFilters() {
  filterBar.innerHTML = FILTERS.map(([f, label]) =>
    `<button type="button" data-f="${f}" aria-pressed="${f === filter}">${label}<span>${lastCalls.filter((c) => matches(c, f)).length}</span></button>`
  ).join("");
}
const openIds = new Set(); // cards whose details are open
$("slips").addEventListener("toggle", (e) => {
  const li = e.target.closest?.(".slip");
  if (!li || !e.target.matches(".more")) return;
  if (e.target.open) openIds.add(li.dataset.id); else openIds.delete(li.dataset.id);
}, true);

async function renderPage(scroll = false) {
  const list = lastCalls.filter((c) => matches(c, filter));
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  page = Math.min(page, pages);
  const shown = list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const chain = await Promise.all(shown.map((c) => callState(c.callId).catch(() => null)));
  const empty = { bought: [], deliveries: [], buyerKeys: [], complaints: 0 };
  const lines = await Promise.all(shown.map((c) => deliveryLine(c, lastSettled.get(c.callId), lastFeedInfo.get(c.callId) || empty)));
  const html = shown.map((c, i) => slipHtml(c, lastSettled.get(c.callId), chain[i], lines[i])).join("");
  $("slips").innerHTML = html || (filter !== "all" ? `<li class="empty">No calls match this filter.</li>` : SELLER ? `<li class="empty">No calls from ${esc(SELLER)} yet.</li>` : `<li class="empty">No calls yet. Start the seller agent and its first call appears here within a few seconds.</li>`);
  if (page === 1 && filter === "all") {
    for (const el of $("slips").querySelectorAll(".slip")) {
      if (seen.size && !seen.has(el.dataset.id)) el.classList.add("fresh");
    }
    seen = new Set(shown.map((c) => c.callId));
  }
  const from = list.length ? (page - 1) * PAGE_SIZE + 1 : 0;
  const to = Math.min(page * PAGE_SIZE, list.length);
  for (const nav of pagers) {
    nav.hidden = list.length <= PAGE_SIZE;
    nav.querySelector(".page-info").textContent = `${from}–${to} of ${list.length} call${list.length === 1 ? "" : "s"}, newest first`;
    nav.querySelector(".prev").disabled = page <= 1;
    nav.querySelector(".next").disabled = page >= pages;
  }
  if (scroll) $("calls-title").scrollIntoView({ block: "start" });
}

async function refresh() {
  try {
    const feed = await readFeed();
    const calls = feed.filter((m) => m.data?.type === "call" && m.data.market?.toLowerCase() === CONFIG.market.toLowerCase() && bySeller(m.data)).map((m) => ({ ...m.data, seq: m.seq, ts: m.ts }));
    const settledById = new Map(feed.filter((m) => m.data?.type === "settled" && (!m.data.market || m.data.market.toLowerCase() === CONFIG.market.toLowerCase())).map((m) => [m.data.callId, { ...m.data, seq: m.seq, ts: m.ts }]));
    const complaints = feed.filter((m) => m.data?.type === "undelivered" && bySeller(m.data)).length;
    calls.sort((a, b) => Number(b.callId) - Number(a.callId));
    lastCalls = calls;
    lastSettled = settledById;
    const info = new Map();
    const slot = (id) => info.get(id) || (info.set(id, { bought: [], deliveries: [], buyerKeys: [], complaints: 0 }), info.get(id));
    for (const m of feed) {
      const d = m.data;
      if (d?.market?.toLowerCase() !== CONFIG.market.toLowerCase()) continue;
      if (d.type === "bought") slot(d.callId).bought.push({ ...d, seq: m.seq, ts: m.ts });
      if (d.type === "delivery") slot(d.callId).deliveries.push({ ...d, seq: m.seq, ts: m.ts });
      if (d.type === "undelivered") slot(d.callId).complaints += 1;
      if (d.type === "deliveryKey") slot(d.callId).buyerKeys.push({ buyer: d.buyer, key: d.key });
    }
    lastFeedInfo = info;
    renderFilters();

    await renderPage();
    renderTotals(calls, settledById, complaints);
    await renderSellers(calls);
    $("status").textContent = `Updated ${new Date().toLocaleTimeString()}. Refreshes every ${CONFIG.refreshMs / 1000} s.`;
    $("status").classList.remove("error");
  } catch (e) {
    $("status").textContent = `Couldn't read from Hedera (${e.message}). Retrying in ${CONFIG.refreshMs / 1000} s.`;
    $("status").classList.add("error");
  }
}

refresh();
setInterval(refresh, CONFIG.refreshMs);
