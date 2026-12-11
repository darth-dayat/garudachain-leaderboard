(() => {
  "use strict";

  const GC = (window.GC = window.GC || {});

  let isSyncing = false;
  let activeSyncPromise = null;
  let autoSyncTimerId = null;
  let autoSyncCountdownId = null;
  let autoSyncIntervalSec = 0;
  let autoSyncNextRunAt = 0;
  let autoSyncGeneration = 0;
  let skippedOverlapTicks = 0;
  let auditCache = {};

  try {
    if (typeof localStorage !== "undefined") {
      auditCache = JSON.parse(localStorage.getItem(GC.config.AUDIT_CACHE_KEY) || "{}");
    }
  } catch {
    auditCache = {};
  }

  function saveAuditCache() {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(GC.config.AUDIT_CACHE_KEY, JSON.stringify(auditCache));
      }
    } catch {}
  }

  function getAuditCache(traderId) {
    return auditCache[traderId] || null;
  }

  function deleteAuditCache(traderId) {
    delete auditCache[traderId];
    saveAuditCache();
  }

  // =========================================================================
  // HIGH-PRECISION FIXED-POINT DECIMAL ENGINE (ZERO IEEE-754 FLOAT DRIFT)
  // =========================================================================
  function getDecimalScale() {
    return Number((GC.config && GC.config.USDT_DECIMAL_SCALE) || 8);
  }

  function getDisplayDecimals() {
    return Number((GC.config && GC.config.USDT_DISPLAY_DECIMALS) || 2);
  }

  function pow10(exp) {
    return 10n ** BigInt(exp);
  }

  function normalizeDecimalString(value) {
    if (value === null || value === undefined) return "0";
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return "0";
      value = String(value);
    }

    let raw = String(value).trim().replace(/,/g, "");
    if (!raw) return "0";

    const match = raw.match(/^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/);
    if (!match) return "0";

    const sign = match[1] === "-" ? "-" : "";
    const intPart = match[2] || "0";
    const fracPart = match[3] || match[4] || "";
    const exp = match[5] ? parseInt(match[5], 10) : 0;
    if (!Number.isFinite(exp)) return "0";

    const combined = intPart + fracPart;
    if (/^0+$/.test(combined)) return "0";

    const pointPos = intPart.length + exp;
    let outInt = "";
    let outFrac = "";

    if (pointPos <= 0) {
      outInt = "0";
      outFrac = "0".repeat(-pointPos) + combined;
    } else if (pointPos >= combined.length) {
      outInt = combined + "0".repeat(pointPos - combined.length);
    } else {
      outInt = combined.slice(0, pointPos);
      outFrac = combined.slice(pointPos);
    }

    outInt = outInt.replace(/^0+/, "") || "0";
    outFrac = outFrac.replace(/0+$/, "");

    return outFrac ? `${sign}${outInt}.${outFrac}` : `${sign}${outInt}`;
  }

  function toScaledBigInt(value, scale = getDecimalScale()) {
    const norm = normalizeDecimalString(value);
    if (norm === "0") return 0n;

    const isNeg = norm.startsWith("-");
    const unsigned = isNeg ? norm.slice(1) : norm;
    const [intStr, fracStr = ""] = unsigned.split(".");

    const paddedFrac = fracStr.padEnd(scale + 1, "0");
    const keptFrac = paddedFrac.slice(0, scale);
    const nextDigit = Number(paddedFrac[scale] || "0");

    let mag = BigInt((intStr || "0") + keptFrac);
    if (nextDigit >= 5) {
      mag += 1n;
    }

    return isNeg && mag !== 0n ? -mag : mag;
  }

  function fromScaledBigInt(scaled, scale = getDecimalScale()) {
    const val = BigInt(scaled);
    if (val === 0n) {
      return scale > 0 ? `0.${"0".repeat(scale)}` : "0";
    }
    const isNeg = val < 0n;
    const absStr = (isNeg ? -val : val).toString();

    if (scale <= 0) {
      return `${isNeg ? "-" : ""}${absStr}`;
    }
    const padded = absStr.padStart(scale + 1, "0");
    const splitIdx = padded.length - scale;
    return `${isNeg ? "-" : ""}${padded.slice(0, splitIdx)}.${padded.slice(splitIdx)}`;
  }

  function roundScaledBigInt(scaled, fromScale = getDecimalScale(), toScale = getDisplayDecimals()) {
    const val = BigInt(scaled);
    if (fromScale === toScale) return val;
    if (fromScale < toScale) {
      return val * pow10(toScale - fromScale);
    }

    const diff = fromScale - toScale;
    const divisor = pow10(diff);
    const half = divisor / 2n;
    const isNeg = val < 0n;
    const absVal = isNeg ? -val : val;
    let quotient = absVal / divisor;
    const remainder = absVal % divisor;

    if (remainder >= half) {
      quotient += 1n;
    }
    return isNeg && quotient !== 0n ? -quotient : quotient;
  }

  function sumDecimals(values, scale = getDecimalScale()) {
    let total = 0n;
    const list = Array.isArray(values) ? values : [];
    for (let i = 0; i < list.length; i++) {
      total += toScaledBigInt(list[i], scale);
    }
    return {
      scaled: total,
      exact: fromScaledBigInt(total, scale)
    };
  }

  function roundDecimal(value, decimals = getDisplayDecimals()) {
    const internalScale = decimals + 8;
    const scaled = toScaledBigInt(value, internalScale);
    const rounded = roundScaledBigInt(scaled, internalScale, decimals);
    return Number(fromScaledBigInt(rounded, decimals));
  }

  function roundUsdt(value) {
    return roundDecimal(value, getDisplayDecimals());
  }

  function computeTotalAccountEquity(walletBalanceUsdt, positionUnrealizedPnls = []) {
    const scale = getDecimalScale();
    const displayDecimals = getDisplayDecimals();

    const walletScaled = toScaledBigInt(walletBalanceUsdt, scale);
    const upnlScaled = sumDecimals(positionUnrealizedPnls, scale).scaled;
    const totalScaled = walletScaled + upnlScaled;

    const walletBalanceExact = fromScaledBigInt(walletScaled, scale);
    const unrealizedPnlExact = fromScaledBigInt(upnlScaled, scale);
    const totalEquityExact = fromScaledBigInt(totalScaled, scale);
    const totalRounded = roundScaledBigInt(totalScaled, scale, displayDecimals);

    return {
      walletBalanceExact,
      walletBalanceUsdt: Number(walletBalanceExact),
      unrealizedPnlExact,
      unrealizedPnlUsdt: Number(unrealizedPnlExact),
      totalEquityExact,
      totalEquityUsdt: Number(fromScaledBigInt(totalRounded, displayDecimals))
    };
  }

  const decimal = {
    normalizeDecimalString,
    toScaledBigInt,
    fromScaledBigInt,
    roundScaledBigInt,
    sumDecimals,
    roundDecimal,
    computeTotalAccountEquity
  };

  // =========================================================================
  // PRIVACY MODE REJECTION & DETECTION HELPERS
  // =========================================================================
  class AsterPrivacyModeError extends Error {
    constructor(reason = "Account Privacy aktif pada akun Aster DEX") {
      super(reason);
      this.name = "AsterPrivacyModeError";
      this.code = "PRIVACY_MODE_ACTIVE";
      this.isPrivacyMode = true;
      this.reason = reason;
    }
  }

  function isPrivacyRejectionMessage(msg) {
    return /privacy|shielded|private\s*account|accountprivacy|hidden\s*by\s*user|viewer\s*pass/i.test(String(msg || ""));
  }

  function isPrivacyEnabledValue(val) {
    if (val === true) return true;
    const norm = String(val || "").trim().toLowerCase();
    return norm === "enabled" || norm === "true" || norm === "active" || norm === "on" || norm === "private" || norm === "shielded";
  }

  function sortTxsDescending(txs) {
    return (Array.isArray(txs) ? txs : []).slice().sort((a, b) => {
      const ba = Number(a && a.blockNumber || 0);
      const bb = Number(b && b.blockNumber || 0);
      if (bb !== ba) return bb - ba;
      return Number(b && b.timestamp || 0) - Number(a && a.timestamp || 0);
    });
  }

  function detectPrivacyMode(txs, prevCache = null) {
    const sortedTxs = sortTxsDescending(txs);
    const privacyTxs = sortedTxs.filter(
      (x) => String(x && x.action || "").toLowerCase() === "changeprivacymode"
    );

    const hashSet = new Set(
      prevCache && Array.isArray(prevCache.privacyTxHashes)
        ? prevCache.privacyTxHashes.filter(Boolean)
        : []
    );
    privacyTxs.forEach((x) => {
      if (x && x.hash) hashSet.add(String(x.hash));
    });

    const totalCount = Math.max(hashSet.size, privacyTxs.length);
    if (!privacyTxs.length && totalCount === 0) {
      return {
        detected: false,
        count: 0,
        windowCount: 0,
        isEnabled: false,
        latestTimestamp: null,
        hashes: [],
        flag: null
      };
    }

    const latestPriv = privacyTxs[0] || null;
    const dataObj = latestPriv && latestPriv.data;
    const statusRaw = latestPriv
      ? ((dataObj && dataObj.isPrivacy !== undefined)
        ? dataObj.isPrivacy
        : ((dataObj && (dataObj.status || dataObj.privacy || dataObj.enabled))
          || latestPriv.status
          || ""))
      : "";
    const isEnabled = latestPriv ? isPrivacyEnabledValue(statusRaw) : false;
    const flag = isEnabled
      ? `Privacy Mode Active (${totalCount}x)`
      : `PrivacyMode diubah (${totalCount}x)`;

    return {
      detected: true,
      count: totalCount,
      windowCount: privacyTxs.length,
      isEnabled,
      latestTimestamp: latestPriv && latestPriv.timestamp ? Number(latestPriv.timestamp) : null,
      hashes: Array.from(hashSet),
      flag
    };
  }

  // =========================================================================
  // ASTER DEX PUBLIC RPC (CANONICAL USDT: WALLET BALANCE + UNREALIZED PNL)
  // =========================================================================
  async function fetchAsterDexBalance(walletAddress) {
    const cleanWallet = String(walletAddress || "").trim();
    if (!GC.utils.isValidWallet(cleanWallet)) {
      throw new Error("Format wallet tidak valid (harus 0x + 40 karakter hex)");
    }

    const rpcUrl = (GC.config && GC.config.ASTER_DEX_RPC_API) || "https://tapi.asterdex.com/info";
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 20000) : null;

    let res;
    try {
      res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "aster_getBalance",
          params: [cleanWallet, "latest"]
        }),
        signal: controller ? controller.signal : undefined
      });
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error("Timeout saat menghubungi Aster DEX RPC (20 detik)");
      }
      throw err;
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }

    if (!res.ok) {
      let bodyText = "";
      try {
        bodyText = typeof res.text === "function" ? await res.text() : "";
      } catch {}
      if (res.status === 401 || res.status === 403 || res.status === 451 || isPrivacyRejectionMessage(bodyText)) {
        throw new AsterPrivacyModeError(`API Aster DEX menolak akses (HTTP ${res.status}) — Privacy Mode aktif`);
      }
      throw new Error(`HTTP ${res.status} dari Aster DEX RPC`);
    }

    const data = await res.json();
    if (data && data.error) {
      const errMsg = typeof data.error === "string"
        ? data.error
        : (data.error.message || JSON.stringify(data.error));
      if (isPrivacyRejectionMessage(errMsg) || data.error.code === 403 || data.error.code === -32003) {
        throw new AsterPrivacyModeError(`Aster DEX RPC menolak akses: ${errMsg}`);
      }
      throw new Error(`Aster DEX RPC error: ${errMsg}`);
    }

    const result = data && (data.result || data);
    if (!result || typeof result !== "object") {
      throw new Error("Data akun tidak ditemukan di Aster DEX RPC");
    }

    if (isPrivacyEnabledValue(result.accountPrivacy)) {
      throw new AsterPrivacyModeError("Account Privacy aktif di Aster DEX (accountPrivacy: enabled)");
    }

    const perpAssets = Array.isArray(result.perpAssets) ? result.perpAssets : [];
    const usdtAsset = perpAssets.find((a) => String(a && a.asset || "").toUpperCase() === "USDT");
    // Gunakan walletBalance (bukan availableBalance / available margin) sesuai aturan Total Account Equity
    const rawWalletBalance = usdtAsset ? (usdtAsset.walletBalance ?? "0") : "0";

    const rawGroups = Array.isArray(result.positions) ? result.positions : [];
    const flatPositions = [];
    for (let i = 0; i < rawGroups.length; i++) {
      const item = rawGroups[i];
      if (item && Array.isArray(item.positions)) {
        for (let j = 0; j < item.positions.length; j++) {
          flatPositions.push(item.positions[j]);
        }
      } else if (item && typeof item === "object") {
        flatPositions.push(item);
      }
    }

    const usdtUpnlValues = [];
    let openPositions = 0;
    const scale = getDecimalScale();

    for (let i = 0; i < flatPositions.length; i++) {
      const pos = flatPositions[i];
      if (!pos) continue;
      const collateral = String(pos.collateral || "USDT").toUpperCase();
      if (collateral !== "USDT") continue;

      const rawAmt = pos.positionAmount ?? pos.positionAmt ?? "0";
      if (toScaledBigInt(rawAmt, scale) !== 0n) {
        openPositions++;
      }

      const rawUpnl = pos.unrealizedProfit ?? pos.unrealizedPnl ?? pos.unRealizedProfit ?? "0";
      usdtUpnlValues.push(rawUpnl);
    }

    const equityMetrics = computeTotalAccountEquity(rawWalletBalance, usdtUpnlValues);

    return {
      source: "dex_rpc",
      accountPrivacy: String(result.accountPrivacy || "disabled"),
      ...equityMetrics,
      openPositions,
      positionsCount: openPositions
    };
  }

  // =========================================================================
  // KONEKSI ASTER TESTNET EXPLORER (AUDIT ON-CHAIN & FALLBACK USDT)
  // =========================================================================
  async function fetchAsterUserDetails(walletAddress) {
    const cleanWallet = String(walletAddress || "").trim();
    if (!GC.utils.isValidWallet(cleanWallet)) {
      throw new Error("Format wallet tidak valid (harus 0x + 40 karakter hex)");
    }

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 20000) : null;

    let res;
    try {
      res = await fetch(GC.config.ASTER_EXPLORER_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ type: "userDetails", user: cleanWallet }),
        signal: controller ? controller.signal : undefined
      });
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error("Timeout saat menghubungi Aster Explorer (20 detik)");
      }
      throw err;
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }

    if (!res.ok) {
      let bodyText = "";
      try {
        bodyText = typeof res.text === "function" ? await res.text() : "";
      } catch {}
      if (res.status === 401 || res.status === 403 || res.status === 451 || isPrivacyRejectionMessage(bodyText)) {
        throw new AsterPrivacyModeError(`Aster Explorer menolak akses (HTTP ${res.status}) — Privacy Mode aktif`);
      }
      throw new Error(`HTTP ${res.status} dari Aster Explorer`);
    }

    const data = await res.json();
    if (data && data.error) {
      const errMsg = typeof data.error === "string" ? data.error : (data.error.message || JSON.stringify(data.error));
      if (isPrivacyRejectionMessage(errMsg)) {
        throw new AsterPrivacyModeError(`Aster Explorer menolak akses: ${errMsg}`);
      }
    }
    if (data && (isPrivacyEnabledValue(data.isPrivacy) || isPrivacyEnabledValue(data.accountPrivacy))) {
      throw new AsterPrivacyModeError("Privacy Mode aktif di Aster Testnet");
    }

    const txs = sortTxsDescending(Array.isArray(data && data.txs) ? data.txs : []);
    if (!data || !data.balanceDetails) {
      if (txs.length > 0) {
        return {
          accountPrivacyActive: true,
          privacyReason: "Account Privacy aktif di Aster Explorer (balanceDetails disembunyikan; butuh Viewer Pass)",
          usdt: null,
          usdtExact: null,
          aster: null,
          stake: 0,
          pendingDep: 0,
          txs,
          positions: [],
          openPositions: null,
          unrealizedPnlUsdt: null
        };
      }
      throw new Error("Wallet tidak ditemukan / belum bertransaksi di Aster Explorer");
    }

    const usdtExact = normalizeDecimalString(data.balanceDetails.USDT ?? "0");
    const usdt = roundUsdt(usdtExact);
    const aster = Number(data.balanceDetails.ASTER || 0);
    const stake = Number((data.staking && data.staking.totalStake) || 0);
    const pendingDep = Number((data.staking && data.staking.totalPendingDeposits) || 0);
    const positions = Array.isArray(data.positions) ? data.positions : [];

    const scale = getDecimalScale();
    const upnlValues = [];
    let openPositions = 0;
    for (let i = 0; i < positions.length; i++) {
      const pos = positions[i];
      if (!pos) continue;
      const rawAmt = pos.positionAmount ?? pos.positionAmt ?? pos.size ?? pos.amount ?? pos.qty ?? "0";
      if (toScaledBigInt(rawAmt, scale) !== 0n) {
        openPositions++;
      }
      const rawUpnl = pos.unrealizedProfit ?? pos.unrealizedPnl ?? pos.unRealizedProfit ?? pos.uPnl ?? "0";
      upnlValues.push(rawUpnl);
    }
    const unrealizedPnlUsdt = positions.length
      ? roundUsdt(sumDecimals(upnlValues, scale).exact)
      : null;

    return {
      accountPrivacyActive: false,
      usdt,
      usdtExact,
      aster,
      stake,
      pendingDep,
      txs,
      positions,
      openPositions,
      unrealizedPnlUsdt
    };
  }

  // =========================================================================
  // DUAL-ENDPOINT ORCHESTRATOR (CANONICAL USDT SSOT + PRIVACY GUARD)
  // =========================================================================
  async function fetchAsterAccountSnapshot(walletAddress) {
    const cleanWallet = String(walletAddress || "").trim();
    if (!GC.utils.isValidWallet(cleanWallet)) {
      throw new Error("Format wallet tidak valid (harus 0x + 40 karakter hex)");
    }

    const hasDexRpc = Boolean(GC.config && GC.config.ASTER_DEX_RPC_API);
    if (!hasDexRpc) {
      let explorer;
      try {
        explorer = await fetchAsterUserDetails(cleanWallet);
      } catch (err) {
        if (err && err.isPrivacyMode) {
          return {
            privacyModeActive: true,
            privacyReason: err.reason || err.message,
            usdtSource: "privacy_blocked",
            usdt: null,
            walletBalanceUsdt: null,
            unrealizedPnlUsdt: null,
            openPositions: null,
            aster: null,
            stake: 0,
            pendingDep: 0,
            txs: [],
            explorerUsdt: null
          };
        }
        throw err;
      }

      const explorerPrivacy = detectPrivacyMode(explorer.txs);
      if (explorer.accountPrivacyActive || explorerPrivacy.isEnabled) {
        return {
          privacyModeActive: true,
          privacyReason: explorer.privacyReason || "Privacy Mode aktif (ChangePrivacyMode: isPrivacy = true pada Aster Testnet)",
          usdtSource: "privacy_blocked",
          usdt: null,
          walletBalanceUsdt: null,
          unrealizedPnlUsdt: null,
          openPositions: null,
          aster: explorer.aster,
          stake: explorer.stake,
          pendingDep: explorer.pendingDep,
          txs: explorer.txs,
          positions: [],
          explorerUsdt: null
        };
      }

      return {
        privacyModeActive: false,
        privacyReason: null,
        usdtSource: "explorer_testnet",
        usdt: explorer.usdt,
        usdtExact: explorer.usdtExact,
        walletBalanceUsdt: explorer.usdt,
        unrealizedPnlUsdt: explorer.unrealizedPnlUsdt,
        openPositions: explorer.openPositions,
        positions: explorer.positions || [],
        aster: explorer.aster,
        stake: explorer.stake,
        pendingDep: explorer.pendingDep,
        txs: explorer.txs,
        explorerUsdt: explorer.usdt
      };
    }

    const [dexRes, explorerRes] = await Promise.allSettled([
      fetchAsterDexBalance(cleanWallet),
      fetchAsterUserDetails(cleanWallet)
    ]);

    const explorer = explorerRes.status === "fulfilled" ? explorerRes.value : null;
    const explorerPrivacy = explorer ? detectPrivacyMode(explorer.txs) : { detected: false, isEnabled: false };

    if (dexRes.status === "rejected" && dexRes.reason && dexRes.reason.isPrivacyMode) {
      return {
        privacyModeActive: true,
        privacyReason: dexRes.reason.reason || dexRes.reason.message,
        usdtSource: "privacy_blocked",
        usdt: null,
        walletBalanceUsdt: null,
        unrealizedPnlUsdt: null,
        openPositions: null,
        aster: explorer ? explorer.aster : null,
        stake: explorer ? explorer.stake : 0,
        pendingDep: explorer ? explorer.pendingDep : 0,
        txs: explorer ? explorer.txs : [],
        explorerUsdt: explorer ? roundUsdt(explorer.usdt) : null
      };
    }

    if (explorerRes.status === "rejected" && explorerRes.reason && explorerRes.reason.isPrivacyMode) {
      if (dexRes.status === "rejected") {
        return {
          privacyModeActive: true,
          privacyReason: explorerRes.reason.reason || explorerRes.reason.message,
          usdtSource: "privacy_blocked",
          usdt: null,
          walletBalanceUsdt: null,
          unrealizedPnlUsdt: null,
          openPositions: null,
          aster: null,
          stake: 0,
          pendingDep: 0,
          txs: [],
          explorerUsdt: null
        };
      }
    }

    if (dexRes.status === "fulfilled") {
      const dex = dexRes.value;
      return {
        privacyModeActive: false,
        privacyReason: null,
        usdtSource: "dex_rpc",
        usdt: dex.totalEquityUsdt,
        usdtExact: dex.totalEquityExact,
        walletBalanceUsdt: dex.walletBalanceUsdt,
        walletBalanceExact: dex.walletBalanceExact,
        unrealizedPnlUsdt: dex.unrealizedPnlUsdt,
        unrealizedPnlExact: dex.unrealizedPnlExact,
        openPositions: dex.openPositions,
        aster: explorer ? explorer.aster : null,
        stake: explorer ? explorer.stake : 0,
        pendingDep: explorer ? explorer.pendingDep : 0,
        txs: explorer ? explorer.txs : [],
        explorerUsdt: explorer ? roundUsdt(explorer.usdt) : null,
        explorerError: explorerRes.status === "rejected" ? String(explorerRes.reason && (explorerRes.reason.message || explorerRes.reason)) : null
      };
    }

    if (explorer) {
      if (explorerPrivacy.isEnabled) {
        return {
          privacyModeActive: true,
          privacyReason: "PrivacyMode ENABLED terdeteksi di riwayat on-chain & DEX API tidak mengembalikan saldo",
          usdtSource: "privacy_blocked",
          usdt: null,
          walletBalanceUsdt: null,
          unrealizedPnlUsdt: null,
          openPositions: null,
          aster: explorer.aster,
          stake: explorer.stake,
          pendingDep: explorer.pendingDep,
          txs: explorer.txs,
          explorerUsdt: roundUsdt(explorer.usdt)
        };
      }

      const fallbackUsdt = roundUsdt(explorer.usdt);
      return {
        privacyModeActive: false,
        privacyReason: null,
        usdtSource: "explorer_fallback",
        usdt: fallbackUsdt,
        usdtExact: fromScaledBigInt(toScaledBigInt(fallbackUsdt, getDecimalScale()), getDecimalScale()),
        walletBalanceUsdt: roundUsdt(explorer.usdt),
        walletBalanceExact: normalizeDecimalString(explorer.usdt),
        unrealizedPnlUsdt: 0,
        unrealizedPnlExact: "0.00000000",
        openPositions: null,
        aster: explorer.aster,
        stake: explorer.stake,
        pendingDep: explorer.pendingDep,
        txs: explorer.txs,
        explorerUsdt: fallbackUsdt,
        dexError: String(dexRes.reason && (dexRes.reason.message || dexRes.reason) || "DEX RPC tidak terjangkau")
      };
    }

    throw (dexRes.reason || explorerRes.reason || new Error("Gagal terhubung ke Aster DEX RPC maupun Explorer"));
  }

  function evaluateExplorerAudit(trader, details) {
    const faucetFlags = [];
    const prev = auditCache[trader.id];
    const asterCap = GC.config.FAUCET_ASTER_CAP;

    if (typeof details.aster === "number") {
      if (details.aster > asterCap + 0.05) {
        const estFaucet = (details.aster / asterCap).toFixed(1);
        faucetFlags.push(`ASTER ${details.aster.toFixed(2)} (~${estFaucet}x Faucet)`);
      } else if (prev && typeof prev.aster === "number" && details.aster > prev.aster + 0.05) {
        faucetFlags.push(`ASTER Naik +${(details.aster - prev.aster).toFixed(2)}`);
      }
    }

    const txs = sortTxsDescending(details.txs);
    const faucetTxs = txs.filter((x) => /faucet|claim/i.test(String(x && x.action || "")));
    if (faucetTxs.length > 1) {
      faucetFlags.push(`Tx Faucet: ${faucetTxs.length}x`);
    }

    if ((details.stake || 0) > 0 || (details.pendingDep || 0) > 0) {
      faucetFlags.push("Staking Aktif");
    }

    const privacy = detectPrivacyMode(txs, prev);
    const privacyModeActive = Boolean(details.privacyModeActive || privacy.isEnabled);
    const privacyChangeCount = Math.max(
      privacy.count,
      Number(trader.privacyChanges || 0),
      Number((prev && prev.privacyChangeCount) || 0)
    );

    const flags = faucetFlags.slice();
    if (privacyModeActive) {
      flags.push(privacyChangeCount > 0 ? `Privacy Mode Active (${privacyChangeCount}x)` : "Privacy Mode Active");
    } else if (privacyChangeCount > 0) {
      flags.push(`PrivacyMode diubah (${privacyChangeCount}x)`);
    }

    const orderTxs = txs.filter(
      (x) => String(x && x.action || "").toLowerCase() === "placeorder"
    );

    const preservedUsdt = typeof details.usdt === "number" ? details.usdt : (prev ? prev.usdt : null);
    const preservedAster = typeof details.aster === "number" ? details.aster : (prev ? prev.aster : null);
    const latestTxTimestamp = txs.length && txs[0].timestamp ? Number(txs[0].timestamp) : (prev ? prev.latestTxTimestamp || null : null);

    auditCache[trader.id] = {
      aster: preservedAster,
      usdt: preservedUsdt,
      walletBalanceUsdt: typeof details.walletBalanceUsdt === "number" ? details.walletBalanceUsdt : null,
      unrealizedPnlUsdt: typeof details.unrealizedPnlUsdt === "number" ? details.unrealizedPnlUsdt : null,
      usdtSource: details.usdtSource || (typeof details.usdt === "number" ? "explorer_legacy" : null),
      openPositions: typeof details.openPositions === "number" ? details.openPositions : null,
      stake: details.stake || 0,
      orderCount: orderTxs.length,
      faucetFlags,
      privacyModeActive,
      privacyChangeCount,
      privacyTxHashes: privacy.hashes,
      privacyReason: details.privacyReason || null,
      dexError: details.dexError || null,
      latestTxTimestamp,
      flags,
      lastError: null,
      syncedAt: new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    };
    saveAuditCache();
    return auditCache[trader.id];
  }

  function getFaucetReasons(trader) {
    const reasons = [];
    const h = GC.utils.getRawSortedHistory(trader);
    if (h.length >= 2) {
      const last = Number(h[h.length - 1].value);
      const prev = Number(h[h.length - 2].value);
      if ((last - prev) >= 850) {
        reasons.push(`Lonjakan +${GC.utils.fmtUsd(last - prev)}`);
      }
    }
    const cached = auditCache[trader.id];
    if (cached) {
      if (Array.isArray(cached.faucetFlags)) {
        reasons.push(...cached.faucetFlags);
      } else if (Array.isArray(cached.flags)) {
        // Kompatibilitas cache lama: abaikan label Privacy Mode agar tidak tercampur ke badge Faucet
        reasons.push(...cached.flags.filter((f) => !/privacy/i.test(String(f))));
      }
    }
    return reasons;
  }

  function getPrivacySummary(trader) {
    const cached = auditCache[trader.id];
    const active = Boolean(trader.privacyMode || (cached && cached.privacyModeActive));
    const changeCount = Math.max(
      Number(trader.privacyChanges || 0),
      Number((cached && cached.privacyChangeCount) || 0)
    );
    return {
      active,
      changeCount,
      reason: (cached && cached.privacyReason) || null
    };
  }

  function getSuspiciousReasons(trader) {
    const reasons = getFaucetReasons(trader);
    const priv = getPrivacySummary(trader);
    if (priv.active) {
      reasons.push(priv.changeCount > 0 ? `Privacy Mode Active (${priv.changeCount}x)` : "Privacy Mode Active");
    } else if (priv.changeCount > 0) {
      reasons.push(`PrivacyMode diubah (${priv.changeCount}x)`);
    }
    return reasons;
  }

  function recordSyncError(traderId, errMsg) {
    const prev = auditCache[traderId] || {};
    auditCache[traderId] = {
      ...prev,
      lastError: String(errMsg || "Gagal terhubung ke Aster API"),
      syncedAt: new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    };
    saveAuditCache();
  }

  async function syncSingleTraderFromExplorer(trader, round, { reloadAfter = true, preRankMap = null } = {}) {
    try {
      const snapshot = await fetchAsterAccountSnapshot(trader.wallet);
      const auditInfo = evaluateExplorerAudit(trader, snapshot);

      if (snapshot.privacyModeActive) {
        if (GC.supabase && typeof GC.supabase.updateTraderPrivacyMode === "function") {
          await GC.supabase.updateTraderPrivacyMode(trader.id, true, auditInfo.privacyChangeCount);
        }
        if (reloadAfter) {
          await GC.supabase.loadFromSupabase({ refreshAdmin: true });
        }
        return {
          newEq: Number(trader.equity),
          auditInfo,
          privacyModeActive: true,
          privacyChangeCount: auditInfo.privacyChangeCount,
          skippedEquityUpdate: true,
          usdtSource: snapshot.usdtSource
        };
      }

      const newEq = roundUsdt(snapshot.usdt);
      const prevEq = Number(trader.equity);

      let newPrevRank = trader.prevRank;
      if (preRankMap && preRankMap.has(trader.id)) {
        newPrevRank = preRankMap.get(trader.id);
      } else {
        const prevOrder = GC.utils.getByStatusSorted(round, "Active");
        const prevIdx = prevOrder.findIndex((x) => x.id === trader.id);
        if (prevIdx >= 0) newPrevRank = prevIdx + 1;
      }

      const insertSnapshot = newEq !== prevEq || !trader.history || !trader.history.length;
      const resolvedOpenPositions = (snapshot.usdtSource === "dex_rpc" || (Array.isArray(snapshot.positions) && snapshot.positions.length > 0))
        ? snapshot.openPositions
        : undefined;
      await GC.supabase.updateTraderSyncedEquity(trader.id, {
        equity: newEq,
        prevRank: newPrevRank,
        openPositions: resolvedOpenPositions,
        privacyMode: false,
        privacyChanges: auditInfo.privacyChangeCount,
        insertSnapshot
      });

      if (reloadAfter) {
        await GC.supabase.loadFromSupabase({ refreshAdmin: true });
      }
      return {
        newEq,
        auditInfo,
        privacyModeActive: false,
        privacyChangeCount: auditInfo.privacyChangeCount,
        usdtSource: snapshot.usdtSource,
        unrealizedPnlUsdt: snapshot.unrealizedPnlUsdt
      };
    } catch (err) {
      recordSyncError(trader.id, err.message || err);
      if (reloadAfter && GC.admin && typeof GC.admin.renderAdminTraderCards === "function") {
        GC.admin.renderAdminTraderCards();
      }
      throw err;
    }
  }

  function formatAutoSyncInterval(seconds) {
    const sec = Math.max(0, Math.round(Number(seconds) || 0));
    if (sec === 0) return { short: "Off", long: "dimatikan" };
    if (sec < 60) return { short: `${sec}s`, long: `${sec} detik` };
    if (sec % 60 === 0) return { short: `${sec / 60}m`, long: `${sec / 60} menit` };
    return { short: `${sec}s`, long: `${sec} detik` };
  }

  function formatCountdownShort(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    if (totalSec >= 60) {
      const m = Math.floor(totalSec / 60);
      const s = totalSec % 60;
      return `${m}m ${String(s).padStart(2, "0")}s`;
    }
    return `${totalSec}s`;
  }

  function updateAutoSyncBadge() {
    const badge = document.getElementById("autoSyncFooterBadge");
    const toolbar = typeof document.querySelector === "function"
      ? document.querySelector("#tabUpdate .sync-toolbar")
      : null;

    if (toolbar && toolbar.classList) {
      toolbar.classList.toggle("is-syncing", isSyncing);
    }

    if (!badge) return;
    if (autoSyncIntervalSec <= 0 || !GC.runtime.currentUser) {
      badge.style.display = "none";
      if (badge.classList) {
        badge.classList.remove("is-active");
        badge.classList.remove("is-syncing");
      }
      return;
    }

    badge.style.display = "inline-flex";
    if (badge.classList) badge.classList.add("is-active");
    const label = formatAutoSyncInterval(autoSyncIntervalSec).short;

    if (isSyncing) {
      if (badge.classList) badge.classList.add("is-syncing");
      badge.textContent = `Auto-Sync ${label} · Syncing...`;
    } else {
      if (badge.classList) badge.classList.remove("is-syncing");
      const rem = Math.max(0, autoSyncNextRunAt - Date.now());
      badge.textContent = `Auto-Sync ${label} · ${formatCountdownShort(rem)}`;
    }
  }

  function clearAutoSyncTimers() {
    if (autoSyncTimerId !== null) {
      clearTimeout(autoSyncTimerId);
      autoSyncTimerId = null;
    }
    if (autoSyncCountdownId !== null) {
      clearInterval(autoSyncCountdownId);
      autoSyncCountdownId = null;
    }
  }

  function scheduleAutoSyncTick(gen, delayMs) {
    if (gen !== autoSyncGeneration || autoSyncIntervalSec <= 0) return;
    if (autoSyncTimerId !== null) {
      clearTimeout(autoSyncTimerId);
      autoSyncTimerId = null;
    }
    autoSyncNextRunAt = Date.now() + delayMs;
    autoSyncTimerId = setTimeout(() => {
      handleAutoSyncTick(gen);
    }, delayMs);
    updateAutoSyncBadge();
  }

  async function handleAutoSyncTick(gen) {
    if (gen !== autoSyncGeneration || autoSyncIntervalSec <= 0) return;
    if (!GC.runtime.currentUser || !GC.runtime.sb) {
      setAutoSyncInterval(0);
      return;
    }

    if (isSyncing) {
      skippedOverlapTicks++;
      updateAutoSyncBadge();
      if (activeSyncPromise) {
        activeSyncPromise.finally(() => {
          if (gen === autoSyncGeneration && autoSyncIntervalSec > 0) {
            scheduleAutoSyncTick(gen, autoSyncIntervalSec * 1000);
          }
        });
      } else {
        scheduleAutoSyncTick(gen, autoSyncIntervalSec * 1000);
      }
      return;
    }

    await runBatchExplorerSync({ silent: true });
    if (gen === autoSyncGeneration && autoSyncIntervalSec > 0) {
      scheduleAutoSyncTick(gen, autoSyncIntervalSec * 1000);
    }
  }

  async function runBatchExplorerSync({ silent = false } = {}) {
    if (isSyncing) {
      skippedOverlapTicks++;
      return { skipped: true, reason: "already_syncing" };
    }
    const round = GC.utils.getRound();
    if (!round || !GC.runtime.sb || !GC.runtime.currentUser) {
      return { skipped: true, reason: "unavailable" };
    }
    if (!round.traders.length) {
      if (!silent) GC.utils.showToast("Belum ada peserta di ronde ini untuk di-sync");
      return { skipped: true, reason: "empty" };
    }

    isSyncing = true;
    const btn = document.getElementById("syncAllExplorerBtn");
    const progressEl = document.getElementById("syncProgressText");
    if (btn) btn.disabled = true;
    updateAutoSyncBadge();

    activeSyncPromise = (async () => {
      const preOrder = GC.utils.getByStatusSorted(round, "Active");
      const preRankMap = new Map(preOrder.map((t, idx) => [t.id, idx + 1]));

      let okCount = 0;
      let privacyCount = 0;
      let failCount = 0;
      let flagCount = 0;

      try {
        for (let i = 0; i < round.traders.length; i++) {
          const t = round.traders[i];
          if (progressEl) {
            progressEl.textContent = `Menyinkronkan (${i + 1}/${round.traders.length}): ${t.handle}...`;
          }
          try {
            const res = await syncSingleTraderFromExplorer(t, round, {
              reloadAfter: false,
              preRankMap
            });
            if (res.privacyModeActive) {
              privacyCount++;
            } else {
              okCount++;
            }
            if (res.auditInfo && res.auditInfo.flags.length) flagCount++;
          } catch (err) {
            console.warn(`Sync gagal untuk ${t.handle}:`, err);
            failCount++;
          }
          await new Promise((r) => setTimeout(r, 180));
        }

        await GC.supabase.loadFromSupabase({ refreshAdmin: true });

        const nowStr = new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        if (progressEl) {
          progressEl.textContent = `Terakhir sync ${nowStr}: ${okCount} berhasil, ${privacyCount} Privacy Mode, ${failCount} gagal, ${flagCount} perlu cek faucet.`;
        }
        if (!silent) {
          const parts = [`${okCount} OK`];
          if (privacyCount) parts.push(`${privacyCount} Privacy Mode`);
          if (failCount) parts.push(`${failCount} gagal`);
          if (flagCount) parts.push(`${flagCount} peringatan`);
          GC.utils.showToast(`Sync selesai (${parts.join(", ")})`);
        }
        return { skipped: false, okCount, privacyCount, failCount, flagCount };
      } finally {
        isSyncing = false;
        activeSyncPromise = null;
        if (btn) btn.disabled = false;
        updateAutoSyncBadge();
      }
    })();

    return activeSyncPromise;
  }

  function setAutoSyncInterval(seconds) {
    autoSyncGeneration++;
    clearAutoSyncTimers();
    const sec = Math.max(0, Math.round(Number(seconds) || 0));

    if (sec > 0 && GC.runtime.currentUser) {
      autoSyncIntervalSec = sec;
      const gen = autoSyncGeneration;
      scheduleAutoSyncTick(gen, sec * 1000);
      autoSyncCountdownId = setInterval(() => {
        if (gen !== autoSyncGeneration || autoSyncIntervalSec <= 0) {
          clearAutoSyncTimers();
          return;
        }
        updateAutoSyncBadge();
      }, 1000);
    } else {
      autoSyncIntervalSec = 0;
      autoSyncNextRunAt = 0;
      updateAutoSyncBadge();
    }
  }

  function initAsterSyncUI() {
    const autoSel = document.getElementById("autoSyncIntervalSelect");
    if (autoSel) {
      autoSel.addEventListener("change", (e) => {
        const sec = Number(e.target.value) || 0;
        setAutoSyncInterval(sec);
        const label = formatAutoSyncInterval(sec).long;
        GC.utils.showToast(sec > 0 ? `Auto-Sync aktif tiap ${label}` : "Auto-Sync dimatikan");
      });
    }

    const syncBtn = document.getElementById("syncAllExplorerBtn");
    if (syncBtn) {
      syncBtn.addEventListener("click", () => {
        runBatchExplorerSync({ silent: false });
      });
    }
  }

  GC.aster = {
    decimal,
    AsterPrivacyModeError,
    getAuditCache,
    deleteAuditCache,
    roundUsdt,
    fetchAsterDexBalance,
    fetchAsterUserDetails,
    fetchAsterAccountSnapshot,
    detectPrivacyMode,
    evaluateExplorerAudit,
    getFaucetReasons,
    getPrivacySummary,
    getSuspiciousReasons,
    recordSyncError,
    syncSingleTraderFromExplorer,
    runBatchExplorerSync,
    setAutoSyncInterval,
    formatAutoSyncInterval,
    getAutoSyncState: () => ({
      active: autoSyncIntervalSec > 0,
      intervalSec: autoSyncIntervalSec,
      intervalMs: autoSyncIntervalSec * 1000,
      isSyncing,
      nextRunAt: autoSyncNextRunAt,
      skippedOverlapTicks,
      hasTimer: autoSyncTimerId !== null,
      hasCountdownTimer: autoSyncCountdownId !== null
    }),
    initAsterSyncUI
  };
})();
