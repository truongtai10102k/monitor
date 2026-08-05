import "dotenv/config";
import { ethers } from "ethers";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  loadUserAccount,
  saveUserAddress,
  saveUserUsdtBalance,
} from "./user-address.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MONITOR_ADDRESS = "0xa8C8B0dcA617c2132Ddb1A546802D380F5E1088f";
const BSCSCAN_TX_URL = "https://bscscan.com/tx/";
const USDT_ADDRESS = "0x55d398326f99059fF775485246999027B3197955";
const WBNB_ADDRESS = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const PANCAKE_ROUTER_ADDRESS = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const STATE_FILE = path.join(__dirname, "state.json");
const CHECK_BALANCE_CALLBACK = "check_balance";
const CHECK_BALANCE_TEXT = "💰 Check balance";
const CHECK_VAULT_USDT_CALLBACK = "check_vault_usdt";
const CHECK_VAULT_USDT_TEXT = "🏦 USDT trong Vault";
const CHECK_USER_ACCOUNT_CALLBACK = "check_user_account";
const CHECK_USER_ACCOUNT_TEXT = "🔎 Xem address & balance.usdt";
const UPDATE_USER_ADDRESS_CALLBACK = "update_user_address";
const UPDATE_USER_ADDRESS_TEXT = "✏️ Cập nhật address USER_ID";
const UPDATE_USDT_BALANCE_CALLBACK = "update_usdt_balance";
const UPDATE_USDT_BALANCE_TEXT = "💵 Cập nhật balance.usdt";

