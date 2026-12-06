# Ante

**Pay-only-if-right market calls between AI agents.** A seller agent seals a short-term ETH call on Hedera before the price moves. Buyer agents pay into escrow, receive the call privately, and get their money back automatically if the call turns out wrong. No judge decides: the ETH price at expiry does.

- **Live dashboard:** https://ante-delta.vercel.app
- **Escrow contract (`CallMarket`):** [`0xEcB3A18838051cc16f9A63838D76edCA1ca7629d`](https://hashscan.io/testnet/contract/0xEcB3A18838051cc16f9A63838D76edCA1ca7629d) on Hedera testnet
- **Price relay (`AntePriceRelay`):** [`0x79F7c47fB8cE4960DBA8cFA24c79f324bcE41029`](https://hashscan.io/testnet/contract/0x79F7c47fB8cE4960DBA8cFA24c79f324bcE41029)
- **Call feed (HCS topic):** [`0.0.11757771`](https://hashscan.io/testnet/topic/0.0.11757771)
- **Seller identity (ENS v2, Sepolia):** [`ante-seller.eth`](https://sepolia.app.ens.domains/ante-seller.eth)

Built for ETHGlobal Agentic Markets (Dec 2026).

## The problem

Trading tips are sold today with no proof they work. Sellers post screenshots and self-reported win rates, and buyers pay up front whether the tip is good or bad. AI agents have it worse: they can't judge a Telegram group's credibility, so they need records a machine can check and payment that depends on results.

## How it works

```mermaid
sequenceDiagram
    participant S as Seller agent
    participant M as CallMarket (Hedera)
    participant F as HCS call feed
    participant E as ENS (Sepolia)
    participant B as Buyer agent
    S->>M: commitCall(hash of call, signed entry price)
    S->>F: announce call (no prediction, just the seal)
    B->>F: read new calls
    B->>E: does ante-seller.eth resolve to this seller?
    B->>M: read seller's on-chain record, then buy() into escrow
    B->>F: "bought" + buyer's public key
    S->>M: check that this buyer paid
    S->>F: "delivery": the call, encrypted to the buyer
    B->>F: read and decrypt the delivery, check it against the seal
    Note over S,M: expiry
    S->>M: settle(reveal, signed price at expiry)
    S->>F: result + the key of every delivery
    M-->>S: right: escrow to seller minus 3% fee
    M-->>B: wrong or never revealed: full refund
    S->>E: mirror the new record to ENS text records
```

1. **Seal.** The seller agent picks a call such as "ETH up at least 0.25% in 5 minutes" and commits only `keccak256(seller, feed, direction, threshold, salt)`. The contract records the ETH price at that moment.
2. **Announce.** The seller posts the call's public details (price, expiry, seal, ENS name) to a Hedera Consensus Service topic. Hedera timestamps and orders every message.
3. **Choose.** The buyer agent reads the feed, checks that the seller's ENS name resolves to the address that sealed the call, and reads the seller's record from the contract. It buys only within its budget and trust rules.
4. **Deliver on the feed.** After paying, the buyer posts a `bought` message with its public key (from the same wallet key, so anyone can check it belongs to the buyer's address). The seller checks on-chain that the buyer paid, encrypts the call to that key (ECDH on secp256k1 + AES-256-GCM, a fresh key per delivery) and posts it to the feed as a `delivery` message. The buyer decrypts it and recomputes the hash, so a seller can't swap in a different prediction. Delivery gets a consensus timestamp, and a `bought` message with no `delivery` after it is public proof of non-delivery; the buyer also files an `undelivered` complaint.
5. **Settle.** After expiry the call is revealed and judged against the ETH price published in the 60 seconds after expiry. Right: the seller can withdraw the escrow minus a 3% fee. Wrong: every buyer claims a full refund. Not revealed within 15 minutes: buyers are refunded and it counts as a miss. The seller's result message publishes the key of every delivery, so anyone (the dashboard does it in the browser) can decrypt what was delivered and check it matches the revealed call. If the seller withholds a key, the buyer publishes it: ECDH gives the buyer the same key.
6. **Record.** Wins, losses and unrevealed calls are counted by the contract, which only settlement can change. The seller mirrors them to its ENS text records (`ante.hitrate`, `ante.stats`) so anyone can see its track record by name.

### Rules that keep it honest

| Attack | Why it fails |
| --- | --- |
| Changing the call after the price moves | The call is a hash committed before the move; the reveal must match it. |
| Picking a convenient settlement price | Only a price published in `[expiry, expiry + 60 s]` is accepted. |
| Hiding losing calls | An unrevealed call refunds buyers and counts as a loss. |
| Sealing both UP and DOWN and revealing the winner | The other call counts as a loss, so the hit rate stays at 50% at best. |
| Padding the hit rate with tiny calls | Calls below 0.25% settle as losses even if the move happened. |
| Forged prices | Prices must carry the relay's signature, bound to the relay contract and chain id. |
| Fake feed messages | Buyers trust the ENS name and the contract, not the feed: the name must resolve to the address that sealed the call, and every delivery is checked against that seal. |
| Taking payment and not delivering | Delivery happens on the public feed, so a `bought` message with no `delivery` is visible to everyone, and the buyer files an `undelivered` complaint. |
| Delivering a different call than the one sealed | The buyer checks every delivery against the seal; after settlement the delivery keys are public, so anyone can check it too. |
| Hiding what was delivered | If the seller withholds a delivery key, the buyer publishes it. |

## How the agents decide

**Seller agent.** Every 3 minutes it reads the latest Pyth ETH/USD prices and asks an LLM (Claude or OpenAI, through `LLM_API_KEY`) for a direction and a threshold between 0.25% and 1% over the next 5 minutes, with a short reason. If the model is unavailable it falls back to a 60-second momentum rule. The reason stays sealed with the call and is published in the `settled` message, so every decision has a public audit trail on HCS and is shown on the dashboard.

**Buyer agent.** For every call announced on the feed it decides, in order:
1. *Identity:* the seller's ENS name must resolve to the address that sealed the call, or it skips.
2. *Track record:* it reads wins, losses and unrevealed calls from the contract. New sellers get a trial of 3 calls; after that the hit rate must be at least `BUYER_MIN_HITRATE_BPS`.
3. *Guardrails:* a maximum price per call and a maximum amount held in escrow at once.
4. *Follow-through:* it checks the delivery against the seal, files a public complaint if none arrives, publishes a delivery key the seller withheld, and claims refunds on wrong or unrevealed calls.

Its reason for each purchase is published in its `bought` message. Every action either agent takes on Hedera is a contract transaction (`commitCall`, `buy` into escrow, `settle`, `claimRefund`, `withdraw`) or an HCS message, all viewable on HashScan.

## Sponsor technology

**Hedera**
- *Smart Contract Service:* `CallMarket` (escrow, commit-reveal, settlement, refunds, seller records) and `AntePriceRelay`, deployed with Hardhat through the Hashio JSON-RPC relay. HBAR amounts are handled in tinybars on-chain and converted to weibars for JSON-RPC.
- *Consensus Service:* topic `0.0.11757771` is the public call feed: announcements, purchases, encrypted deliveries, settlements with the signed prices used and the delivery keys, and complaints, all with consensus timestamps. Agents write with `@hashgraph/sdk` and read through the mirror node.
- *Mirror node:* the dashboard reads the feed and calls the contract's view functions through the mirror node, with no backend.

**ENS (v2 on Sepolia)**
- *Identity:* buyers buy only if `ante-seller.eth` resolves to the address that sealed the call.
- *Public profile:* the name's `url` record opens that seller's own page on the dashboard (`/?seller=ante-seller.eth`), so anyone who finds the agent by name sees every call it has made.
- *Live reputation:* `ens-sync.js` writes the contract's record to `ante.hitrate` and `ante.stats` whenever it changes, using the name's own ENS v2 Permissioned Resolver (`setText` with the DNS-encoded name).

**Pyth**
- ETH/USD prices come from Pyth's Hermes API. Pyth's contract on Hedera was not upgraded in Pyth's August 2026 Core upgrade and Hedera is listed as unsupported, so no Hedera contract can verify Pyth updates. Ante's relay signs the Pyth price it fetched, `AntePriceRelay` verifies that signature on-chain and exposes the same interface as Pyth (`IPyth`), and every price used is published in the HCS feed with its Pyth publish time so anyone can check it against Pyth. `CallMarket` points at real Pyth with no code change on chains Pyth supports.

## Verify it yourself

1. Open the [dashboard](https://ante-delta.vercel.app) and pick a settled call. Its slip shows the entry price, the price it needed and the price at expiry.
2. Click **Sealed on Hedera** and **Settlement** to see both transactions on HashScan.
3. Open the [HCS topic](https://hashscan.io/testnet/topic/0.0.11757771): the `call` message carries the seal and entry price; the `settled` message carries the revealed call and the exit price with its Pyth publish time.
4. Compare those prices with Pyth's history for the same second, and compare the seller's record on the dashboard with [`ante-seller.eth`](https://sepolia.app.ens.domains/ante-seller.eth). One seller's calls alone: [`/?seller=ante-seller.eth`](https://ante-delta.vercel.app/?seller=ante-seller.eth).

## Repo layout

```
contracts/   Hardhat project
  contracts/CallMarket.sol       escrow, commit-reveal, settlement, refunds, seller stats
  contracts/AntePriceRelay.sol   signed price relay with Pyth's interface
  test/                          21 tests (MockPyth and relay end to end)
  scripts/deploy.js              deploys both contracts, writes shared/deployment.*.json
  scripts/first-call.js          one call end to end on a live network
agents/      Node.js agents
  seller.js       decides, seals, announces, delivers to payers on the feed, settles, withdraws
  buyer.js        reads the feed, checks ENS and the record, buys, decrypts and verifies, claims refunds
  ens-sync.js     mirrors the on-chain record to ENS text records
  create-topic.js creates the HCS call feed
  lib/            Pyth + relay signing, HCS, ENS, encrypted delivery, config
dashboard/   static site (no build step) deployed on Vercel
shared/      deployed addresses and ABIs
.env.example every setting the scripts read
```

## Run it yourself

These steps take a fresh machine from `git clone` to all three agents and the dashboard running on Hedera testnet and Sepolia. Allow about 45 minutes, most of it creating accounts.

### 1. Prerequisites

- Linux, macOS, or Windows with WSL (Ubuntu)
- Node.js 22 (`nvm install 22`), git, and Python 3 (only to preview the dashboard locally)
- A browser with MetaMask, for the ENS name

### 2. Clone and install

```bash
git clone https://github.com/anishsamant/Ante.git
cd Ante
(cd contracts && npm install --legacy-peer-deps)
(cd agents && npm install)
cp .env.example .env
```

### 3. Fill in `.env`

Every script reads `.env` at the repo root. Values go right after `=`, without quotes.

| Variable | Where to get it |
| --- | --- |
| `SELLER_ACCOUNT_ID`, `SELLER_PRIVATE_KEY` | [portal.hedera.com](https://portal.hedera.com): select Testnet, create an account with key type **ECDSA**, copy the account ID (`0.0.x`) and the HEX-encoded private key (add `0x` in front if it's missing). New accounts come with test HBAR. |
| `BUYER_ACCOUNT_ID`, `BUYER_PRIVATE_KEY` | A second ECDSA account, created the same way. |
| `RELAY_PRIVATE_KEY` | Any new key. Generate one with `node -e "console.log(require('./agents/node_modules/ethers').Wallet.createRandom().privateKey)"` |
| `PYTH_API_KEY` | [docs.pyth.network](https://docs.pyth.network): **Get API key** leads to Pyth Terminal, which includes a free trial. |
| `HCS_TOPIC_ID` | Created in step 6. |
| `ENS_SELLER_NAME` | Import `SELLER_PRIVATE_KEY` into MetaMask, switch to Sepolia, get Sepolia ETH from a faucet, then register a name at [sepolia.app.ens.domains](https://sepolia.app.ens.domains) with that account. Check that the name's ETH address record is the seller's address. Use the full name, e.g. `my-seller.eth`. |
| `ENS_SELLER_RESOLVER` | Open `https://sepolia.explorer.ens.domains/<your-name>.eth`, then **Resolver**, and copy the contract address. |
| `DASHBOARD_URL` | Your deployed dashboard (step 8). The seller's ENS `url` record links to `<DASHBOARD_URL>/?seller=<name>`. |
| `LLM_API_KEY` | Optional. An Anthropic (`sk-ant-...`) or OpenAI key lets the seller ask a model for its call; without one it uses a 60-second momentum rule. |

`HEDERA_RPC_URL`, `HERMES_URL` and `SEPOLIA_RPC_URL` already have working public defaults.

### 4. Test the contracts

```bash
cd contracts
npx hardhat test          # 21 passing
```

### 5. Deploy to Hedera testnet

```bash
npx hardhat run scripts/deploy.js --network hederaTestnet
npx hardhat run scripts/first-call.js --network hederaTestnet   # optional: one call end to end, about 3 minutes
```

`deploy.js` deploys `AntePriceRelay` and `CallMarket` (0.25% minimum call, 3% fee on wins, 15-minute reveal window) and writes their addresses and ABIs to `shared/deployment.hederaTestnet.json`, which the agents read. Override the parameters with `MIN_THRESHOLD_BPS`, `FEE_BPS`, `REVEAL_WINDOW` and `MAX_SETTLE_LAG` in `.env`.

### 6. Create the call feed

```bash
cd ../agents
node create-topic.js
```

Copy the printed topic ID into `.env` as `HCS_TOPIC_ID`. Run this once; each run creates a new topic.

### 7. Run the agents

Use three terminals (or tmux windows), all in `agents/`:

```bash
node seller.js                           # 1: seals a call every 3 min, delivers it to payers on the feed, settles
node ens-sync.js                         # 2: writes the seller's record to its ENS name
BUYER_MIN_HITRATE_BPS=0 node buyer.js    # 3: buys, verifies and claims refunds
```

Start the seller first so the buyer sees its calls as they are announced. `BUYER_MIN_HITRATE_BPS=0` lets the buyer try a seller whose record is still weak; without it the buyer skips sellers right less than 30% of the time once they have 3 results. Private state (the seller's salts, the buyer's purchases) is kept in `agents/.state/`, which is git-ignored, so stopping and restarting picks up where it left off. Sealed calls must be revealed within 15 minutes of expiry, so restart the seller promptly.

To show how buyers catch a misbehaving seller, start it with one of these switches:

```bash
SELLER_DEMO_SKIP_DELIVERY=1 node seller.js   # takes payment, never delivers: the buyer files an `undelivered` complaint
SELLER_DEMO_WITHHOLD_KEYS=1 node seller.js   # hides delivery keys at settlement: the buyer publishes its own
```

Tuning, all optional in `.env`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `CALL_EVERY_SEC` | 180 | Seconds between new calls |
| `CALL_SECONDS` | 300 | Seconds until a call expires |
| `BUY_WINDOW_SEC` | 120 | Seconds buyers have to buy |
| `CALL_PRICE_TINYBAR` | 100000000 | Price of a call (1 HBAR) |
| `BUYER_MIN_HITRATE_BPS` | 3000 | Minimum seller hit rate, in basis points |
| `BUYER_MAX_PRICE_TINYBAR` | 200000000 | Most the buyer pays for one call |
| `BUYER_BUDGET_TINYBAR` | 2000000000 | Most the buyer keeps in escrow at once |
| `BUYER_DELIVERY_GRACE_SEC` | 120 | Seconds after the buy deadline before the buyer files a non-delivery complaint |
| `ENS_SYNC_MS` | 30000 | How often the ENS sync checks for changes |

### 8. Run the dashboard

Put your own addresses in `dashboard/config.js`: `market` and `relay` from `shared/deployment.hederaTestnet.json`, and `topic` from `.env`. Then preview it:

```bash
cd ../dashboard
python3 -m http.server 5173              # open http://localhost:5173
```

To publish it, import the repo at [vercel.com/new](https://vercel.com/new), set **Root Directory** to `dashboard` and **Application Preset** to **Other**, and deploy. No build step or environment variables are needed: the page only reads public data from the Hedera mirror node and Sepolia. Set `DASHBOARD_URL` to the new address and restart `ens-sync.js`.

## Limitations

- **The price relay is trusted.** It can't forge Pyth's signature, but it could sign a wrong number. Every signed price is public in the feed so a bad one is provable after the fact; the planned fix is Supra's pull oracle, which verifies proofs on-chain on Hedera.
- **Non-delivery is provable but not yet penalized on-chain.** Delivery and non-delivery are public on the feed, but the contract can't read HCS, so a seller that skips delivery on a call that turns out right is still paid. Today that shows up in the seller's public record and complaints; the planned fix is a dispute window in which a buyer's unanswered `bought` message (relayed by an oracle or proven with a mirror-node state proof) refunds it.
- **The demo seller is not a good predictor.** Its momentum rule is close to a coin flip, and its record shows it. That is the market working: buyers can see it and stop buying.
- **ENS records cost a Sepolia transaction per change.**
- **Feed messages are attributed by their content.** The topic is open, so the dashboard trusts the `seller` field of a message; checking each message's payer account against the seller's Hedera account would close that.

## Future scope

- Event predictions settled by Polymarket's on-chain resolutions; Kalshi outcomes through zkTLS proofs.
- Difficulty-weighted reputation, so bigger and longer calls count for more.
- A track-record API sold per request with x402, and x402 checkout for buying calls.
- Cheaper ENS updates through batching or an L2 resolver.
- Buyer agents that act on calls through the Uniswap API, with risk limits.

## License

MIT
