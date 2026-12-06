// One live call end to end: commit (seller) -> buy (buyer) -> wait for expiry -> settle -> payout.
//   npx hardhat run scripts/first-call.js --network hederaTestnet
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");
const { ETH_USD, valueScale, latestPrice, priceAt, signPrice, usd } = require("./lib/relay");

const STATUS = ["None", "Open", "Won", "Lost", "NoReveal"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function chainTime() {
  return BigInt((await ethers.provider.getBlock("latest")).timestamp);
}

async function main() {
  const dep = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "..", "shared", `deployment.${network.name}.json`), "utf8")
  );
  const [seller, buyer] = await ethers.getSigners();
  if (!buyer) throw new Error("BUYER_PRIVATE_KEY missing in .env");
  const relayWallet = new ethers.Wallet(process.env.RELAY_PRIVATE_KEY);
  const market = new ethers.Contract(dep.market.address, dep.market.abi, seller);
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const scale = valueScale(chainId);

  // The call: ETH up at least 0.25% within 2 minutes. Price: 1 HBAR (1e8 tinybars).
  const direction = 1;
  const thresholdBps = 25;
  const price = 100_000_000n;
  const salt = ethers.hexlify(ethers.randomBytes(32));
  const commitHash = await market.commitmentOf(seller.address, ETH_USD, direction, thresholdBps, salt);

  const p0 = await latestPrice();
  console.log(`1. Entry price from Pyth: ETH = $${usd(p0)} (published ${p0.publishTime})`);
  const now = await chainTime();
  const buyDeadline = now + 60n;
  const expiry = now + 120n;
  const entryUpdate = await signPrice(relayWallet, dep.relay.address, chainId, p0);

  let tx = await market.commitCall(ETH_USD, commitHash, price, buyDeadline, expiry, [entryUpdate]);
  await tx.wait();
  const callId = await market.callCount();
  console.log(`2. Seller committed call #${callId} (hidden: UP >= 0.25%), expires in 2 min. tx ${tx.hash}`);

  tx = await market.connect(buyer).buy(callId, { value: price * scale });
  await tx.wait();
  console.log(`3. Buyer paid 1 HBAR into escrow. tx ${tx.hash}`);

  console.log("4. Waiting for expiry...");
  if (network.name === "hardhat" || network.name === "localhost") {
    await ethers.provider.send("evm_increaseTime", [Number(expiry - now) + 5]);
    await ethers.provider.send("evm_mine", []);
  } else {
    while ((await chainTime()) < expiry + 5n) await sleep(5000);
  }

  // Pyth's price at expiry: the first update published at or after the expiry second.
  let p1;
  for (let i = 0; i < 12; i++) {
    p1 = await priceAt(Number(expiry));
    if (p1.publishTime >= expiry) break;
    await sleep(5000);
  }
  const exitUpdate = await signPrice(relayWallet, dep.relay.address, chainId, p1);
  tx = await market.settle(callId, direction, thresholdBps, salt, [exitUpdate]);
  await tx.wait();
  const c = await market.getCall(callId);
  console.log(
    `5. Settled: entry $${usd(p0)} -> exit $${usd(p1)} => ${STATUS[Number(c.status)]}. tx ${tx.hash}`
  );

  if (STATUS[Number(c.status)] === "Won") {
    tx = await market.withdraw();
    await tx.wait();
    console.log(`6. Seller withdrew winnings (minus 3% fee). tx ${tx.hash}`);
  } else {
    tx = await market.connect(buyer).claimRefund(callId);
    await tx.wait();
    console.log(`6. Buyer claimed a full refund. tx ${tx.hash}`);
  }

  const s = await market.stats(seller.address);
  console.log(`Seller record: ${s.wins} wins, ${s.losses} losses, ${s.noReveals} unrevealed`);
  if (network.name === "hederaTestnet") {
    console.log(`HashScan: https://hashscan.io/testnet/contract/${dep.market.address}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
