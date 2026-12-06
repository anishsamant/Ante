// ENS on Sepolia (ENS v2): seller identity, discovery and a mirror of its on-chain record.
// ENS v2 gives each name its own Permissioned Resolver; its setters take the DNS-encoded name
// (not the v1 namehash), and the seller key holds the "Set Text" role on it.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const RESOLVER_V2_ABI = [
  "function setText(bytes name, string key, string value)",
  "function multicall(bytes[] data) returns (bytes[])",
];
const DEFAULT_KEYS = ["url", "description", "ante.endpoint", "ante.market", "ante.stats", "ante.hitrate"];
const MOCK_FILE = path.join(__dirname, "..", ".state", "mock-ens.json");

function sepolia() {
  const url = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
  return new ethers.JsonRpcProvider(url, ethers.Network.from("sepolia"), { staticNetwork: true, cacheTimeout: -1 });
}

const mock = () => (fs.existsSync(MOCK_FILE) ? JSON.parse(fs.readFileSync(MOCK_FILE, "utf8")) : {});

/** Read a name's ETH address and text records. Returns null if the name doesn't resolve. */
async function readProfile(name, keys = DEFAULT_KEYS) {
  if (process.env.MOCK_ENS) {
    const m = mock()[name];
    return m ? { name, address: m.address, texts: m.texts || {} } : null;
  }
  const resolver = await sepolia().getResolver(name);
  if (!resolver) return null;
  const address = await resolver.getAddress();
  const texts = {};
  for (const k of keys) texts[k] = (await resolver.getText(k).catch(() => "")) || "";
  return { name, address, texts };
}

/** Write text records with the name's own resolver (ENS_SELLER_RESOLVER). One tx if multicall works, else one per record. */
async function writeTexts(privateKey, name, records) {
  if (process.env.MOCK_ENS) {
    const m = mock();
    m[name] = m[name] || { address: new ethers.Wallet(privateKey).address, texts: {} };
    Object.assign(m[name].texts, records);
    fs.mkdirSync(path.dirname(MOCK_FILE), { recursive: true });
    fs.writeFileSync(MOCK_FILE, JSON.stringify(m, null, 2));
    return ["0xmock"];
  }
  const resolverAddress = process.env.ENS_SELLER_RESOLVER;
  if (!resolverAddress) throw new Error("ENS_SELLER_RESOLVER missing in .env (the name's resolver address from the ENS explorer)");
  const wallet = new ethers.Wallet(privateKey, sepolia());
  const resolver = new ethers.Contract(resolverAddress, RESOLVER_V2_ABI, wallet);
  const dnsName = ethers.dnsEncode(name);
  const calls = Object.entries(records).map(([k, v]) => resolver.interface.encodeFunctionData("setText", [dnsName, k, v]));

  try {
    await resolver.multicall.staticCall(calls);
    const tx = await resolver.multicall(calls);
    await tx.wait();
    return [tx.hash];
  } catch {
    const hashes = [];
    for (const [k, v] of Object.entries(records)) {
      const tx = await resolver.setText(dnsName, k, v);
      await tx.wait();
      hashes.push(tx.hash);
    }
    return hashes;
  }
}

module.exports = { readProfile, writeTexts, sepolia };
