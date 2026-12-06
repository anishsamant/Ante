// Encrypted delivery of a call on the public HCS feed.
// ECDH on secp256k1 (the buyer's existing wallet key) -> SHA-256 -> AES-256-GCM.
// Each delivery uses a fresh ephemeral key, so its AES key can be published after settlement
// to let anyone check what was delivered, without exposing anything about the buyer's key.
const crypto = require("crypto");
const { ethers } = require("ethers");

/** Encrypt `payload` (an object) to a buyer's public key. Returns the message fields and the AES key (keep it secret until settlement). */
function encryptFor(buyerPublicKey, payload) {
  const ephemeral = ethers.Wallet.createRandom();
  const shared = ephemeral.signingKey.computeSharedSecret(buyerPublicKey);
  const key = crypto.createHash("sha256").update(ethers.getBytes(shared)).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return {
    message: { epk: ephemeral.signingKey.compressedPublicKey, iv: iv.toString("base64"), ct: ct.toString("base64") },
    key: "0x" + key.toString("hex"),
  };
}

/** Decrypt with the AES key directly (used by anyone after the seller publishes it). */
function decryptWithKey(keyHex, { iv, ct }) {
  const raw = Buffer.from(ct, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(keyHex.replace(/^0x/, ""), "hex"), Buffer.from(iv, "base64"));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString("utf8"));
}

/** The AES key of a delivery, as the buyer computes it (ECDH with its own wallet key). */
function buyerKey(signingKey, msg) {
  const shared = signingKey.computeSharedSecret(msg.epk);
  return "0x" + crypto.createHash("sha256").update(ethers.getBytes(shared)).digest("hex");
}

/** Decrypt as the buyer, with its wallet's signing key. */
function decryptAsBuyer(signingKey, msg) {
  return decryptWithKey(buyerKey(signingKey, msg), msg);
}

/** True if `publicKey` belongs to `address`. */
function keyMatches(publicKey, address) {
  try {
    return ethers.computeAddress(publicKey).toLowerCase() === address.toLowerCase();
  } catch {
    return false;
  }
}

module.exports = { encryptFor, decryptWithKey, decryptAsBuyer, buyerKey, keyMatches };
