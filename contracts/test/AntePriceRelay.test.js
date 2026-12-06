const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const FEED = ethers.id("ETH/USD");
const EXPO = -8;
const coder = ethers.AbiCoder.defaultAbiCoder();

// Same signing the relay script does off-chain.
async function signedUpdate(relay, wallet, { id = FEED, price, conf = 1000n, expo = EXPO, publishTime }) {
  const { chainId } = await ethers.provider.getNetwork();
  const h = ethers.keccak256(
    coder.encode(
      ["address", "uint256", "bytes32", "int64", "uint64", "int32", "uint64"],
      [await relay.getAddress(), chainId, id, price, conf, expo, publishTime]
    )
  );
  const sig = await wallet.signMessage(ethers.getBytes(h));
  return coder.encode(
    ["bytes32", "int64", "uint64", "int32", "uint64", "bytes"],
    [id, price, conf, expo, publishTime, sig]
  );
}

describe("AntePriceRelay", () => {
  let relay, relayKey, attacker;

  beforeEach(async () => {
    [, attacker] = await ethers.getSigners();
    relayKey = ethers.Wallet.createRandom();
    relay = await (await ethers.getContractFactory("AntePriceRelay")).deploy(relayKey.address, 60);
  });

  it("accepts a price signed by the relay key", async () => {
    const now = BigInt(await time.latest());
    await relay.updatePriceFeeds([await signedUpdate(relay, relayKey, { price: 1389_62000000n, publishTime: now })]);
    const p = await relay.getPriceNoOlderThan(FEED, 60);
    expect(p.price).to.equal(1389_62000000n);
    expect(p.expo).to.equal(EXPO);
  });

  it("rejects a price signed by anyone else", async () => {
    const now = BigInt(await time.latest());
    const fake = await signedUpdate(relay, attacker, { price: 9999_00000000n, publishTime: now });
    await expect(relay.updatePriceFeeds([fake])).to.be.revertedWithCustomError(relay, "InvalidSignature");
  });

  it("rejects a signed price whose numbers were changed", async () => {
    const now = BigInt(await time.latest());
    const good = await signedUpdate(relay, relayKey, { price: 1389_62000000n, publishTime: now });
    const [id, , conf, expo, pt, sig] = coder.decode(["bytes32", "int64", "uint64", "int32", "uint64", "bytes"], good);
    const tampered = coder.encode(
      ["bytes32", "int64", "uint64", "int32", "uint64", "bytes"],
      [id, 2000_00000000n, conf, expo, pt, sig]
    );
    await expect(relay.updatePriceFeeds([tampered])).to.be.revertedWithCustomError(relay, "InvalidSignature");
  });

  it("reports stale prices", async () => {
    const now = BigInt(await time.latest());
    await relay.updatePriceFeeds([await signedUpdate(relay, relayKey, { price: 1n, publishTime: now })]);
    await time.increase(120);
    await expect(relay.getPriceNoOlderThan(FEED, 60)).to.be.revertedWithCustomError(relay, "StalePrice");
  });

  it("parses only prices inside the requested time window", async () => {
    const now = BigInt(await time.latest());
    const upd = await signedUpdate(relay, relayKey, { price: 5n, publishTime: now });
    const feeds = await relay.parsePriceFeedUpdates.staticCall([upd], [FEED], now, now + 60n);
    expect(feeds[0].price.price).to.equal(5n);
    await expect(relay.parsePriceFeedUpdates.staticCall([upd], [FEED], now + 1n, now + 60n)).to.be.revertedWithCustomError(
      relay,
      "PriceFeedNotFoundWithinRange"
    );
  });

  it("works end to end with CallMarket", async () => {
    const [seller, buyer, treasury] = await ethers.getSigners();
    const market = await (await ethers.getContractFactory("CallMarket")).deploy(
      await relay.getAddress(), 60, 3600, 25, 300, treasury.address
    );
    const salt = ethers.id("s");
    const hash = await market.commitmentOf(seller.address, FEED, 1, 100, salt);
    const t0 = BigInt(await time.latest());
    const entry = await signedUpdate(relay, relayKey, { price: 1000_00000000n, publishTime: t0 });
    await market.connect(seller).commitCall(FEED, hash, 1000n, t0 + 300n, t0 + 900n, [entry]);
    await market.connect(buyer).buy(1, { value: 1000n });
    await time.increaseTo(t0 + 905n);
    const exit = await signedUpdate(relay, relayKey, { price: 1011_00000000n, publishTime: t0 + 902n });
    await market.connect(seller).settle(1, 1, 100, salt, [exit]);
    expect((await market.getCall(1)).status).to.equal(2); // Won
    expect(await market.withdrawable(seller.address)).to.equal(970n); // 3% fee
  });
});
