import { Transaction, VersionedTransaction } from "@solana/web3.js";
import fetch from "node-fetch";

const LITE_BASE_URL = "https://lite-api.jup.ag";
const QUOTE_V6_BASE_URL = "https://quote-api.jup.ag/v6";
const ULTRA_ORDER_URL = "https://api.jup.ag/ultra/v1/order";
let cachedEndpoint = null; // { mode: 'ultra' | 'v6' | 'lite', endpoint: string }
let lastGatewayMode = "lite";
const endpointCooldowns = new Map(); // endpoint string -> timestamp(ms)
const ENDPOINT_COOLDOWN_MS = Number(process.env.JUP_ENDPOINT_COOLDOWN_MS || 6000);

// Optional Nozomi/Temporal support (only affects send path when enabled elsewhere)
const USE_NOZOMI = String(process.env.USE_NOZOMI || "false").toLowerCase() === "true";
const NOZOMI_API_KEY = process.env.NOZOMI_API_KEY || process.env.TEMPORAL_API_KEY || null;
const NOZOMI_ORDER_URL_RAW =
  process.env.NOZOMI_ORDER_URL ||
  process.env.NOZOMI_ENDPOINT ||
  process.env.TEMPORAL_ORDER_URL ||
  process.env.TEMPORAL_ENDPOINT ||
  null;

function normalizeNozomiUrl(u) {
  if (!u) return null;
  let url = u.trim();
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  if (!/(\/order)(\b|$)/i.test(url)) {
    url = url.replace(/\/$/, "");
    url = `${url}/ultra/v1/order`;
  }
  return url;
}

async function getPreferredEndpoint() {
  return await getActiveJupiterEndpoint();
}

/* ---------------------------------------------
   🌐 Get Active Jupiter Endpoint (Ultra → v6 → Lite)
--------------------------------------------- */
async function getActiveJupiterEndpoint() {
  if (cachedEndpoint && !isEndpointOnCooldown(cachedEndpoint.endpoint)) {
    return cachedEndpoint;
  }
  if (cachedEndpoint && isEndpointOnCooldown(cachedEndpoint.endpoint)) {
    cachedEndpoint = null;
  }
  const ultra = await probeUltraEndpoint();
  if (ultra) {
    cachedEndpoint = ultra;
    lastGatewayMode = ultra.mode;
    return cachedEndpoint;
  }
  const v6 = await probeQuoteV6Endpoint();
  if (v6) {
    cachedEndpoint = v6;
    lastGatewayMode = v6.mode;
    return cachedEndpoint;
  }
  cachedEndpoint = { mode: "lite", endpoint: LITE_BASE_URL };
  lastGatewayMode = "lite";
  console.log("🟠 Using Lite API (lite-api.jup.ag)");
  return cachedEndpoint;
}

async function probeUltraEndpoint() {
  console.log("🔍 Probing Jupiter Ultra API...");
  if (isEndpointOnCooldown(ULTRA_ORDER_URL)) {
    console.log("⚪ Ultra endpoint cooling down, skipping probe.");
    return null;
  }
  const headers = { "Content-Type": "application/json", ...getApiKeyHeaders() };
  const body = {
    inputMint: "So11111111111111111111111111111111111111112",
    outputMint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    amount: 1000000,
    slippageBps: 100,
    userPublicKey: "So11111111111111111111111111111111111111112",
    mode: "ExactIn",
  };
  try {
    const resp = await fetch(ULTRA_ORDER_URL, { method: "POST", headers, body: JSON.stringify(body) });
    if (resp.status === 200) {
      console.log("🟢 Using Ultra API (api.jup.ag)");
      return { mode: "ultra", endpoint: ULTRA_ORDER_URL };
    } else if (resp.status === 401) {
      console.warn("🔒 Ultra API unauthorized — trying other Jupiter APIs.");
    } else if (resp.status === 429) {
      markEndpointCooldown(ULTRA_ORDER_URL);
      console.warn("⚠️ Ultra API rate limited — cooling down endpoint.");
    } else {
      console.warn(`⚠️ Ultra API returned ${resp.status}, trying other Jupiter APIs.`);
    }
  } catch (err) {
    console.warn("⚠️ Ultra API unreachable, trying other Jupiter APIs:", err.message);
  }
  return null;
}

async function probeQuoteV6Endpoint() {
  console.log("🟡 Probing Jupiter Quote API v6...");
  if (isEndpointOnCooldown(QUOTE_V6_BASE_URL)) {
    console.log("⚪ Quote v6 endpoint cooling down, skipping probe.");
    return null;
  }
  const testParams = new URLSearchParams({
    inputMint: "So11111111111111111111111111111111111111112",
    outputMint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    amount: "1000000",
    slippageBps: "100",
    swapMode: "ExactIn",
  });
  try {
    const resp = await fetch(`${QUOTE_V6_BASE_URL}/quote?${testParams.toString()}`, {
      headers: getApiKeyHeaders(),
    });
    if (resp.ok) {
      console.log("🟢 Using Quote API v6 (quote-api.jup.ag)");
      return { mode: "v6", endpoint: QUOTE_V6_BASE_URL };
    }
    if (resp.status === 429) markEndpointCooldown(QUOTE_V6_BASE_URL);
    console.warn(`⚠️ Quote API v6 responded ${resp.status}, falling back to Lite API.`);
  } catch (err) {
    console.warn("⚠️ Quote API v6 unreachable, falling back to Lite API:", err.message);
  }
  return null;
}