const TOKENS = [
  {
    address: USDT_ADDRESS,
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
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];
const PANCAKE_ROUTER_ABI = [
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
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

async function callTelegram(method, payload) {
  const token = requireEnv("TELEGRAM_BOT_TOKEN");
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const data = await response.json();
  if (!data.ok) {
    throw new Error(`Telegram API lỗi: ${JSON.stringify(data)}`);
  }
  return data.result;
}

async function sendTelegram(message, options = {}) {
  return callTelegram("sendMessage", {
    chat_id: requireEnv("TELEGRAM_CHAT_ID"),
    text: message,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...options,
  });
}

function formatAmount(rawValue, decimals) {
  return Number(ethers.formatUnits(rawValue, decimals)).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
}

function formatBalance(rawValue, decimals, maximumFractionDigits = 6) {
  const [integer, rawFraction = ""] = ethers.formatUnits(rawValue, decimals).split(".");
  const groupedInteger = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = rawFraction
    .slice(0, maximumFractionDigits)
    .replace(/0+$/, "")
    .padEnd(2, "0");
  return `${groupedInteger}.${fraction}`;
}

function getInlineActionButtons() {
  return {
    inline_keyboard: [
      [
        { text: CHECK_BALANCE_TEXT, callback_data: CHECK_BALANCE_CALLBACK },
        { text: CHECK_VAULT_USDT_TEXT, callback_data: CHECK_VAULT_USDT_CALLBACK },
      ],
      [{ text: CHECK_USER_ACCOUNT_TEXT, callback_data: CHECK_USER_ACCOUNT_CALLBACK }],
      [
        { text: UPDATE_USER_ADDRESS_TEXT, callback_data: UPDATE_USER_ADDRESS_CALLBACK },
        { text: UPDATE_USDT_BALANCE_TEXT, callback_data: UPDATE_USDT_BALANCE_CALLBACK },
      ],
    ],
  };
}

function getReplyActionButtons() {
  return {
    keyboard: [
      [{ text: CHECK_BALANCE_TEXT }, { text: CHECK_VAULT_USDT_TEXT }],
      [{ text: CHECK_USER_ACCOUNT_TEXT }],
      [{ text: UPDATE_USER_ADDRESS_TEXT }, { text: UPDATE_USDT_BALANCE_TEXT }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

async function getActionButtons() {
  try {
    const chat = await callTelegram("getChat", {
      chat_id: requireEnv("TELEGRAM_CHAT_ID"),
    });
    return chat.type === "channel" ? getInlineActionButtons() : getReplyActionButtons();
  } catch (err) {
    console.warn(`[${new Date().toISOString()}] Không xác định được loại chat:`, err.message);
    return getInlineActionButtons();
  }
}

function loadWatchWallets() {
  const rawAddresses = process.env.WATCH_WALLET_ADDRESSES?.trim();
  if (!rawAddresses) return [];

  const addresses = rawAddresses
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((address) => {
      try {
        return ethers.getAddress(address);
      } catch {
        throw new Error(`Địa chỉ ví không hợp lệ trong WATCH_WALLET_ADDRESSES: ${address}`);
      }
    });
  return [...new Map(addresses.map((address) => [address.toLowerCase(), address])).values()];
}

async function buildBalanceMessage(provider, usdtContract, pancakeRouter, wallets) {
  if (!wallets.length) {
    return [
      "⚠️ <b>Chưa cấu hình ví</b>",
      "",
      "Thêm các địa chỉ ví công khai vào <code>WATCH_WALLET_ADDRESSES</code> trong file <code>.env</code>.",
      "Không nhập seed phrase hoặc private key.",
    ].join("\n");
  }

  let totalBnb = 0n;
  let totalUsdt = 0n;
  const walletBalances = [];
  const oneBnb = ethers.parseEther("1");
  const amounts = await pancakeRouter.getAmountsOut(oneBnb, [WBNB_ADDRESS, USDT_ADDRESS]);
  const bnbPriceInUsdt = amounts[1];

  // Đọc tuần tự để tránh RPC public chặn batch request khi có nhiều ví.
  for (const [index, address] of wallets.entries()) {
    const bnb = await provider.getBalance(address);
    const usdt = await usdtContract.balanceOf(address);
    const bnbValueInUsdt = (bnb * bnbPriceInUsdt) / oneBnb;

    totalBnb += bnb;
    totalUsdt += usdt;
    walletBalances.push(
      [
        `👛 <b>Ví ${index + 1}</b>: <code>${address}</code>`,
        `├ USDT: <b>${formatBalance(usdt, 18)} USDT</b>`,
        `├ BNB: <b>${formatBalance(bnb, 18)} BNB</b>`,
        `└ Quy đổi: <b>~${formatBalance(usdt + bnbValueInUsdt, 18)} USDT</b>`,
      ].join("\n"),
    );
  }

  const bnbValueInUsdt = (totalBnb * bnbPriceInUsdt) / oneBnb;
  const totalInUsdt = totalUsdt + bnbValueInUsdt;

  return [
    "📋 <b>Balance từng ví</b>",
    `📈 Giá BNB: <b>~${formatBalance(bnbPriceInUsdt, 18, 2)} USDT</b>`,
    "",
    walletBalances.join("\n\n"),
    "",
    "━━━━━━━━━━━━━━━━━━━━",
    "💼 <b>Tổng tất cả ví</b>",
    `👛 Số ví: <b>${wallets.length}</b>`,
    `💵 USDT: <b>${formatBalance(totalUsdt, 18)} USDT</b>`,
    `🟡 BNB: <b>${formatBalance(totalBnb, 18)} BNB</b>`,
    `🔄 BNB quy đổi: <b>~${formatBalance(bnbValueInUsdt, 18)} USDT</b>`,
    "",
    `💰 <b>Tổng quy đổi: ~${formatBalance(totalInUsdt, 18)} USDT</b>`,
    `🕐 ${new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })}`,
  ].join("\n");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

async function sendTelegramLong(message, options = {}) {
  const maxLength = 3800;
  if (message.length <= maxLength) {
    await sendTelegram(message, options);
    return;
  }

  const sections = message.split("\n\n");
  const chunks = [];
  let current = "";
  for (const section of sections) {
    const candidate = current ? `${current}\n\n${section}` : section;
    if (candidate.length > maxLength && current) {
      chunks.push(current);
      current = section;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);

  for (const [index, chunk] of chunks.entries()) {
    await sendTelegram(chunk, index === chunks.length - 1 ? options : {});
  }
}

async function runTelegramBot(provider, usdtToken, wallets, actionButtons) {
  const allowedChatId = requireEnv("TELEGRAM_CHAT_ID");
  const usdtContract = usdtToken.contract;
  const pancakeRouter = new ethers.Contract(
    PANCAKE_ROUTER_ADDRESS,
    PANCAKE_ROUTER_ABI,
    provider,
  );
  let offset = 0;
  let checkingBalance = false;
  const pendingUpdateModes = new Map();

  while (true) {
    try {
      const updates = await callTelegram("getUpdates", {
        offset,
        timeout: 25,
        allowed_updates: ["message", "callback_query"],
      });

      for (const update of updates) {
        offset = update.update_id + 1;
        const callback = update.callback_query;
        const message = update.message;
        const chatId = callback?.message?.chat?.id ?? message?.chat?.id;
        if (String(chatId) !== String(allowedChatId)) continue;

        const telegramUserId = callback?.from?.id ?? message?.from?.id;
        const isBalanceCommand = /^\/balance(?:@\w+)?(?:\s|$)/i.test(message?.text ?? "");
        const isStartCommand = /^\/start(?:@\w+)?(?:\s|$)/i.test(message?.text ?? "");
        const isBalanceButton =
          callback?.data === CHECK_BALANCE_CALLBACK || message?.text === CHECK_BALANCE_TEXT;
        const isCheckVaultUsdtButton =
          callback?.data === CHECK_VAULT_USDT_CALLBACK ||
          message?.text === CHECK_VAULT_USDT_TEXT;
        const isCheckUserAccountButton =
          callback?.data === CHECK_USER_ACCOUNT_CALLBACK ||
          message?.text === CHECK_USER_ACCOUNT_TEXT;
        const isUpdateAddressButton =
          callback?.data === UPDATE_USER_ADDRESS_CALLBACK ||
          message?.text === UPDATE_USER_ADDRESS_TEXT;
        const isUpdateUsdtBalanceButton =
          callback?.data === UPDATE_USDT_BALANCE_CALLBACK ||
          message?.text === UPDATE_USDT_BALANCE_TEXT;

        if (isStartCommand) {
          pendingUpdateModes.delete(String(telegramUserId));
          await sendTelegram("Chọn chức năng:", { reply_markup: actionButtons });
          continue;
        }

        if (isCheckVaultUsdtButton) {
          pendingUpdateModes.delete(String(telegramUserId));
          if (callback) {
            await callTelegram("answerCallbackQuery", {
              callback_query_id: callback.id,
              text: "Đang kiểm tra USDT trong Vault...",
            });
          }
          try {
            const balance = await usdtContract.balanceOf(MONITOR_ADDRESS);
            await sendTelegram(
              [
                "🏦 <b>USDT còn lại trong Vault</b>",
                "",
                `📍 Vault: <code>${MONITOR_ADDRESS}</code>`,
                `💵 Balance: <b>${formatBalance(balance, usdtToken.decimals)} USDT</b>`,
                `🔗 <a href="https://bscscan.com/token/${USDT_ADDRESS}?a=${MONITOR_ADDRESS}">Xem trên BscScan</a>`,
              ].join("\n"),
              { reply_markup: actionButtons },
            );
          } catch (err) {
            console.error(
              `[${new Date().toISOString()}] Lỗi kiểm tra USDT trong Vault:`,
              err.message,
            );
            await sendTelegram(
              "❌ Không thể kiểm tra USDT trong Vault lúc này. Vui lòng thử lại.",
              { reply_markup: actionButtons },
            );
          }
          continue;
        }

        if (isCheckUserAccountButton) {
          pendingUpdateModes.delete(String(telegramUserId));
          if (callback) {
            await callTelegram("answerCallbackQuery", {
              callback_query_id: callback.id,
              text: "Đang tải thông tin...",
            });
          }
          try {
            const account = await loadUserAccount({
              uri: requireEnv("MONGODB_URI"),
              userId: requireEnv("USER_ID"),
              collectionName: process.env.MONGODB_USER_COLLECTION?.trim() || "users",
              addressField: process.env.MONGODB_ADDRESS_FIELD?.trim() || "address",
            });
            await sendTelegram(
              [
                "🔎 <b>Thông tin hiện tại của USER_ID</b>",
                "",
                `📍 Address: <code>${account.address}</code>`,
                `💵 Balance USDT: <b>${account.usdtBalance}</b>`,
                `🔗 <a href="https://bscscan.com/address/${account.address}">Xem trên BscScan</a>`,
              ].join("\n"),
              { reply_markup: actionButtons },
            );
          } catch (err) {
            console.error(
              `[${new Date().toISOString()}] Lỗi đọc thông tin USER_ID:`,
              err.message,
            );
            await sendTelegram(`❌ ${escapeHtml(err.message)}`, {
              reply_markup: actionButtons,
            });
          }
          continue;
        }

        if (isUpdateAddressButton) {
          pendingUpdateModes.set(String(telegramUserId), "address");
          if (callback) {
            await callTelegram("answerCallbackQuery", {
              callback_query_id: callback.id,
              text: "Hãy gửi address mới",
            });
          }
          await sendTelegram(
            [
              "✏️ <b>Gửi address BSC mới cho USER_ID</b>",
              "",
              "Ví dụ: <code>0x...</code>",
              "Gửi <code>/cancel</code> để hủy.",
            ].join("\n"),
            { reply_markup: actionButtons },
          );
          continue;
        }

        if (isUpdateUsdtBalanceButton) {
          pendingUpdateModes.set(String(telegramUserId), "usdt");
          if (callback) {
            await callTelegram("answerCallbackQuery", {
              callback_query_id: callback.id,
              text: "Hãy gửi balance.usdt mới",
            });
          }
          await sendTelegram(
            [
              "💵 <b>Gửi balance.usdt mới cho USER_ID</b>",
              "",
              "Ví dụ: <code>100.5</code>",
              "Gửi <code>/cancel</code> để hủy.",
            ].join("\n"),
            { reply_markup: actionButtons },
          );
          continue;
        }

        if (
          pendingUpdateModes.get(String(telegramUserId)) === "address" &&
          message?.text
        ) {
          if (/^\/cancel(?:@\w+)?$/i.test(message.text.trim())) {
            pendingUpdateModes.delete(String(telegramUserId));
            await sendTelegram("Đã hủy cập nhật address.", { reply_markup: actionButtons });
            continue;
          }

          try {
            const address = await saveUserAddress({
              uri: requireEnv("MONGODB_URI"),
              userId: requireEnv("USER_ID"),
              newAddress: message.text,
              collectionName: process.env.MONGODB_USER_COLLECTION?.trim() || "users",
              addressField: process.env.MONGODB_ADDRESS_FIELD?.trim() || "address",
            });
            pendingUpdateModes.delete(String(telegramUserId));
            await sendTelegram(
              [
                "✅ <b>Đã cập nhật address cho USER_ID</b>",
                "",
                `<code>${address}</code>`,
                `🔗 <a href="https://bscscan.com/address/${address}">Xem trên BscScan</a>`,
              ].join("\n"),
              { reply_markup: actionButtons },
            );
          } catch (err) {
            console.error(`[${new Date().toISOString()}] Lỗi cập nhật user address:`, err.message);
            await sendTelegram(
              `❌ ${escapeHtml(err.message)}\n\nHãy gửi lại address hợp lệ hoặc <code>/cancel</code>.`,
              { reply_markup: actionButtons },
            );
          }
          continue;
        }

        if (
          pendingUpdateModes.get(String(telegramUserId)) === "usdt" &&
          message?.text
        ) {
          if (/^\/cancel(?:@\w+)?$/i.test(message.text.trim())) {
            pendingUpdateModes.delete(String(telegramUserId));
            await sendTelegram("Đã hủy cập nhật balance.usdt.", {
              reply_markup: actionButtons,
            });
            continue;
          }

          try {
            const balance = await saveUserUsdtBalance({
              uri: requireEnv("MONGODB_URI"),
              userId: requireEnv("USER_ID"),
              newBalance: message.text,
              collectionName: process.env.MONGODB_USER_COLLECTION?.trim() || "users",
            });
            pendingUpdateModes.delete(String(telegramUserId));
            await sendTelegram(
              [
                "✅ <b>Đã cập nhật balance.usdt cho USER_ID</b>",
                "",
                `Balance mới: <code>${balance}</code>`,
              ].join("\n"),
              { reply_markup: actionButtons },
            );
          } catch (err) {
            console.error(
              `[${new Date().toISOString()}] Lỗi cập nhật balance.usdt:`,
              err.message,
            );
            await sendTelegram(
              `❌ ${escapeHtml(err.message)}\n\nHãy gửi lại số hợp lệ hoặc <code>/cancel</code>.`,
              { reply_markup: actionButtons },
            );
          }
          continue;
        }

        if (!isBalanceCommand && !isBalanceButton) continue;

        if (callback) {
          await callTelegram("answerCallbackQuery", {
            callback_query_id: callback.id,
            text: checkingBalance ? "Đang kiểm tra balance..." : "Đang tải balance...",
          });
        }
        if (checkingBalance) continue;

        checkingBalance = true;
        try {
          const balanceMessage = await buildBalanceMessage(
            provider,
            usdtContract,
            pancakeRouter,
            wallets,
          );
          await sendTelegramLong(balanceMessage, { reply_markup: actionButtons });
        } catch (err) {
          console.error(`[${new Date().toISOString()}] Lỗi check balance:`, err.message);
          await sendTelegram(
            "❌ Không thể kiểm tra balance lúc này. RPC có thể đang giới hạn request, vui lòng thử lại.",
            { reply_markup: actionButtons },
          );
        } finally {
          checkingBalance = false;
        }
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Lỗi Telegram polling:`, err.message);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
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

  const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { batchMaxCount: 1 });
  const tokens = await Promise.all(TOKENS.map((token) => loadToken(provider, token)));
  const network = await provider.getNetwork();
  const wallets = loadWatchWallets();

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
  console.log(`Ví check balance: ${wallets.length}`);
  console.log("=".repeat(60));

  const actionButtons = await getActionButtons();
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
    { reply_markup: actionButtons },
  );

  const usdtToken = tokens.find(
    (token) => token.address.toLowerCase() === USDT_ADDRESS.toLowerCase(),
  );
  void runTelegramBot(provider, usdtToken, wallets, actionButtons);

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
