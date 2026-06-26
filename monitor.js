import "dotenv/config";
import { ethers } from "ethers";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MONITOR_ADDRESS = "0xa8C8B0dcA617c2132Ddb1A546802D380F5E1088f";
const BSCSCAN_TX_URL = "https://bscscan.com/tx/";
const STATE_FILE = path.join(__dirname, "state.json");

const TOKENS = [
  {
    address: "0x55d398326f99059fF775485246999027B3197955",
    expectedSymbol: "USDT",
  },
  {
    address: "0x6a54D7252DAf727bfAa3E4b8C02675Cd17D55256",
    expectedSymbol: "QTX",
  },
];

const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");
const MONITOR_TOPIC = ethers.zeroPadValue(MONITOR_ADDRESS, 32);

const ERC20_ABI = [
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    }
  } catch {
    // ignore corrupt state
  }
  return { lastBlock: null, processedKeys: [] };
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Thiếu biến môi trường: ${name}`);
    console.error("Sao chép .env.example thành .env và điền thông tin Telegram.");
    process.exit(1);
  }
  return value;
}

async function sendTelegram(message) {
  const token = requireEnv("TELEGRAM_BOT_TOKEN");
  const chatId = requireEnv("TELEGRAM_CHAT_ID");

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });

  const data = await response.json();
  if (!data.ok) {
    throw new Error(`Telegram API lỗi: ${JSON.stringify(data)}`);
  }
}

function formatAmount(rawValue, decimals) {
  return Number(ethers.formatUnits(rawValue, decimals)).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
}

async function notifyDeposit({ from, to, value, txHash, blockNumber, symbol, decimals }) {
  const amount = formatAmount(value, decimals);
  const message = [
    `💰 <b>${symbol} Deposit mới!</b>`,
    "",
    `📍 Địa chỉ: <code>${MONITOR_ADDRESS}</code>`,
    `💵 Số tiền: <b>${amount} ${symbol}</b>`,
    `👤 Từ: <code>${from}</code>`,
    `📥 Đến: <code>${to}</code>`,
    `🔗 TX: <a href="${BSCSCAN_TX_URL}${txHash}">${txHash.slice(0, 10)}...${txHash.slice(-8)}</a>`,
    `📦 Block: ${blockNumber}`,
    `🕐 Thời gian: ${new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })}`,
  ].join("\n");

  await sendTelegram(message);
  console.log(`[${new Date().toISOString()}] Đã gửi Telegram: +${amount} ${symbol} (${txHash})`);
}

async function loadToken(provider, tokenConfig) {
  const contract = new ethers.Contract(tokenConfig.address, ERC20_ABI, provider);
  const [symbol, decimals] = await Promise.all([contract.symbol(), contract.decimals()]);

  if (tokenConfig.expectedSymbol && symbol !== tokenConfig.expectedSymbol) {
    throw new Error(
      `Token ${tokenConfig.address} có symbol "${symbol}", mong đợi "${tokenConfig.expectedSymbol}"`,
    );
  }

  return { ...tokenConfig, contract, symbol, decimals: Number(decimals) };
}

async function scanBlocks(provider, tokens, state) {
  const currentBlock = await provider.getBlockNumber();
  const fromBlock = state.lastBlock ?? currentBlock;
  const toBlock = currentBlock;

  if (fromBlock > toBlock) return;

  const processed = new Set(state.processedKeys ?? []);

  for (const token of tokens) {
    const logs = await provider.getLogs({
      address: token.address,
      topics: [TRANSFER_TOPIC, null, MONITOR_TOPIC],
      fromBlock,
      toBlock,
    });

    for (const log of logs) {
      const key = `${log.transactionHash}:${token.address.toLowerCase()}`;
      if (processed.has(key)) continue;

      const parsed = token.contract.interface.parseLog({
        topics: log.topics,
        data: log.data,
      });

      const from = parsed.args.from;
      const to = parsed.args.to;
      const value = parsed.args.value;

      if (to.toLowerCase() !== MONITOR_ADDRESS.toLowerCase()) continue;

      await notifyDeposit({
        from,
        to,
        value,
        txHash: log.transactionHash,
        blockNumber: log.blockNumber,
        symbol: token.symbol,
        decimals: token.decimals,
      });

      processed.add(key);
    }
  }

  state.lastBlock = toBlock + 1;
  state.processedKeys = [...processed].slice(-1000);
  saveState(state);
}

async function main() {
  requireEnv("TELEGRAM_BOT_TOKEN");
  requireEnv("TELEGRAM_CHAT_ID");

  const rpcUrl = process.env.BSC_RPC_URL?.trim() || "https://bsc-dataseed.binance.org";
  const pollSeconds = Number(process.env.POLL_INTERVAL_SECONDS || 15);

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const tokens = await Promise.all(TOKENS.map((token) => loadToken(provider, token)));
  const network = await provider.getNetwork();

  if (Number(network.chainId) !== 56) {
    console.warn(`Cảnh báo: chainId = ${network.chainId}, mong đợi 56 (BSC)`);
  }

  const state = loadState();
  if (state.processedTxHashes?.length && !state.processedKeys?.length) {
    state.processedKeys = state.processedTxHashes.map((hash) => `${hash}:${TOKENS[0].address.toLowerCase()}`);
    delete state.processedTxHashes;
  }

  if (state.lastBlock === null) {
    const currentBlock = await provider.getBlockNumber();
    state.lastBlock = currentBlock;
    saveState(state);
    console.log(`Lần chạy đầu: bắt đầu theo dõi từ block ${currentBlock} (chỉ báo deposit mới)`);
  }

  console.log("=".repeat(60));
  console.log("BSC Token Deposit Monitor");
  console.log(`Địa chỉ: ${MONITOR_ADDRESS}`);
  for (const token of tokens) {
    console.log(`Token:   ${token.symbol} (${token.address})`);
  }
  console.log(`RPC:     ${rpcUrl}`);
  console.log(`Quét:    mỗi ${pollSeconds}s`);
  console.log("=".repeat(60));

  const tokenList = tokens.map((t) => `• ${t.symbol}`).join("\n");
  await sendTelegram(
    [
      "✅ <b>Monitor token đã khởi động</b>",
      "",
      `📍 Địa chỉ: <code>${MONITOR_ADDRESS}</code>`,
      `🔗 <a href="https://bscscan.com/address/${MONITOR_ADDRESS}#tokentxns">Xem trên BscScan</a>`,
      "",
      "Theo dõi:",
      tokenList,
      "",
      "Sẽ báo khi có deposit mới.",
    ].join("\n"),
  );

  const tick = async () => {
    try {
      await scanBlocks(provider, tokens, state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Lỗi quét:`, err.message);
    }
  };

  await tick();
  setInterval(tick, pollSeconds * 1000);
}

main().catch((err) => {
  console.error("Lỗi fatal:", err);
  process.exit(1);
});