function getApiKeyHeaders() {
  const ULTRA_API_KEY = process.env.ULTRA_API_KEY;
  if (!ULTRA_API_KEY) return {};
  return {
    "JUP-API-KEY": ULTRA_API_KEY,
    "x-api-key": ULTRA_API_KEY,
  };
}

function getGatewayModeLabel() {
  switch (lastGatewayMode) {
    case "ultra":
      return "Ultra";
    case "v6":
      return "QuoteV6";
    default:
      return "Lite";
  }
}

/* ---------------------------------------------
   🧩 Universal Jupiter Order (Ultra or Lite)
--------------------------------------------- */
async function jupiterOrder(inputMint, outputMint, amount, slippage, userPublicKey, asLegacy = false) {
  const params = { inputMint, outputMint, amount, slippage, userPublicKey, asLegacy };
  return await performJupiterOrder(params);
}

async function performJupiterOrder(params, forceLite = false) {
  const endpointInfo = forceLite ? { mode: "lite", endpoint: LITE_BASE_URL } : await getPreferredEndpoint();
  const { mode, endpoint } = endpointInfo || {};
  if (!endpoint) throw new Error("Jupiter endpoint unavailable");

  const apiKeyHeaders = getApiKeyHeaders();
  const headers = { "Content-Type": "application/json", ...apiKeyHeaders };

  // Attach Nozomi/Temporal credentials if endpoint host matches (not typical for Jupiter)
  try {
    const dynamicApiKey = process.env.NOZOMI_API_KEY || process.env.TEMPORAL_API_KEY || null;
    const nozHostNorm = normalizeNozomiUrl(
      process.env.NOZOMI_ORDER_URL ||
        process.env.NOZOMI_ENDPOINT ||
        process.env.TEMPORAL_ORDER_URL ||
        process.env.TEMPORAL_ENDPOINT ||
        null
    );
    if (dynamicApiKey && nozHostNorm && endpoint) {
      const host = new URL(nozHostNorm).host;
      if (endpoint.includes(host)) {
        headers["Authorization"] = `Bearer ${dynamicApiKey}`;
        headers["x-api-key"] = dynamicApiKey;
        console.log("Nozomi auth headers attached");
      }
    }
  } catch {}

  const amountInt = Math.floor(Number(params.amount));
  if (!Number.isFinite(amountInt) || amountInt <= 0) {
    throw new Error(`Invalid amount value: ${params.amount}`);
  }
  const slippageBps = Math.floor(Number(params.slippage) * 100);
  console.log(`📤 Requesting Jupiter quote with amount=${amountInt}`);

  try {
    if (mode === "ultra") {
      const body = {
        inputMint: params.inputMint,
        outputMint: params.outputMint,
        amount: amountInt,
        slippageBps,
        userPublicKey: params.userPublicKey,
        wrapAndUnwrapSol: true,
        asLegacyTransaction: !!params.asLegacy,
        mode: "ExactIn",
      };
      console.log(`📡 Sending Ultra order to: ${endpoint}`);
      const resp = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body) });
      const text = await resp.text();
      if (!resp.ok) throw new Error(`Ultra order failed (${resp.status}): ${text}`);
      const data = JSON.parse(text);
      if (!data?.swapTransaction) throw new Error("Invalid Ultra response (missing swapTransaction)");
      console.log("✅ Ultra order response received");
      lastGatewayMode = "ultra";
      return data;
    }

    const query = new URLSearchParams({
      inputMint: params.inputMint,
      outputMint: params.outputMint,
      amount: amountInt.toString(),
      slippageBps: slippageBps.toString(),
      swapMode: "ExactIn",
    });
    query.set("preferDirectRoutes", "true");
    const isV6 = mode === "v6";
    const quoteUrl = isV6
      ? `${endpoint}/quote?${query.toString()}`
      : `${endpoint}/swap/v1/quote?${query.toString()}`;
    console.log(`${isV6 ? "🟡 Using Quote API v6" : "🟠 Using Lite API"} — fetching quote...`);
    const quoteResp = await fetch(quoteUrl, { headers: apiKeyHeaders });
    if (!quoteResp.ok) {
      const text = await quoteResp.text();
      if (quoteResp.status === 429) markEndpointCooldown(endpoint);
      throw new Error(
        `${isV6 ? "Quote v6" : "Lite"} quote failed (${quoteResp.status}): ${text}`
      );
    }
    const quoteData = await quoteResp.json();
    console.log("✅ Quote received.");

    const swapUrl = isV6 ? `${endpoint}/swap` : `${endpoint}/swap/v1/swap`;
    const swapBody = {
      userPublicKey: params.userPublicKey,
      quoteResponse: quoteData,
      wrapAndUnwrapSol: true,
      asLegacyTransaction: !!params.asLegacy,
    };

    console.log(`⚙️ Building swap transaction via ${isV6 ? "Quote API v6" : "Lite API"}...`);
    const swapResp = await fetch(swapUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(swapBody),
    });
    const swapText = await swapResp.text();
    if (!swapResp.ok) {
      if (swapResp.status === 429) markEndpointCooldown(endpoint);
      throw new Error(
        `${isV6 ? "Quote v6" : "Lite"} swap build failed (${swapResp.status}): ${swapText}`
      );
    }
    const swapData = JSON.parse(swapText);
    if (!swapData?.swapTransaction)
      throw new Error(`Invalid ${isV6 ? "Quote v6" : "Lite"} response (missing swapTransaction)`);
    console.log(`✅ ${isV6 ? "Quote API v6" : "Lite API"} swap transaction built successfully!`);
    lastGatewayMode = mode;
    return { ...swapData, quoteResponse: quoteData };
  } catch (err) {
    if (endpoint && /429|rate limit/i.test(String(err?.message || err))) {
      markEndpointCooldown(endpoint);
    }
    if (!forceLite && mode !== "lite") {
      console.warn(
        `[jupiter] ${mode} API failed (${err?.message || err}) — retrying via Lite API.`
      );
      cachedEndpoint = null;
      return await performJupiterOrder(params, true);
    }
    throw err;
  }
}

