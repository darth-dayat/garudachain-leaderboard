(() => {
  "use strict";

  const GC = (window.GC = window.GC || {});

  // =========================================================================
  // AUDIT CSV PARSER & VERIFIER (RFC-4180 QUOTED CSV + FILTER KICK-OFF)
  // =========================================================================
  function parseCsvLine(line) {
    const result = [];
    let current = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          current += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        result.push(current.trim());
        current = "";
      } else {
        current += ch;
      }
    }
    result.push(current.trim());
    return result;
  }

  function parseAsterCsv(text, { minTimeMs = null } = {}) {
    const cleanText = String(text || "").replace(/^\uFEFF/, "");
    const lines = cleanText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) {
      throw new Error("File CSV kosong atau tidak memiliki baris transaksi.");
    }

    const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
    const timeIdx = header.indexOf("time");
    const typeIdx = header.indexOf("type");
    const amountIdx = header.indexOf("amount");
    if (typeIdx === -1 || amountIdx === -1) {
      throw new Error("Format CSV tidak sesuai (kolom Type dan Amount tidak ditemukan).");
    }

    let netAster = 0;
    let netUsdt = 0;
    let commissionAster = 0;
    let realizedPnlUsdt = 0;
    let fundingUsdt = 0;
    let rowCount = 0;
    let skippedCount = 0;

    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      if (cols.length <= Math.max(typeIdx, amountIdx)) continue;

      if (minTimeMs !== null && timeIdx !== -1 && cols[timeIdx]) {
        const rowTimeMs = new Date(cols[timeIdx].replace(" ", "T")).getTime();
        if (!isNaN(rowTimeMs) && rowTimeMs < minTimeMs) {
          skippedCount++;
          continue;
        }
      }

      const rowType = cols[typeIdx];
      const parts = cols[amountIdx].split(/\s+/);
      const val = parseFloat(String(parts[0] || "").replace(/,/g, ""));
      const asset = (parts[1] || "").toUpperCase();
      if (isNaN(val)) continue;

      rowCount++;
      if (asset === "ASTER") {
        netAster += val;
        if (rowType.toLowerCase().includes("commission")) commissionAster += val;
      } else if (asset === "USDT") {
        netUsdt += val;
        if (rowType.toLowerCase().includes("realized")) realizedPnlUsdt += val;
        if (rowType.toLowerCase().includes("funding")) fundingUsdt += val;
      }
    }

    return { rowCount, skippedCount, netAster, netUsdt, commissionAster, realizedPnlUsdt, fundingUsdt };
  }

  function reconcileAuditMetrics(csvStats, liveDetails) {
    const asterCap = GC.config.FAUCET_ASTER_CAP;
    const usdtCap = GC.config.FAUCET_USDT_CAP;

    const impliedStartAster = liveDetails.aster - csvStats.netAster;
    const estFaucetClaims = Math.max(1, Math.round(impliedStartAster / asterCap));
    const asterDeviation = Math.abs(impliedStartAster - asterCap);
    const isCleanAster = asterDeviation <= 0.1;

    const fairRealizedUsdt = usdtCap + csvStats.netUsdt;
    const extraFaucetUsdt = Math.max(0, (estFaucetClaims - 1) * usdtCap);
    const fairTotalWithUpnl = liveDetails.usdt - extraFaucetUsdt;

    return {
      impliedStartAster,
      estFaucetClaims,
      asterDeviation,
      isCleanAster,
      fairRealizedUsdt,
      extraFaucetUsdt,
      fairTotalWithUpnl
    };
  }

  async function runAuditCsvVerification() {
    const round = GC.utils.getRound();
    const wallet = document.getElementById("auditWalletInput").value.trim();
    const fileInput = document.getElementById("auditCsvFile");
    const resultBox = document.getElementById("auditResultBox");
    const btn = document.getElementById("runAuditCsvBtn");

    if (!wallet) {
      GC.utils.showToast("Pilih peserta atau masukkan alamat wallet 0x... terlebih dahulu");
      return;
    }
    if (!fileInput.files || !fileInput.files.length) {
      GC.utils.showToast("Unggah file Transaction history (.csv) terlebih dahulu");
      return;
    }

    const customKickVal = document.getElementById("auditCustomKickoffInput").value;
    const useKickoffFilter = document.getElementById("auditFilterKickoffCheck").checked;
    let minTimeMs = null;
    if (useKickoffFilter) {
      if (round && round.startTime) {
        minTimeMs = new Date(round.startTime).getTime();
      } else if (customKickVal) {
        minTimeMs = new Date(customKickVal).getTime();
      } else {
        GC.utils.showToast("Pilih tanggal & jam Kick-Off terlebih dahulu atau matikan centang filter");
        return;
      }
    }

    btn.disabled = true;
    btn.textContent = "Memverifikasi...";

    try {
      const csvText = await fileInput.files[0].text();
      const csvStats = parseAsterCsv(csvText, { minTimeMs });
      const liveDetails = typeof GC.aster.fetchAsterAccountSnapshot === "function"
        ? await GC.aster.fetchAsterAccountSnapshot(wallet)
        : await GC.aster.fetchAsterUserDetails(wallet);

      const { esc, fmtUsd, shortWallet } = GC.utils;
      const asterCap = GC.config.FAUCET_ASTER_CAP;

      const matchedTrader = round
        ? round.traders.find((t) => String(t.wallet || "").trim().toLowerCase() === wallet.toLowerCase())
        : null;

      const skipNote = csvStats.skippedCount > 0
        ? ` &middot; ${csvStats.skippedCount} baris sebelum kick-off dilewati`
        : "";

      const quickActionsHtml = matchedTrader
        ? `
          <div class="audit-actions-bar">
            <span style="color:var(--muted);">Peserta terdaftar: <strong style="color:#fff;">${esc(matchedTrader.handle)}</strong> (Status saat ini: <strong id="auditLiveStatusText" style="color:var(--gold);">${esc(matchedTrader.status)}</strong>)</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn-mini audit-set-status" data-tid="${esc(matchedTrader.id)}" data-status="Active" style="color:var(--green);border-color:rgba(52,211,153,0.4);">Set Active</button>
              <button type="button" class="btn-mini audit-set-status" data-tid="${esc(matchedTrader.id)}" data-status="Under Review" style="color:var(--amber);border-color:rgba(245,158,11,0.4);">Set Under Review</button>
              <button type="button" class="btn-danger audit-set-status" data-tid="${esc(matchedTrader.id)}" data-status="Disqualified" style="padding:4px 9px;font-size:11px;">Set Disqualified</button>
            </div>
          </div>
        `
        : "";

      if (liveDetails.privacyModeActive) {
        const hasAster = typeof liveDetails.aster === "number";
        const asterSectionHtml = hasAster
          ? `
            <div>Saldo Explorer: <strong>${liveDetails.aster.toFixed(6)} ASTER</strong></div>
            <div>Total Komisi di CSV: <strong>${csvStats.commissionAster.toFixed(6)} ASTER</strong></div>
            <div style="margin-top:4px;color:var(--gold);">
              Modal Awal Terhitung: <strong>${(liveDetails.aster - csvStats.netAster).toFixed(4)} ASTER</strong> (Standar: 1,000.0000)
            </div>
          `
          : `<div style="color:var(--muted);">Saldo ASTER Explorer belum tersedia saat Privacy Mode aktif. Total Komisi CSV: <strong>${csvStats.commissionAster.toFixed(6)} ASTER</strong></div>`;

        resultBox.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding-bottom:10px;border-bottom:1px solid var(--border);">
            <div>Wallet: <strong style="color:var(--gold)">${esc(shortWallet(wallet))}</strong> (${csvStats.rowCount} baris mutasi CSV${skipNote})</div>
            <span class="privacy-pill" style="font-size:11.5px;padding:4px 10px;">Privacy Mode Active</span>
          </div>
          <div class="audit-grid">
            <div class="audit-metric">
              <div style="color:var(--muted);font-size:10.5px;">AUDIT TOKEN ASTER (KOMISI)</div>
              <div style="margin-top:4px;">${asterSectionHtml}</div>
            </div>
            <div class="audit-metric">
              <div style="color:var(--muted);font-size:10.5px;">AUDIT USDT (DEX API DITOLAK)</div>
              <div style="margin-top:4px;color:#e9d5ff;">
                ${esc(liveDetails.privacyReason || "API Aster DEX menolak membaca saldo/posisi karena Privacy Mode aktif.")}
              </div>
              <div style="margin-top:6px;">Realized PnL CSV: <strong>${csvStats.realizedPnlUsdt >= 0 ? "+" : ""}${csvStats.realizedPnlUsdt.toFixed(4)}</strong> &middot; Funding: <strong>${csvStats.fundingUsdt.toFixed(4)}</strong></div>
              <div style="margin-top:6px;padding-top:6px;border-top:1px dashed var(--border);color:var(--green);">
                Saldo Terealisasi Seharusnya ($1,000 + PnL): <strong>${fmtUsd(GC.config.FAUCET_USDT_CAP + csvStats.netUsdt)}</strong>
              </div>
            </div>
          </div>
          ${quickActionsHtml}
        `;
      } else {
        const {
          impliedStartAster,
          estFaucetClaims,
          isCleanAster,
          fairRealizedUsdt,
          extraFaucetUsdt,
          fairTotalWithUpnl
        } = reconcileAuditMetrics(csvStats, liveDetails);

        const verdictHtml = isCleanAster
          ? `<span class="ok-pill" style="font-size:11.5px;padding:4px 10px;">LOLOS AUDIT FAUCET (1x Klaim Valid)</span>`
          : `<span class="warn-pill" style="font-size:11.5px;padding:4px 10px;margin-left:0;">TERINDIKASI MULTI-FAUCET (~${(impliedStartAster / asterCap).toFixed(2)}x Klaim)</span>`;

        const extraFaucetNote = extraFaucetUsdt > 0
          ? `<div style="margin-top:4px;color:var(--amber);">Kelebihan Modal Faucet: <strong>+${fmtUsd(extraFaucetUsdt)}</strong> (~${estFaucetClaims}x klaim)</div>`
          : "";

        const hasAster = typeof liveDetails.aster === "number";
        const asterMetricHtml = hasAster
          ? `
            <div style="margin-top:4px;">Saldo Explorer: <strong>${liveDetails.aster.toFixed(6)} ASTER</strong></div>
            <div>Total Komisi di CSV: <strong>${csvStats.commissionAster.toFixed(6)} ASTER</strong></div>
            <div style="margin-top:4px;color:${isCleanAster ? "var(--green)" : "var(--amber)"};">
              Modal Awal Terhitung: <strong>${impliedStartAster.toFixed(4)} ASTER</strong> (Standar: 1,000.0000)
            </div>
          `
          : `<div style="margin-top:4px;color:var(--muted);">Saldo Explorer ASTER tidak tersedia saat ini. Total Komisi CSV: <strong>${csvStats.commissionAster.toFixed(6)} ASTER</strong></div>`;

        const isDexRpc = liveDetails.usdtSource === "dex_rpc";
        const isTestnetCanonical = liveDetails.usdtSource === "explorer_testnet";
        const usdtSourceLine = isDexRpc
          ? `Total Account Equity DEX (Wallet + uPnL): <strong>${fmtUsd(liveDetails.usdt)}</strong> <span style="color:var(--muted);">(Wallet: ${fmtUsd(liveDetails.walletBalanceUsdt)}, uPnL: ${liveDetails.unrealizedPnlUsdt >= 0 ? "+" : ""}${fmtUsd(liveDetails.unrealizedPnlUsdt)})</span>`
          : (isTestnetCanonical
            ? `Total Account Equity Aster Testnet (incl. uPnL): <strong>${fmtUsd(liveDetails.usdt)}</strong>`
            : `Saldo Explorer Fallback: <strong>${fmtUsd(liveDetails.usdt)}</strong>`);

        resultBox.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding-bottom:10px;border-bottom:1px solid var(--border);">
            <div>Wallet: <strong style="color:var(--gold)">${esc(shortWallet(wallet))}</strong> (${csvStats.rowCount} baris mutasi CSV${skipNote})</div>
            ${hasAster ? verdictHtml : `<span class="warn-pill" style="font-size:11.5px;padding:4px 10px;margin-left:0;">Explorer ASTER Offline (Hanya DEX RPC)</span>`}
          </div>
          <div class="audit-grid">
            <div class="audit-metric">
              <div style="color:var(--muted);font-size:10.5px;">AUDIT TOKEN ASTER (KOMISI)</div>
              ${asterMetricHtml}
            </div>
            <div class="audit-metric">
              <div style="color:var(--muted);font-size:10.5px;">AUDIT USDT (PERBANDINGAN MODAL $1,000)</div>
              <div style="margin-top:4px;">${usdtSourceLine}</div>
              <div>Realized PnL: <strong>${csvStats.realizedPnlUsdt >= 0 ? "+" : ""}${csvStats.realizedPnlUsdt.toFixed(4)}</strong> &middot; Funding: <strong>${csvStats.fundingUsdt.toFixed(4)}</strong></div>
              ${extraFaucetNote}
              <div style="margin-top:6px;padding-top:6px;border-top:1px dashed var(--border);color:var(--green);">
                Saldo Terealisasi Seharusnya ($1,000 + PnL): <strong>${fmtUsd(fairRealizedUsdt)}</strong>
              </div>
              <div style="margin-top:2px;color:var(--gold);">
                Estimasi Equity Seharusnya (incl. uPnL): <strong>${fmtUsd(fairTotalWithUpnl)}</strong>
              </div>
            </div>
          </div>
          ${quickActionsHtml}
        `;
      }
      resultBox.classList.add("show");

      resultBox.querySelectorAll(".audit-set-status").forEach((actionBtn) => {
        actionBtn.addEventListener("click", async () => {
          const tid = actionBtn.dataset.tid;
          const nextStatus = actionBtn.dataset.status;
          if (!GC.runtime.sb || !tid) return;
          actionBtn.disabled = true;
          try {
            await GC.supabase.updateTraderStatus(tid, nextStatus);
            const liveStatusEl = document.getElementById("auditLiveStatusText");
            if (liveStatusEl) liveStatusEl.textContent = nextStatus;
            await GC.supabase.loadFromSupabase({ refreshAdmin: true });
            GC.utils.showToast(`Status peserta diubah menjadi ${nextStatus}`);
          } catch (err) {
            GC.utils.showToast("Gagal mengubah status: " + (err.message || err));
          } finally {
            actionBtn.disabled = false;
          }
        });
      });
    } catch (err) {
      console.error(err);
      GC.utils.showToast("Gagal audit CSV: " + (err.message || err));
    } finally {
      btn.disabled = false;
      btn.textContent = "Hitung & Verifikasi Audit Sekarang";
    }
  }

  function initAuditCsvUI() {
    const traderSel = document.getElementById("auditTraderSelect");
    if (traderSel) {
      traderSel.addEventListener("change", (e) => {
        const opt = e.target.selectedOptions[0];
        if (opt && opt.dataset.wallet) {
          document.getElementById("auditWalletInput").value = opt.dataset.wallet;
        }
      });
    }

    const kickoffCheck = document.getElementById("auditFilterKickoffCheck");
    if (kickoffCheck) {
      kickoffCheck.addEventListener("change", (e) => {
        const round = GC.utils.getRound();
        document.getElementById("auditCustomKickoffWrap").style.display =
          (e.target.checked && (!round || !round.startTime)) ? "flex" : "none";
      });
    }

    const jumpBtn = document.getElementById("jumpToKickoffSettingsBtn");
    if (jumpBtn) {
      jumpBtn.addEventListener("click", () => {
        document.querySelector('[data-tab="tabSettings"]').click();
        document.getElementById("setStartTime").focus();
      });
    }

    const runBtn = document.getElementById("runAuditCsvBtn");
    if (runBtn) {
      runBtn.addEventListener("click", runAuditCsvVerification);
    }
  }

  GC.audit = {
    parseCsvLine,
    parseAsterCsv,
    reconcileAuditMetrics,
    runAuditCsvVerification,
    initAuditCsvUI
  };
})();
