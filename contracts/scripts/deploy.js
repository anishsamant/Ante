// Deploy AntePriceRelay + CallMarket.
//   npx hardhat run scripts/deploy.js --network hederaTestnet
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers, network } = hre;

async function main() {
  const relayKey = process.env.RELAY_PRIVATE_KEY;
  if (!relayKey) throw new Error("RELAY_PRIVATE_KEY missing in .env");
  const relaySigner = new ethers.Wallet(relayKey).address;

  const [deployer] = await ethers.getSigners();
  const treasury = process.env.TREASURY_ADDRESS || deployer.address;
  const maxSettleLag = Number(process.env.MAX_SETTLE_LAG || 60); // seconds after expiry a settle price may be
  const revealWindow = Number(process.env.REVEAL_WINDOW || 900); // 15 min to reveal after expiry
  const minThresholdBps = Number(process.env.MIN_THRESHOLD_BPS || 25); // 0.25%
  const feeBps = Number(process.env.FEE_BPS || 300); // 3% on wins

  console.log(`Network:  ${network.name} (chain ${network.config.chainId || "local"})`);
  console.log(`Deployer: ${deployer.address}`);
  console.log(`Relay signer: ${relaySigner}`);

  const relay = await (await ethers.getContractFactory("AntePriceRelay")).deploy(relaySigner, 60);
  await relay.waitForDeployment();
  const relayAddress = await relay.getAddress();
  console.log(`AntePriceRelay: ${relayAddress}`);

  const market = await (await ethers.getContractFactory("CallMarket")).deploy(
    relayAddress, maxSettleLag, revealWindow, minThresholdBps, feeBps, treasury
  );
  await market.waitForDeployment();
  const marketAddress = await market.getAddress();
  console.log(`CallMarket:     ${marketAddress}`);

  const out = {
    network: network.name,
    chainId: Number((await ethers.provider.getNetwork()).chainId),
    deployedAt: new Date().toISOString(),
    relay: { address: relayAddress, signer: relaySigner, abi: (await hre.artifacts.readArtifact("AntePriceRelay")).abi },
    market: {
      address: marketAddress,
      params: { maxSettleLag, revealWindow, minThresholdBps, feeBps, treasury },
      abi: (await hre.artifacts.readArtifact("CallMarket")).abi,
    },
  };
  const file = path.join(__dirname, "..", "..", "shared", `deployment.${network.name}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`Saved ${path.relative(process.cwd(), file)}`);

  if (network.name === "hederaTestnet") {
    console.log(`\nHashScan:\n  https://hashscan.io/testnet/contract/${relayAddress}\n  https://hashscan.io/testnet/contract/${marketAddress}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