function isEndpointOnCooldown(endpoint) {
  if (!endpoint) return false;
  const until = endpointCooldowns.get(endpoint);
  if (!until) return false;
  if (Date.now() >= until) {
    endpointCooldowns.delete(endpoint);
    return false;
  }
  return true;
}

function markEndpointCooldown(endpoint, ms = ENDPOINT_COOLDOWN_MS) {
  if (!endpoint) return;
  const until = Date.now() + Math.max(ms, 1000);
  endpointCooldowns.set(endpoint, until);
  console.warn(
    `[jupiter] Endpoint ${endpoint} cooling down for ${(until - Date.now()) / 1000}s`
  );
}

/* ---------------------------------------------
   ✅ Build Buy / Sell Transactions (Adaptive)
--------------------------------------------- */
export async function buildBuySellTransactions({
  inputMint,
  outputMint,
  buyAmountNative = null,
  sellAmountToken = null,
  slippage = 1,
  signerKeypair,
  connection,
  forceLegacy = false,
}) {
  try {
    let buyOrder = null;
    let sellOrder = null;

    // Build BUY order if requested
    if (buyAmountNative && buyAmountNative > 0) {
      console.log("🧠 Fetching buy order...");
      buyOrder = await jupiterOrder(
        inputMint,
        outputMint,
        Math.floor(Number(buyAmountNative)),
        slippage,
        signerKeypair.publicKey.toBase58(),
        !!forceLegacy
      );
    }

    // Build SELL order if requested
    if (sellAmountToken && sellAmountToken > 0) {
      console.log("🧠 Fetching sell order...");
      sellOrder = await jupiterOrder(
        outputMint,
        inputMint,
        Math.floor(Number(sellAmountToken)),
        slippage,
        signerKeypair.publicKey.toBase58(),
        !!forceLegacy
      );
    }

    // Deserialize transactions
    function deserializeTx(base64) {
      const bytes = Buffer.from(base64, "base64");
      try {
        return Transaction.from(bytes);
      } catch {
        return VersionedTransaction.deserialize(bytes);
      }
    }

    let buyTx = null;
    let sellTx = null;

    if (buyOrder?.swapTransaction) buyTx = deserializeTx(buyOrder.swapTransaction);
    if (sellOrder?.swapTransaction) sellTx = deserializeTx(sellOrder.swapTransaction);

    // Assign blockhash and sign
    const { blockhash } = await connection.getLatestBlockhash();

    const prepareTx = (tx) => {
      if (!tx) return;
      if (tx.recentBlockhash !== undefined) {
        tx.recentBlockhash = blockhash;
        tx.feePayer = signerKeypair.publicKey;
        tx.partialSign(signerKeypair);
      }
    };

    prepareTx(buyTx);
    prepareTx(sellTx);

    const modeLabel = getGatewayModeLabel();
    console.log(`✅ Transactions built successfully! [${modeLabel} Mode]`);

    return { buyTx, sellTx, buyOrder, sellOrder };
  } catch (err) {
    console.error("❌ Error building transactions:", err);
    throw err;
  }
}
