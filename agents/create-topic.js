// Create the public HCS topic that serves as Ante's call feed.
//   node create-topic.js
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { TopicCreateTransaction } = require("@hashgraph/sdk");
const { client } = require("./lib/hcs");

async function main() {
  const c = client("SELLER_ACCOUNT_ID", "SELLER_PRIVATE_KEY");
  const tx = await new TopicCreateTransaction().setTopicMemo("Ante call feed v1").execute(c);
  const { topicId } = await tx.getReceipt(c);
  console.log(`Created topic: ${topicId}`);
  console.log(`Add to .env:   HCS_TOPIC_ID=${topicId}`);
  console.log(`HashScan:      https://hashscan.io/testnet/topic/${topicId}`);
  c.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
