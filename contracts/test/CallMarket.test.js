const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const FEED = ethers.id("ETH/USD");
const EXPO = -8;
const FEE = 1n; // mock Pyth fee per update
const PRICE = ethers.parseEther("1");
const SETTLE_LAG = 60n;
const REVEAL_WINDOW = 3600n;
const MIN_BPS = 25;
const FEE_BPS = 300n; // 3% on winning calls

describe("CallMarket", () => {
  let pyth, market, seller, buyer1, buyer2, stranger, treasury;

  async function update(price, publishTime) {
    return pyth.createPriceFeedUpdateData(FEED, price, 1, EXPO, price, 1, publishTime, publishTime - 1n);
  }

  async function commit({ direction = 1, bps = 100, salt = ethers.id("salt"), entry = 3000_00000000n } = {}) {
    const now = BigInt(await time.latest());
    const hash = await market.commitmentOf(seller.address, FEED, direction, bps, salt);
    const upd = await update(entry, now);
    const buyDeadline = now + 300n;
    const expiry = now + 900n;
    await market.connect(seller).commitCall(FEED, hash, PRICE, buyDeadline, expiry, [upd], { value: FEE });
    const id = await market.callCount();
    return { id, direction, bps, salt, entry, buyDeadline, expiry };
  }

  async function settleAt(c, exitPrice, { offset = 5n, who = seller, reveal } = {}) {
    await time.increaseTo(c.expiry + offset);
    const upd = await update(exitPrice, c.expiry + offset);
    const r = reveal || c;
    return market.connect(who).settle(c.id, r.direction, r.bps, r.salt, [upd], { value: FEE });
  }

  beforeEach(async () => {
    [seller, buyer1, buyer2, stranger, treasury] = await ethers.getSigners();
    pyth = await (await ethers.getContractFactory("MockPyth")).deploy(60, FEE);
    market = await (await ethers.getContractFactory("CallMarket")).deploy(
      await pyth.getAddress(),
      SETTLE_LAG,
      REVEAL_WINDOW,
      MIN_BPS,
      FEE_BPS,
      treasury.address
    );
  });

  it("records the Pyth entry price at commit and refunds excess fee", async () => {
    const before = await ethers.provider.getBalance(market.getAddress());
    const now = BigInt(await time.latest());
    const hash = await market.commitmentOf(seller.address, FEED, 1, 100, ethers.id("s"));
    const upd = await update(3000_00000000n, now);
    await market.connect(seller).commitCall(FEED, hash, PRICE, now + 300n, now + 900n, [upd], { value: 1000n });
    const c = await market.getCall(1);
    expect(c.entryPrice).to.equal(3000_00000000n);
    expect(c.expo).to.equal(EXPO);
    expect(c.status).to.equal(1);
    expect(await ethers.provider.getBalance(market.getAddress())).to.equal(before); // fee went to pyth, rest refunded
  });

  it("pays the seller when an UP call is right", async () => {
    const c = await commit({ direction: 1, bps: 100 });
    await market.connect(buyer1).buy(c.id, { value: PRICE });
    await market.connect(buyer2).buy(c.id, { value: PRICE });
    await expect(settleAt(c, 3030_00000000n)) // exactly +1%
      .to.emit(market, "CallSettled")
      .withArgs(c.id, seller.address, true, 1, 100, c.entry, 3030_00000000n, PRICE * 2n);
    const fee = (PRICE * 2n * FEE_BPS) / 10_000n;
    expect(await market.withdrawable(seller.address)).to.equal(PRICE * 2n - fee);
    expect(await market.withdrawable(treasury.address)).to.equal(fee);
    await expect(market.connect(seller).withdraw()).to.changeEtherBalance(seller, PRICE * 2n - fee);
    await expect(market.connect(treasury).withdraw()).to.changeEtherBalance(treasury, fee);
    await expect(market.connect(buyer1).claimRefund(c.id)).to.be.revertedWithCustomError(market, "NothingToClaim");
    expect(await market.hitRateBps(seller.address)).to.equal(10_000n);
  });

  it("refunds every buyer when the call is wrong", async () => {
    const c = await commit({ direction: 1, bps: 100 });
    await market.connect(buyer1).buy(c.id, { value: PRICE });
    await market.connect(buyer2).buy(c.id, { value: PRICE });
    await settleAt(c, 3029_99999999n); // just short of +1%
    expect((await market.getCall(c.id)).status).to.equal(3); // Lost
    await expect(market.connect(buyer1).claimRefund(c.id)).to.changeEtherBalance(buyer1, PRICE);
    await expect(market.connect(buyer2).claimRefund(c.id)).to.changeEtherBalance(buyer2, PRICE);
    await expect(market.connect(buyer1).claimRefund(c.id)).to.be.revertedWithCustomError(market, "NothingToClaim");
    await expect(market.connect(seller).withdraw()).to.be.revertedWithCustomError(market, "NothingToClaim");
    expect((await market.stats(seller.address)).losses).to.equal(1);
  });

  it("handles DOWN calls", async () => {
    const c = await commit({ direction: -1, bps: 50 });
    await market.connect(buyer1).buy(c.id, { value: PRICE });
    await settleAt(c, 2985_00000000n); // -0.5%
    expect((await market.getCall(c.id)).status).to.equal(2); // Won
  });

  it("rejects a reveal that doesn't match the commitment", async () => {
    const c = await commit({ direction: 1, bps: 100 });
    await expect(settleAt(c, 3100_00000000n, { reveal: { ...c, direction: -1 } })).to.be.revertedWithCustomError(
      market,
      "BadReveal"
    );
    await expect(settleAt(c, 3100_00000000n, { offset: 30n, reveal: { ...c, bps: 10 } })).to.be.revertedWithCustomError(
      market,
      "BadReveal"
    );
  });

  it("only accepts a settlement price published inside [expiry, expiry + lag]", async () => {
    const c = await commit();
    await time.increaseTo(c.expiry + 10n);
    const early = await update(3100_00000000n, c.expiry - 1n); // cherry-picked pre-expiry price
    await expect(
      market.connect(seller).settle(c.id, c.direction, c.bps, c.salt, [early], { value: FEE })
    ).to.be.revertedWithCustomError(pyth, "PriceFeedNotFoundWithinRange");
    const late = await update(3100_00000000n, c.expiry + SETTLE_LAG + 1n);
    await time.increaseTo(c.expiry + SETTLE_LAG + 2n);
    await expect(
      market.connect(seller).settle(c.id, c.direction, c.bps, c.salt, [late], { value: FEE })
    ).to.be.revertedWithCustomError(pyth, "PriceFeedNotFoundWithinRange");
  });

  it("can't settle before expiry", async () => {
    const c = await commit();
    const upd = await update(3100_00000000n, BigInt(await time.latest()));
    await expect(
      market.connect(seller).settle(c.id, c.direction, c.bps, c.salt, [upd], { value: FEE })
    ).to.be.revertedWithCustomError(market, "TooEarly");
  });

  it("lets a buyer settle with the delivered preimage", async () => {
    const c = await commit({ direction: 1, bps: 100 });
    await market.connect(buyer1).buy(c.id, { value: PRICE });
    await settleAt(c, 2900_00000000n, { who: buyer1 });
    await expect(market.connect(buyer1).claimRefund(c.id)).to.changeEtherBalance(buyer1, PRICE);
  });

  it("refunds buyers and counts against the seller if it never reveals", async () => {
    const c = await commit();
    await market.connect(buyer1).buy(c.id, { value: PRICE });
    await time.increaseTo(c.expiry + REVEAL_WINDOW - 5n);
    await expect(market.connect(stranger).closeUnrevealed(c.id)).to.be.revertedWithCustomError(market, "TooEarly");
    await time.increaseTo(c.expiry + REVEAL_WINDOW + 1n);
    await expect(settleAt(c, 3100_00000000n, { offset: REVEAL_WINDOW + 2n })).to.be.revertedWithCustomError(
      market,
      "TooLate"
    );
    await market.connect(stranger).closeUnrevealed(c.id);
    await expect(market.connect(buyer1).claimRefund(c.id)).to.changeEtherBalance(buyer1, PRICE);
    expect((await market.stats(seller.address)).noReveals).to.equal(1);
    expect(await market.hitRateBps(seller.address)).to.equal(0);
  });

  it("enforces buy rules", async () => {
    const c = await commit();
    await expect(market.connect(seller).buy(c.id, { value: PRICE })).to.be.revertedWithCustomError(
      market,
      "SellerCannotBuy"
    );
    await expect(market.connect(buyer1).buy(c.id, { value: PRICE - 1n })).to.be.revertedWithCustomError(
      market,
      "WrongPayment"
    );
    await market.connect(buyer1).buy(c.id, { value: PRICE });
    await expect(market.connect(buyer1).buy(c.id, { value: PRICE })).to.be.revertedWithCustomError(
      market,
      "AlreadyBought"
    );
    await time.increaseTo(c.buyDeadline + 1n);
    await expect(market.connect(buyer2).buy(c.id, { value: PRICE })).to.be.revertedWithCustomError(
      market,
      "BuyClosed"
    );
  });

  it("buyFor routes refunds to the buyer, not the forwarder", async () => {
    const c = await commit();
    await market.connect(stranger).buyFor(c.id, buyer1.address, { value: PRICE });
    await settleAt(c, 2000_00000000n);
    await expect(market.connect(stranger).claimRefund(c.id)).to.be.revertedWithCustomError(market, "NothingToClaim");
    await expect(market.connect(buyer1).claimRefund(c.id)).to.changeEtherBalance(buyer1, PRICE);
  });

  it("computes hit rate across outcomes", async () => {
    const a = await commit({ salt: ethers.id("a") });
    await settleAt(a, 3100_00000000n); // win
    const b = await commit({ salt: ethers.id("b") });
    await settleAt(b, 3000_00000000n); // loss
    const c = await commit({ salt: ethers.id("c") });
    await settleAt(c, 3100_00000000n); // win
    expect(await market.hitRateBps(seller.address)).to.equal(6666n);
  });

  it("settles a call below the minimum threshold as a loss, even if the move happened", async () => {
    const c = await commit({ direction: 1, bps: 10 }); // 0.10% < 0.25% minimum
    await market.connect(buyer1).buy(c.id, { value: PRICE });
    await settleAt(c, 3100_00000000n); // +3.3%, would have won
    expect((await market.getCall(c.id)).status).to.equal(3); // Lost
    await expect(market.connect(buyer1).claimRefund(c.id)).to.changeEtherBalance(buyer1, PRICE);
  });

  it("takes no fee when a call loses", async () => {
    const c = await commit();
    await market.connect(buyer1).buy(c.id, { value: PRICE });
    await settleAt(c, 2900_00000000n);
    expect(await market.withdrawable(treasury.address)).to.equal(0);
  });

  it("rejects a fee above 10%", async () => {
    const F = await ethers.getContractFactory("CallMarket");
    await expect(
      F.deploy(await pyth.getAddress(), SETTLE_LAG, REVEAL_WINDOW, MIN_BPS, 1001, treasury.address)
    ).to.be.revertedWithCustomError(market, "InvalidParams");
  });
});
