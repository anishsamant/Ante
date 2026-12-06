// Pyth prices from Hermes, relay signing, Hedera unit conversion (same as contracts/scripts/lib/relay.js).
const { ethers } = require("ethers");

// Pyth's ETH/USD feed id (same id on every chain).
const ETH_USD = "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";
const coder = ethers.AbiCoder.defaultAbiCoder();

// On Hedera, contracts see HBAR in tinybars (1e8 per HBAR) but the JSON-RPC relay takes
// transaction values in weibars (1e18 per HBAR). Multiply tinybars by this to send them.
function valueScale(chainId) {
  return BigInt(chainId) === 296n || BigInt(chainId) === 295n ? 10n ** 10n : 1n;
}

async function hermesGet(path) {
  if (process.env.MOCK_HERMES) return mockHermes(path);
  const base = process.env.HERMES_URL || "https://pyth.dourolabs.app/hermes";
  const res = await fetch(`${base}${path}`, {
    headers: { Authorization: `Bearer ${process.env.PYTH_API_KEY}` },
  });
  if (!res.ok) throw new Error(`Hermes ${res.status}: ${await res.text()}`);
  return res.json();
}

// Local testing only: fake Hermes responses so scripts run without network access.
let mockPrice = 1389_62000000n;
function mockHermes(path) {
  const m = path.match(/\/v2\/updates\/price\/(\d+)/);
  const publishTime = m ? Number(m[1]) + 1 : Math.floor(Date.now() / 1000);
  mockPrice += 50000000n;
  return {
    parsed: [{ id: ETH_USD.slice(2), price: { price: mockPrice.toString(), conf: "100000", expo: -8, publish_time: publishTime } }],
  };
}

function parse(json, feedId) {
  const p = json.parsed.find((x) => "0x" + x.id.replace(/^0x/, "") === feedId) || json.parsed[0];
  return {
    id: feedId,
    price: BigInt(p.price.price),
    conf: BigInt(p.price.conf),
    expo: Number(p.price.expo),
    publishTime: BigInt(p.price.publish_time),
  };
}

/** Latest price for a feed. */
async function latestPrice(feedId = ETH_USD) {
  return parse(await hermesGet(`/v2/updates/price/latest?ids[]=${feedId}&parsed=true`), feedId);
}

/** First price published at or after `timestamp` (unix seconds). */
async function priceAt(timestamp, feedId = ETH_USD) {
  return parse(await hermesGet(`/v2/updates/price/${timestamp}?ids[]=${feedId}&parsed=true`), feedId);
}

/** Sign a price the way AntePriceRelay expects and return the update bytes. */
async function signPrice(relayWallet, relayAddress, chainId, p) {
  const h = ethers.keccak256(
    coder.encode(
      ["address", "uint256", "bytes32", "int64", "uint64", "int32", "uint64"],
      [relayAddress, chainId, p.id, p.price, p.conf, p.expo, p.publishTime]
    )
  );
  const sig = await relayWallet.signMessage(ethers.getBytes(h));
  return coder.encode(["bytes32", "int64", "uint64", "int32", "uint64", "bytes"], [p.id, p.price, p.conf, p.expo, p.publishTime, sig]);
}

function usd(p) {
  return (Number(p.price) * 10 ** p.expo).toFixed(2);
}

module.exports = { ETH_USD, valueScale, latestPrice, priceAt, signPrice, usd };
