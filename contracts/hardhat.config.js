require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });

// Keys come from ../.env. Missing keys are fine for local tests.
const accounts = [process.env.SELLER_PRIVATE_KEY, process.env.BUYER_PRIVATE_KEY].filter(Boolean);

module.exports = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true },
  },
  networks: {
    hederaTestnet: {
      url: process.env.HEDERA_RPC_URL || "https://testnet.hashio.io/api",
      chainId: 296,
      accounts,
    },
  },
};
