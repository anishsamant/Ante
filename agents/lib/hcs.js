// Hedera Consensus Service: publish JSON messages to the call feed and read them back.
const fs = require("fs");
const path = require("path");
const { Client, AccountId, PrivateKey, TopicMessageSubmitTransaction } = require("@hashgraph/sdk");

const MIRROR = process.env.MIRROR_URL || "https://testnet.mirrornode.hedera.com";
const MOCK_FILE = path.join(__dirname, "..", ".state", "mock-hcs.jsonl");

function client(accountIdEnv, keyEnv) {
  const id = process.env[accountIdEnv];
  const key = process.env[keyEnv];
  if (!id || !key) throw new Error(`${accountIdEnv} / ${keyEnv} missing in .env`);
  return Client.forTestnet().setOperator(AccountId.fromString(id), PrivateKey.fromStringECDSA(key.replace(/^0x/, "")));
}

/** Publish an object to the topic. Returns the topic sequence number. */
async function publish(hcsClient, topicId, obj) {
  const message = JSON.stringify({ v: 1, ...obj });
  if (process.env.MOCK_HCS) {
    fs.mkdirSync(path.dirname(MOCK_FILE), { recursive: true });
    const seq = fs.existsSync(MOCK_FILE) ? fs.readFileSync(MOCK_FILE, "utf8").trim().split("\n").filter(Boolean).length + 1 : 1;
    fs.appendFileSync(MOCK_FILE, JSON.stringify({ sequence_number: seq, consensus_timestamp: `${Date.now() / 1000}`, message }) + "\n");
    return seq;
  }
  const tx = await new TopicMessageSubmitTransaction({ topicId, message }).execute(hcsClient);
  const receipt = await tx.getReceipt(hcsClient);
  return Number(receipt.topicSequenceNumber);
}

/** Read messages after `afterSeq` from the mirror node. Returns [{seq, timestamp, data}]. */
async function readSince(topicId, afterSeq = 0) {
  let rows;
  if (process.env.MOCK_HCS) {
    rows = fs.existsSync(MOCK_FILE) ? fs.readFileSync(MOCK_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    rows = rows.filter((r) => r.sequence_number > afterSeq).map((r) => ({ ...r, message: Buffer.from(r.message).toString("base64") }));
  } else {
    const res = await fetch(`${MIRROR}/api/v1/topics/${topicId}/messages?${afterSeq > 0 ? `sequencenumber=gt:${afterSeq}&` : ""}limit=100&order=asc`);
    if (!res.ok) throw new Error(`mirror node ${res.status}`);
    rows = (await res.json()).messages || [];
  }
  return rows.map((r) => {
    let data = null;
    try {
      data = JSON.parse(Buffer.from(r.message, "base64").toString("utf8"));
    } catch {}
    return { seq: Number(r.sequence_number), timestamp: r.consensus_timestamp, data };
  });
}

module.exports = { client, publish, readSince, MIRROR };
