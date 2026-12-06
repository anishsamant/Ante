// Loads .env and the deployment file, and builds the provider, wallets and contract handles.
const path = require("path");
const fs = require("fs");
require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env") });
const { ethers } = require("ethers");
const { valueScale } = require("./pyth");

const NETWORK = process.env.NETWORK || "hederaTestnet";
const ROOT = path.join(__dirname, "..", "..");
const dep = JSON.parse(fs.readFileSync(path.join(ROOT, "shared", `deployment.${NETWORK}.json`), "utf8"));

const rpcUrl = NETWORK === "hederaTestnet" ? process.env.HEDERA_RPC_URL || "https://testnet.hashio.io/api" : process.env.LOCAL_RPC_URL || "http://127.0.0.1:8545";
const provider = new ethers.JsonRpcProvider(rpcUrl, dep.chainId, { staticNetwork: true, cacheTimeout: -1 });

function wallet(envName) {
  const key = process.env[envName];
  if (!key) throw new Error(`${envName} missing in .env`);
  return new ethers.Wallet(key, provider);
}

function market(signerOrProvider = provider) {
  return new ethers.Contract(dep.market.address, dep.market.abi, signerOrProvider);
}

async function chainTime() {
  return BigInt((await provider.getBlock("latest")).timestamp);
}

const STATUS = ["None", "Open", "Won", "Lost", "NoReveal"];

module.exports = {
  ethers,
  NETWORK,
  ROOT,
  dep,
  provider,
  wallet,
  market,
  chainTime,
  scale: valueScale(dep.chainId),
  STATUS,
  stateDir: path.join(__dirname, "..", ".state"),
};
