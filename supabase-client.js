(() => {
  "use strict";

  const GC = (window.GC = window.GC || {});
  let adminModalCloseTimer = null;

  // =========================================================================
  // KONFIGURASI SUPABASE & KONSTANTA APLIKASI
  // =========================================================================
  const config = {
    SUPABASE_URL: "https://ddsrotfugraikjxkzmbi.supabase.co",
    SUPABASE_KEY: "sb_publishable_-xuourxcMFsT2KmAXn9r6g_8HCXUGP7",
    ASTER_EXPLORER_API: "https://explorer.asterdextestnet.com/explorer",
    ASTER_EXPLORER_WEB: "https://www.asterdex-testnet.com/en/explorer/address/",
    // ASTER_EXPLORER_API adalah endpoint resmi Aster Testnet yang mendukung CORS langsung dari browser.
    // ASTER_DEX_RPC_API (opsional) dapat diisi jika tersedia endpoint DEX RPC Testnet/proxy yang mendukung CORS.
    ASTER_DEX_RPC_API: null,
    CANONICAL_USDT_SOURCE: "explorer_testnet",
    USDT_DECIMAL_SCALE: 8,
    USDT_DISPLAY_DECIMALS: 2,
    FAUCET_USDT_CAP: 1000,
    FAUCET_ASTER_CAP: 1000,
    MAX_ROUNDS: 5,
    NEW_TEAM_SENTINEL: "__NEW_TEAM__",
    CREATE_REQ_TEAM_SENTINEL: "__CREATE_REQ_TEAM__",
    AUDIT_CACHE_KEY: "gc_aster_audit_cache_v2",
    PALETTE: [
      "#e0c184", "#38bdf8", "#facc15", "#c084fc", "#f472b6",
      "#4ade80", "#fb923c", "#e2e8f0", "#60a5fa", "#2dd4bf",
      "#a3e635", "#f87171"
    ],
    TEAM_COLORS: [
      { value: "#e0c184", label: "Champagne Gold" },
      { value: "#38bdf8", label: "Sky Blue" },
      { value: "#c084fc", label: "Violet" },
      { value: "#34d399", label: "Emerald" },
      { value: "#fb923c", label: "Amber Orange" },
      { value: "#f472b6", label: "Rose Pink" },
      { value: "#facc15", label: "Bright Yellow" },
      { value: "#2dd4bf", label: "Teal Cyan" },
      { value: "#f87171", label: "Coral Red" },
      { value: "#cbd5e1", label: "Silver Slate" }
    ]
  };

  const state = {
    activeRound: null,
    defaultRound: "round1",
    competitionFormat: "both",
    registrationUrl: "",
    roundOrder: [],
    rounds: {},
    pendingRegistrations: []
  };

  const runtime = {
    sb: null,
    currentUser: null,
    realtimeChannel: null,
    realtimeTimer: null,
    hasInitializedRound: false,
    hasStartTimeColumn: false,
    hasRegistrationUrlColumn: false,
    hasPrivacyModeColumn: false,
    hasPrivacyChangesColumn: false,
    hasPendingTable: true,
    lockedTraderId: null
  };

  // =========================================================================
  // UTILITAS BERSAMA & HARDENING INPUT CLIENT-SIDE
  // =========================================================================
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (m) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[m]));

  function sanitizeHexColor(hex, fallback = "#e0c184") {
    const clean = String(hex ?? "").trim();
    return /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(clean) ? clean : fallback;
  }

  const fmtUsd = (n) => "$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const shortWallet = (w) => w && w.length > 10 ? `${w.slice(0, 6)}...${w.slice(-4)}` : (w || "-");
  const isValidWallet = (w) => /^0x[a-fA-F0-9]{40}$/.test(String(w || "").trim());

  function isValidHttpUrl(u) {
    try {
      const parsed = new URL(String(u || "").trim());
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }

  function renderWalletHtml(wallet) {
    const clean = String(wallet || "").trim();
    if (isValidWallet(clean)) {
      return `<a class="wallet-mini" href="${config.ASTER_EXPLORER_WEB}${encodeURIComponent(clean)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()" title="Buka di Aster Testnet Explorer: ${esc(clean)}">${esc(shortWallet(clean))} &#8599;</a>`;
    }
    return `<span class="wallet-mini" title="${esc(clean)}">${esc(shortWallet(clean))}</span>`;
  }

  function renderProofLinksHtml(rawProof) {
    const text = String(rawProof || "").trim();
    if (!text) return `<span style="color:var(--muted);">Tidak ada lampiran</span>`;
    const parts = text.split(/[,\n]+/).map((p) => p.trim()).filter(Boolean);
    let linkIdx = 0;
    return parts.map((item) => {
      if (isValidHttpUrl(item)) {
        linkIdx++;
        return `<a class="proof-chip" href="${esc(item)}" target="_blank" rel="noopener noreferrer">Bukti #${linkIdx} &#8599;</a>`;
      }
      return `<span style="color:var(--text);">${esc(item)}</span>`;
    }).join(" ");
  }

  function buildColorOptionsHtml(selectedHex) {
    const safeSelected = sanitizeHexColor(selectedHex, "");
    const hasPreset = config.TEAM_COLORS.some((c) => c.value.toLowerCase() === safeSelected.toLowerCase());
    const list = hasPreset || !safeSelected
      ? config.TEAM_COLORS
      : [{ value: safeSelected, label: safeSelected }, ...config.TEAM_COLORS];
    return list.map((c) =>
      `<option value="${esc(c.value)}" ${String(c.value).toLowerCase() === safeSelected.toLowerCase() ? "selected" : ""}>${esc(c.label)}</option>`
    ).join("");
  }

  function hexToRgba(hex, alpha) {
    const clean = sanitizeHexColor(hex, "#e0c184").replace("#", "");
    const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
    const num = parseInt(full, 16);
    return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`;
  }

  function formatUnixTime(unixSec) {
    const d = new Date(unixSec * 1000);
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const day = String(d.getDate()).padStart(2, "0");
    const mon = months[d.getMonth()];
    const yr = String(d.getFullYear()).slice(-2);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${day} ${mon} '${yr} ${hh}:${mm}`;
  }

  function toDatetimeLocalValue(isoOrDate) {
    const dt = new Date(isoOrDate);
    return new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }

  function getRawSortedHistory(trader) {
    const raw = (trader.history && trader.history.length) ? trader.history : [];
    const map = new Map();
    raw.forEach((p) => {
      const t = Math.floor(Number(p.time));
      const v = Number(p.value);
      if (!isNaN(t) && !isNaN(v)) map.set(t, v);
    });
    return Array.from(map.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([time, value]) => ({ time, value }));
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 3200);
  }

  function showConfigAlert(htmlMsg) {
    const el = document.getElementById("configAlert");
    if (!el) return;
    if (!htmlMsg) {
      el.classList.remove("show");
      el.innerHTML = "";
      return;
    }
    el.innerHTML = htmlMsg;
    el.classList.add("show");
  }

  function setSyncBadge(text, colorVar) {
    const badge = document.getElementById("syncStatusBadge");
    if (!badge) return;
    badge.textContent = text;
    badge.style.color = colorVar || "var(--muted)";
    if (badge.classList) {
      badge.classList.toggle("is-live", colorVar === "var(--green)");
      badge.classList.toggle("is-warn", colorVar === "var(--amber)");
      badge.classList.toggle("is-err", colorVar === "var(--red)");
      badge.classList.toggle("is-loading", !colorVar);
    }
  }

  function getRound() {
    return state.rounds[state.activeRound] || null;
  }

  function getOrderedRounds() {
    return state.roundOrder.map((id) => state.rounds[id]).filter(Boolean);
  }

  function getByStatusSorted(round, status) {
    if (!round) return [];
    return round.traders
      .filter((t) => t.status === status)
      .sort((a, b) => b.equity - a.equity);
  }

  // =========================================================================
  // KONEKSI & MUAT DATA SUPABASE
  // =========================================================================
  function initSupabase() {
    if (!config.SUPABASE_KEY || config.SUPABASE_KEY.includes("TEMPEL_")) {
      showConfigAlert(
        "<strong>Langkah terakhir:</strong> Buka <code>supabase-client.js</code> di VS Code, cari baris <code>SUPABASE_KEY</code>, lalu tempel kunci <code>sb_publishable_...</code> dari Notepad di dalam tanda kutip. Simpan lalu refresh halaman ini."
      );
      setSyncBadge("Belum dikonfigurasi", "var(--amber)");
      const annEl = document.getElementById("announcementText");
      if (annEl) annEl.textContent = "Menunggu konfigurasi SUPABASE_KEY di file supabase-client.js.";
      return false;
    }

    if (typeof window.supabase === "undefined") {
      showConfigAlert("Gagal memuat library Supabase. Pastikan laptop terhubung ke internet lalu refresh halaman.");
      setSyncBadge("Offline", "var(--red)");
      return false;
    }

    runtime.sb = window.supabase.createClient(config.SUPABASE_URL, config.SUPABASE_KEY);
    return true;
  }

  async function loadPendingRegistrations() {
    if (!runtime.sb || !runtime.currentUser) {
      state.pendingRegistrations = [];
      updatePendingBadges();
      return;
    }
    try {
      const { data, error } = await runtime.sb
        .from("pending_registrations")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(300);

      if (error) {
        const msg = String(error.message || "").toLowerCase();
        if (msg.includes("does not exist") || msg.includes("could not find") || error.code === "42P01" || error.code === "PGRST205") {
          runtime.hasPendingTable = false;
          state.pendingRegistrations = [];
          updatePendingBadges();
          renderQueueAdmin();
          return;
        }
        throw error;
      }

      runtime.hasPendingTable = true;
      state.pendingRegistrations = data || [];
      updatePendingBadges();
      renderQueueAdmin();
    } catch (err) {
      console.error("Load pending_registrations error:", err);
    }
  }

  function updatePendingBadges() {
    const pendingCount = state.pendingRegistrations.filter((r) => r.status === "Pending").length;
    const tabBadge = document.getElementById("queueCountBadge");
    const crewBadge = document.getElementById("crewPendingBadge");

    if (runtime.currentUser && pendingCount > 0) {
      if (tabBadge) { tabBadge.textContent = pendingCount; tabBadge.style.display = "inline-flex"; }
      if (crewBadge) { crewBadge.textContent = pendingCount; crewBadge.style.display = "inline-flex"; }
    } else {
      if (tabBadge) tabBadge.style.display = "none";
      if (crewBadge) crewBadge.style.display = "none";
    }
  }

  async function loadFromSupabase({ refreshAdmin = true } = {}) {
    if (!runtime.sb) return;
    try {
      const [settingsRes, roundsRes, teamsRes, tradersRes, snapRes] = await Promise.all([
        runtime.sb.from("app_settings").select("*").eq("id", "main").maybeSingle(),
        runtime.sb.from("rounds").select("*").order("created_at", { ascending: true }),
        runtime.sb.from("teams").select("*").order("name", { ascending: true }),
        runtime.sb.from("traders").select("*"),
        runtime.sb.from("equity_snapshots").select("trader_id, recorded_at, equity").order("recorded_at", { ascending: false }).limit(1500)
      ]);

      const err = settingsRes.error || roundsRes.error || teamsRes.error || tradersRes.error || snapRes.error;
      if (err) throw err;

      if (roundsRes.data && roundsRes.data.length) {
        runtime.hasStartTimeColumn = Object.prototype.hasOwnProperty.call(roundsRes.data[0], "start_time");
      }
      if (settingsRes.data) {
        runtime.hasRegistrationUrlColumn = Object.prototype.hasOwnProperty.call(settingsRes.data, "registration_url");
      }
      if (tradersRes.data && tradersRes.data.length) {
        runtime.hasPrivacyModeColumn = Object.prototype.hasOwnProperty.call(tradersRes.data[0], "privacy_mode");
        runtime.hasPrivacyChangesColumn = Object.prototype.hasOwnProperty.call(tradersRes.data[0], "privacy_changes");
      }

      const snapshotsByTrader = {};
      (snapRes.data || []).reverse().forEach((s) => {
        if (!snapshotsByTrader[s.trader_id]) snapshotsByTrader[s.trader_id] = [];
        snapshotsByTrader[s.trader_id].push({
          time: Math.floor(new Date(s.recorded_at).getTime() / 1000),
          value: Number(s.equity)
        });
      });

      const teamsByRound = {};
      (teamsRes.data || []).forEach((tm) => {
        if (!teamsByRound[tm.round_id]) teamsByRound[tm.round_id] = [];
        teamsByRound[tm.round_id].push({
          id: tm.id,
          name: tm.name,
          color: sanitizeHexColor(tm.color, "#e0c184"),
          maxMembers: Number(tm.max_members || 4)
        });
      });

      const tradersByRound = {};
      (tradersRes.data || []).forEach((tr) => {
        if (!tradersByRound[tr.round_id]) tradersByRound[tr.round_id] = [];
        tradersByRound[tr.round_id].push({
          id: tr.id,
          handle: tr.handle,
          wallet: tr.wallet,
          teamId: tr.team_id || "",
          initialEquity: Number(tr.initial_equity || config.FAUCET_USDT_CAP),
          equity: Number(tr.equity || 0),
          prevRank: Number(tr.prev_rank || 1),
          volume: Number(tr.volume || 0),
          openPositions: Number(tr.open_positions || 0),
          status: tr.status || "Active",
          privacyMode: Boolean(tr.privacy_mode),
          privacyChanges: Number(tr.privacy_changes || 0),
          color: sanitizeHexColor(tr.color, "#e0c184"),
          history: snapshotsByTrader[tr.id] || []
        });
      });

      const sortedRounds = (roundsRes.data || []).slice().sort((a, b) => {
        const ta = new Date(a.created_at || 0).getTime();
        const tb = new Date(b.created_at || 0).getTime();
        if (Math.abs(ta - tb) > 2000) return ta - tb;
        return String(a.label || a.id).localeCompare(String(b.label || b.id), undefined, { numeric: true });
      });

      const roundsObj = {};
      const order = [];
      sortedRounds.forEach((r) => {
        order.push(r.id);
        roundsObj[r.id] = {
          id: r.id,
          label: r.label,
          announcement: r.announcement || "",
          startTime: r.start_time || null,
          endTime: r.end_time,
          minTeamVolume: Number(r.min_team_volume || 25000),
          teams: teamsByRound[r.id] || [],
          traders: tradersByRound[r.id] || []
        };
      });

      const settings = settingsRes.data || { active_round_id: order[0] || "round1", competition_format: "both", registration_url: "" };
      state.rounds = roundsObj;
      state.roundOrder = order;
      state.defaultRound = roundsObj[settings.active_round_id] ? settings.active_round_id : (order[0] || null);
      state.competitionFormat = settings.competition_format || "both";
      state.registrationUrl = String(settings.registration_url || "").trim();

      if (!runtime.hasInitializedRound || !state.rounds[state.activeRound]) {
        state.activeRound = state.defaultRound || order[0] || null;
        runtime.hasInitializedRound = true;
      }

      showConfigAlert("");
      if (GC.ui && typeof GC.ui.renderAll === "function") {
        GC.ui.renderAll({ refreshAdmin });
      }
      if (runtime.currentUser) {
        await loadPendingRegistrations();
      }
    } catch (e) {
      console.error("Supabase load error:", e);
      showConfigAlert(`<strong>Gagal memuat data Supabase:</strong> ${esc(e.message || e)}. Pastikan <code>SUPABASE_KEY</code> benar dan skrip SQL sudah dijalankan.`);
      setSyncBadge("Koneksi bermasalah", "var(--red)");
    }
  }

  function subscribeRealtime() {
    if (!runtime.sb || runtime.realtimeChannel) return;
    runtime.realtimeChannel = runtime.sb
      .channel("garudachain-leaderboard-live")
      .on("postgres_changes", { event: "*", schema: "public" }, (payload) => {
        if (payload && payload.table === "pending_registrations") {
          if (runtime.currentUser) loadPendingRegistrations();
          return;
        }
        clearTimeout(runtime.realtimeTimer);
        runtime.realtimeTimer = setTimeout(() => {
          const modalOpen = document.getElementById("adminModal").classList.contains("open");
          loadFromSupabase({ refreshAdmin: !modalOpen });
        }, 350);
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          setSyncBadge("Live · Cloud Sync", "var(--green)");
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setSyncBadge("Sync tertunda", "var(--amber)");
        }
      });
  }

  function updateAuthUI() {
    const btn = document.getElementById("openAdminBtn");
    const label = document.getElementById("crewBtnLabel");
    const loginGate = document.getElementById("loginGate");
    const adminContent = document.getElementById("adminContent");
    const emailText = document.getElementById("crewEmailText");

    if (runtime.currentUser) {
      btn.classList.add("logged-in");
      label.textContent = "Genesis Crew Panel";
      loginGate.style.display = "none";
      adminContent.style.display = "block";
      emailText.textContent = runtime.currentUser.email || "Genesis Crew";
      renderAdminPanel();
      loadPendingRegistrations();
    } else {
      if (GC.aster && typeof GC.aster.setAutoSyncInterval === "function") {
        GC.aster.setAutoSyncInterval(0);
      }
      const autoSel = document.getElementById("autoSyncIntervalSelect");
      if (autoSel) autoSel.value = "0";
      state.pendingRegistrations = [];
      updatePendingBadges();
      btn.classList.remove("logged-in");
      label.textContent = "Genesis Crew Login";
      loginGate.style.display = "block";
      adminContent.style.display = "none";
      emailText.textContent = "-";
    }
  }

  async function updateTraderSyncedEquity(traderId, { equity, prevRank, openPositions, privacyMode, privacyChanges, insertSnapshot = false }) {
    if (!runtime.sb) throw new Error("Supabase belum terhubung");
    const nowIso = new Date().toISOString();
    const updatePayload = {
      equity,
      prev_rank: prevRank,
      updated_at: nowIso
    };
    if (typeof openPositions === "number" && Number.isFinite(openPositions)) {
      updatePayload.open_positions = openPositions;
    }
    if (runtime.hasPrivacyModeColumn && typeof privacyMode === "boolean") {
      updatePayload.privacy_mode = privacyMode;
    }
    if (runtime.hasPrivacyChangesColumn && typeof privacyChanges === "number" && Number.isFinite(privacyChanges)) {
      updatePayload.privacy_changes = privacyChanges;
    }
    const { error: upErr } = await runtime.sb
      .from("traders")
      .update(updatePayload)
      .eq("id", traderId);
    if (upErr) throw upErr;

    if (insertSnapshot) {
      const { error: snapErr } = await runtime.sb
        .from("equity_snapshots")
        .insert({
          trader_id: traderId,
          recorded_at: nowIso,
          equity
        });
      if (snapErr) throw snapErr;
    }
  }

  async function updateTraderPrivacyMode(traderId, isActive, privacyChanges) {
    if (!runtime.sb) return;
    const payload = { updated_at: new Date().toISOString() };
    let hasField = false;
    if (runtime.hasPrivacyModeColumn) {
      payload.privacy_mode = Boolean(isActive);
      hasField = true;
    }
    if (runtime.hasPrivacyChangesColumn && typeof privacyChanges === "number" && Number.isFinite(privacyChanges)) {
      payload.privacy_changes = privacyChanges;
      hasField = true;
    }
    if (!hasField) return;
    const { error } = await runtime.sb
      .from("traders")
      .update(payload)
      .eq("id", traderId);
    if (error) throw error;
  }

  async function updateTraderStatus(traderId, nextStatus) {
    if (!runtime.sb) throw new Error("Supabase belum terhubung");
    const { error } = await runtime.sb
      .from("traders")
      .update({ status: nextStatus, updated_at: new Date().toISOString() })
      .eq("id", traderId);
    if (error) throw error;
  }

  // =========================================================================
  // TAB ANTREAN GFORM (APPROVE / REJECT REAL-TIME)
  // =========================================================================
  function renderQueueAdmin() {
    const box = document.getElementById("queueListBox");
    const targetText = document.getElementById("queueTargetRoundText");
    const round = getRound();
    if (targetText) targetText.textContent = round ? round.label : "-";
    if (!box || !runtime.currentUser) return;

    if (!runtime.hasPendingTable) {
      box.innerHTML = `
        <div class="sub-box" style="border-color:rgba(245,158,11,0.45);">
          <div class="sub-box-title" style="color:var(--amber);">Tabel <code>pending_registrations</code> Belum Dibuat di Supabase</div>
          <p style="font-family:var(--mono);font-size:12px;color:var(--muted);">
            Jalankan skrip SQL Bagian 1 di Supabase SQL Editor terlebih dahulu, lalu klik <strong>Muat Ulang Antrean</strong>.
          </p>
        </div>
      `;
      return;
    }

    const filterStatus = document.getElementById("queueStatusFilter").value || "Pending";
    const list = state.pendingRegistrations.filter((r) => filterStatus === "all" || r.status === filterStatus);

    if (!list.length) {
      const label = filterStatus === "Pending" ? "menunggu persetujuan" : (filterStatus === "all" ? "tercatat" : filterStatus);
      box.innerHTML = `<p style="font-family:var(--mono);font-size:12px;color:var(--muted);padding:14px 0;">Belum ada pendaftar GForm dengan status <strong>${esc(label)}</strong>.</p>`;
      return;
    }

    const buildTeamOptionsForQueue = (reqTeamName) => {
      const cleanReq = String(reqTeamName || "").trim();
      const teams = round ? round.teams : [];
      const matched = cleanReq
        ? teams.find((tm) => tm.name.trim().toLowerCase() === cleanReq.toLowerCase())
        : null;

      let html = `<option value="" ${!matched && !cleanReq ? "selected" : ""}>Solo (Tanpa Tim)</option>`;
      if (cleanReq && !matched) {
        html += `<option value="${config.CREATE_REQ_TEAM_SENTINEL}" selected>+ Buat &amp; Masukkan ke Tim "${esc(cleanReq)}"</option>`;
      }
      html += teams.map((tm) =>
        `<option value="${esc(tm.id)}" ${matched && matched.id === tm.id ? "selected" : ""}>${esc(tm.name)}</option>`
      ).join("");
      return html;
    };

    box.innerHTML = list.map((reg) => {
      const handleDisp = reg.handle && reg.handle.startsWith("@") ? reg.handle : `@${reg.handle || "tanpa_nama"}`;
      const validAddr = isValidWallet(reg.wallet);
      const dupInRound = round
        ? round.traders.find((t) => String(t.wallet || "").trim().toLowerCase() === String(reg.wallet || "").trim().toLowerCase())
        : null;

      const statusBadge = reg.status === "Approved"
        ? `<span class="ok-pill">Approved</span>`
        : (reg.status === "Rejected"
          ? `<span class="err-pill">Rejected</span>`
          : `<span class="warn-pill" style="margin-left:0;">Pending</span>`);

      const walletWarning = !validAddr
        ? `<span class="err-pill" style="margin-left:6px;">Format Wallet Salah</span>`
        : (dupInRound && reg.status === "Pending"
          ? `<span class="warn-pill">Sudah ada di ${esc(round.label)} (${esc(dupInRound.handle)})</span>`
          : "");

      const submittedAt = reg.created_at ? formatUnixTime(Math.floor(new Date(reg.created_at).getTime() / 1000)) : "-";
      const reviewMeta = reg.reviewed_by
        ? ` &middot; Direview oleh <strong style="color:var(--gold)">${esc(reg.reviewed_by)}</strong>`
        : "";

      const actionBarHtml = reg.status === "Pending"
        ? `
          <div class="queue-approve-bar">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <label style="font-family:var(--mono);font-size:11px;color:var(--muted);">Tetapkan Tim:</label>
              <select class="inline-select queue-team-sel" style="color:var(--text);border-color:var(--border);font-weight:400;">
                ${buildTeamOptionsForQueue(reg.team_name)}
              </select>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn-mini btn-queue-check" style="padding:6px 10px;color:var(--gold);border-color:var(--gold-border);" ${!validAddr ? "disabled" : ""}>Cek Explorer</button>
              <button type="button" class="btn-primary btn-queue-approve" style="padding:6px 12px;font-size:11.5px;" ${!validAddr ? "disabled title='Wallet tidak valid'" : ""}>Setujui &rarr; Masuk ${esc(round ? round.label : "Ronde")}</button>
              <button type="button" class="btn-danger btn-queue-reject" style="padding:6px 10px;font-size:11.5px;">Tolak</button>
            </div>
          </div>
        `
        : `
          <div class="queue-approve-bar">
            <span style="font-family:var(--mono);font-size:11px;color:var(--muted);">
              Status akhir: <strong style="color:#fff;">${esc(reg.status)}</strong>${reviewMeta}
            </span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn-mini btn-queue-reopen">Kembalikan ke Pending</button>
              <button type="button" class="btn-danger btn-queue-del" style="padding:4px 9px;font-size:11px;">Hapus Riwayat</button>
            </div>
          </div>
        `;

      return `
        <div class="admin-card" data-reg-id="${esc(reg.id)}">
          <div class="admin-card-top">
            <div>
              ${statusBadge}
              <strong style="font-family:var(--mono);font-size:13px;color:#fff;margin-left:6px;">${esc(handleDisp)}</strong>
              <span style="margin-left:6px;">${renderWalletHtml(reg.wallet)}</span>
              ${walletWarning}
            </div>
            <span style="font-family:var(--mono);font-size:11px;color:var(--muted);">Masuk: ${esc(submittedAt)}</span>
          </div>

          <div class="queue-meta-grid">
            <div>Permintaan Tim: <strong style="color:#fff;">${esc(reg.team_name || "Solo")}</strong></div>
            <div>Kontak: <strong style="color:#fff;">${esc(reg.contact || "-")}</strong></div>
            <div style="grid-column:1 / -1;">Bukti Syarat: ${renderProofLinksHtml(reg.proof_url)}</div>
            ${reg.notes ? `<div style="grid-column:1 / -1;">Catatan GForm: <span style="color:var(--text);">${esc(reg.notes)}</span></div>` : ""}
          </div>

          <div class="radar-strip queue-explorer-preview" style="display:none;"></div>

          ${actionBarHtml}
        </div>
      `;
    }).join("");

    // Cek Explorer sebelum menyetujui (intip saldo USDT & ASTER)
    box.querySelectorAll(".btn-queue-check").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const card = btn.closest(".admin-card");
        const regId = card.dataset.regId;
        const reg = state.pendingRegistrations.find((x) => x.id === regId);
        const previewEl = card.querySelector(".queue-explorer-preview");
        if (!reg || !previewEl) return;

        btn.disabled = true;
        btn.textContent = "Mengecek...";
        previewEl.style.display = "flex";
        previewEl.innerHTML = `<span>Memeriksa saldo di Aster Testnet Explorer...</span>`;

        try {
          const d = await GC.aster.fetchAsterAccountSnapshot(reg.wallet);
          const asterBadge = typeof d.aster === "number"
            ? (d.aster > config.FAUCET_ASTER_CAP + 0.05
              ? `<span class="warn-pill" style="margin-left:0;">ASTER: ${d.aster.toFixed(2)} (~${(d.aster / config.FAUCET_ASTER_CAP).toFixed(1)}x Faucet!)</span>`
              : `<span class="ok-pill">ASTER: ${d.aster.toFixed(2)} (Aman)</span>`)
            : "";

          if (d.privacyModeActive) {
            previewEl.innerHTML = `
              <span class="privacy-pill">Privacy Mode Active</span>
              ${asterBadge}
              <span style="color:#e9d5ff;">${esc(d.privacyReason || "API Aster DEX menolak akses data akun")}</span>
            `;
          } else {
            const eqLabel = d.usdtSource === "dex_rpc"
              ? "Equity DEX"
              : (d.usdtSource === "explorer_testnet" ? "Equity Testnet" : "USDT Explorer (Fallback)");
            const upnlHtml = d.usdtSource === "dex_rpc" && typeof d.unrealizedPnlUsdt === "number"
              ? `<span>&middot;</span><span>Wallet: <strong style="color:var(--text);">${fmtUsd(d.walletBalanceUsdt)}</strong> / uPnL: <strong style="color:${d.unrealizedPnlUsdt >= 0 ? "var(--green)" : "var(--red)"}">${d.unrealizedPnlUsdt >= 0 ? "+" : ""}${fmtUsd(d.unrealizedPnlUsdt)}</strong></span>`
              : "";
            previewEl.innerHTML = `
              ${asterBadge}
              <span>${esc(eqLabel)}: <strong style="color:#fff;">${fmtUsd(d.usdt)}</strong></span>
              ${upnlHtml}
              <span>&middot;</span>
              <span>Total Tx: <strong style="color:var(--gold);">${d.txs.length}</strong></span>
            `;
          }
        } catch (err) {
          previewEl.innerHTML = `<span class="err-pill">Explorer</span> <span style="color:#fecaca;">${esc(err.message || err)}</span>`;
        } finally {
          btn.disabled = false;
          btn.textContent = "Cek Explorer";
        }
      });
    });

    // Setujui -> otomatis masukkan ke tabel traders & equity_snapshots
    box.querySelectorAll(".btn-queue-approve").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const card = btn.closest(".admin-card");
        const regId = card.dataset.regId;
        const reg = state.pendingRegistrations.find((x) => x.id === regId);
        if (!reg || !round || !runtime.sb) return;

        const cleanWallet = String(reg.wallet || "").trim();
        const duplicate = round.traders.find((t) => String(t.wallet || "").trim().toLowerCase() === cleanWallet.toLowerCase());
        if (duplicate) {
          showToast(`Wallet ini sudah terdaftar di ${round.label} atas nama ${duplicate.handle}`);
          return;
        }

        const teamChoice = card.querySelector(".queue-team-sel").value;
        const handleRaw = String(reg.handle || "").trim();
        const handle = handleRaw.startsWith("@") ? handleRaw : "@" + handleRaw;

        btn.disabled = true;
        btn.textContent = "Menyetujui...";

        try {
          let finalTeamId = teamChoice || null;

          if (teamChoice === config.CREATE_REQ_TEAM_SENTINEL && reg.team_name) {
            const newTeamId = "tm_" + Date.now();
            const colorObj = config.TEAM_COLORS[round.teams.length % config.TEAM_COLORS.length];
            const { error: tmErr } = await runtime.sb.from("teams").insert({
              id: newTeamId,
              round_id: round.id,
              name: reg.team_name.trim(),
              color: colorObj ? colorObj.value : "#e0c184",
              max_members: 4
            });
            if (tmErr) throw tmErr;
            finalTeamId = newTeamId;
          }

          const newTraderId = "u_" + Date.now();
          const traderColor = config.PALETTE[round.traders.length % config.PALETTE.length];

          const { error: trErr } = await runtime.sb.from("traders").insert({
            id: newTraderId,
            round_id: round.id,
            handle,
            wallet: cleanWallet,
            team_id: finalTeamId,
            initial_equity: config.FAUCET_USDT_CAP,
            equity: config.FAUCET_USDT_CAP,
            prev_rank: round.traders.length + 1,
            volume: 0,
            open_positions: 0,
            status: "Active",
            color: traderColor
          });
          if (trErr) throw trErr;

          const { error: snapErr } = await runtime.sb.from("equity_snapshots").insert({
            trader_id: newTraderId,
            recorded_at: new Date().toISOString(),
            equity: config.FAUCET_USDT_CAP
          });
          if (snapErr) throw snapErr;

          const { error: qErr } = await runtime.sb
            .from("pending_registrations")
            .update({
              status: "Approved",
              reviewed_by: runtime.currentUser ? runtime.currentUser.email : "Genesis Crew",
              reviewed_at: new Date().toISOString()
            })
            .eq("id", regId);
          if (qErr) throw qErr;

          await loadFromSupabase({ refreshAdmin: true });
          showToast(`${handle} disetujui & masuk ke ${round.label}!`);
        } catch (err) {
          console.error(err);
          showToast("Gagal menyetujui pendaftar: " + (err.message || err));
          btn.disabled = false;
          btn.textContent = `Setujui → Masuk ${round.label}`;
        }
      });
    });

    // Tolak pendaftar
    box.querySelectorAll(".btn-queue-reject").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const card = btn.closest(".admin-card");
        const regId = card.dataset.regId;
        const reg = state.pendingRegistrations.find((x) => x.id === regId);
        if (!reg || !runtime.sb) return;
        if (!confirm(`Tolak pendaftaran ${reg.handle}? Pendaftar ini tidak akan dimasukkan ke leaderboard.`)) return;

        btn.disabled = true;
        try {
          const { error } = await runtime.sb
            .from("pending_registrations")
            .update({
              status: "Rejected",
              reviewed_by: runtime.currentUser ? runtime.currentUser.email : "Genesis Crew",
              reviewed_at: new Date().toISOString()
            })
            .eq("id", regId);
          if (error) throw error;
          await loadPendingRegistrations();
          showToast(`${reg.handle} ditandai Ditolak`);
        } catch (err) {
          showToast("Gagal menolak: " + (err.message || err));
          btn.disabled = false;
        }
      });
    });

    // Kembalikan ke Pending
    box.querySelectorAll(".btn-queue-reopen").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const card = btn.closest(".admin-card");
        const regId = card.dataset.regId;
        if (!runtime.sb || !regId) return;
        btn.disabled = true;
        try {
          const { error } = await runtime.sb
            .from("pending_registrations")
            .update({ status: "Pending", reviewed_by: null, reviewed_at: null })
            .eq("id", regId);
          if (error) throw error;
          await loadPendingRegistrations();
          showToast("Dikembalikan ke antrean Pending");
        } catch (err) {
          showToast("Gagal mengubah status: " + (err.message || err));
          btn.disabled = false;
        }
      });
    });

    // Hapus permanen riwayat antrean
    box.querySelectorAll(".btn-queue-del").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const card = btn.closest(".admin-card");
        const regId = card.dataset.regId;
        if (!runtime.sb || !regId) return;
        if (!confirm("Hapus catatan antrean ini dari database? (Tidak menghapus peserta yang sudah masuk leaderboard)")) return;
        btn.disabled = true;
        try {
          const { error } = await runtime.sb.from("pending_registrations").delete().eq("id", regId);
          if (error) throw error;
          await loadPendingRegistrations();
          showToast("Riwayat antrean dihapus");
        } catch (err) {
          showToast("Gagal menghapus: " + (err.message || err));
          btn.disabled = false;
        }
      });
    });
  }

  // =========================================================================
  // PANEL ADMIN GENESIS CREW
  // =========================================================================
  function renderTeamsManageAdmin(round) {
    document.getElementById("teamsRoundName").textContent = round ? round.label : "-";
    document.getElementById("teamsManageCount").textContent = round ? round.teams.length : 0;
    const teamsBox = document.getElementById("teamsManageList");

    if (!round || !round.teams.length) {
      teamsBox.innerHTML = `<p style="font-family:var(--mono);font-size:12px;color:var(--muted);padding:6px 0;">Belum ada tim di ronde ini. Gunakan form di atas untuk membuat tim baru.</p>`;
      return;
    }

    teamsBox.innerHTML = round.teams.map((tm) => {
      const memberCount = round.traders.filter((t) => t.teamId === tm.id).length;
      return `
        <div class="team-edit-row" data-tid="${esc(tm.id)}">
          <div>
            <input type="text" class="inp-team-name" value="${esc(tm.name)}" title="Nama Tim" />
            <div style="font-family:var(--mono);font-size:10.5px;color:var(--muted);margin-top:3px;">
              Anggota terdaftar: ${memberCount} orang
            </div>
          </div>
          <input type="number" class="inp-team-max" value="${Number(tm.maxMembers || 4)}" min="1" max="50" title="Maks. Anggota" />
          <select class="inp-team-color" title="Warna Badge">
            ${buildColorOptionsHtml(tm.color)}
          </select>
          <div style="display:flex;gap:6px;">
            <button class="btn-primary btn-save-team" style="padding:6px 10px;font-size:11.5px;">Simpan</button>
            <button class="btn-danger btn-del-team" style="padding:6px 10px;font-size:11.5px;">Hapus</button>
          </div>
        </div>
      `;
    }).join("");

    teamsBox.querySelectorAll(".btn-save-team").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const row = btn.closest(".team-edit-row");
        const tid = row.dataset.tid;
        const name = row.querySelector(".inp-team-name").value.trim();
        const maxMembers = parseInt(row.querySelector(".inp-team-max").value, 10) || 4;
        const color = sanitizeHexColor(row.querySelector(".inp-team-color").value, "#e0c184");
        if (!name || !runtime.sb) return;

        btn.disabled = true;
        btn.textContent = "...";
        try {
          const { error } = await runtime.sb
            .from("teams")
            .update({ name, max_members: maxMembers, color })
            .eq("id", tid);
          if (error) throw error;
          await loadFromSupabase({ refreshAdmin: true });
          showToast(`Tim "${name}" diperbarui`);
        } catch (err) {
          showToast("Gagal memperbarui tim: " + (err.message || err));
          btn.disabled = false;
          btn.textContent = "Simpan";
        }
      });
    });

    teamsBox.querySelectorAll(".btn-del-team").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const row = btn.closest(".team-edit-row");
        const tid = row.dataset.tid;
        const tm = round.teams.find((x) => x.id === tid);
        if (!tm || !runtime.sb) return;
        if (!confirm(`Hapus tim "${tm.name}"? Peserta di tim ini tidak ikut terhapus dan otomatis menjadi Solo.`)) return;

        btn.disabled = true;
        try {
          const { error } = await runtime.sb.from("teams").delete().eq("id", tid);
          if (error) throw error;
          await loadFromSupabase({ refreshAdmin: true });
          showToast(`Tim "${tm.name}" dihapus`);
        } catch (err) {
          showToast("Gagal menghapus tim: " + (err.message || err));
          btn.disabled = false;
        }
      });
    });
  }

  function renderRoundsManageAdmin() {
    const orderedRounds = getOrderedRounds();
    const canDeleteRound = orderedRounds.length > 1;

    const roundsBox = document.getElementById("roundsListBox");
    roundsBox.innerHTML = orderedRounds.map((r) => {
      const isCurrent = r.id === state.activeRound;
      const isDefault = r.id === state.defaultRound;
      return `
        <div class="manage-item-row">
          <div>
            <strong style="color:${isCurrent ? "var(--gold)" : "#fff"};">${esc(r.label)}</strong>
            ${isDefault ? `<span class="default-pill">Default Publik</span>` : ""}
            <span style="color:var(--muted); margin-left:8px;">
              ${r.traders.length} peserta &middot; ${r.teams.length} tim
            </span>
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            ${!isCurrent ? `<button class="btn-mini btn-switch-round" data-rid="${esc(r.id)}">Kelola</button>` : `<span style="color:var(--green);font-size:11px;padding:4px 6px;">Sedang dibuka</span>`}
            <button class="btn-danger btn-del-round" data-rid="${esc(r.id)}" ${!canDeleteRound ? "disabled title='Minimal harus ada 1 ronde'" : ""}>Hapus</button>
          </div>
        </div>
      `;
    }).join("");

    roundsBox.querySelectorAll(".btn-switch-round").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeRound = btn.dataset.rid;
        runtime.lockedTraderId = null;
        if (GC.ui && typeof GC.ui.renderAll === "function") {
          GC.ui.renderAll({ refreshAdmin: true });
        }
        showToast(`Beralih mengelola ${getRound().label}`);
      });
    });

    roundsBox.querySelectorAll(".btn-del-round").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const rid = btn.dataset.rid;
        const target = state.rounds[rid];
        if (!target || orderedRounds.length <= 1 || !runtime.sb) return;
        if (!confirm(`Hapus permanen "${target.label}" beserta seluruh peserta (${target.traders.length}) dan tim (${target.teams.length}) di dalamnya?`)) return;

        btn.disabled = true;
        try {
          const fallback = orderedRounds.find((r) => r.id !== rid);
          if (state.defaultRound === rid && fallback) {
            const { error: setErr } = await runtime.sb
              .from("app_settings")
              .update({ active_round_id: fallback.id, updated_at: new Date().toISOString() })
              .eq("id", "main");
            if (setErr) throw setErr;
          }

          const { error: delErr } = await runtime.sb.from("rounds").delete().eq("id", rid);
          if (delErr) throw delErr;

          if (state.activeRound === rid && fallback) {
            state.activeRound = fallback.id;
          }
          await loadFromSupabase({ refreshAdmin: true });
          showToast(`${target.label} berhasil dihapus`);
        } catch (err) {
          console.error(err);
          showToast("Gagal menghapus ronde: " + (err.message || err));
          btn.disabled = false;
        }
      });
    });

    const labelInp = document.getElementById("newRoundLabel");
    if (!labelInp.value.trim()) {
      labelInp.placeholder = `Round ${orderedRounds.length + 1}`;
    }
    const addRoundBtn = document.getElementById("addRoundSubmitBtn");
    addRoundBtn.disabled = orderedRounds.length >= config.MAX_ROUNDS;
    addRoundBtn.textContent = orderedRounds.length >= config.MAX_ROUNDS
      ? `Maksimal ${config.MAX_ROUNDS} ronde tercapai`
      : "+ Buat Ronde Baru";
  }

  function renderAdminTraderCards() {
    const round = getRound();
    if (!round || !runtime.currentUser) return;

    const query = (document.getElementById("adminSearchInput").value || "").trim().toLowerCase();
    const filterMode = document.getElementById("adminFilterSelect").value || "all";

    const teamOptionsForRow = (currentTeamId) =>
      `<option value="" ${!currentTeamId ? "selected" : ""}>Solo (Tanpa Tim)</option>` +
      round.teams.map((tm) =>
        `<option value="${esc(tm.id)}" ${tm.id === currentTeamId ? "selected" : ""}>${esc(tm.name)}</option>`
      ).join("");

    const sorted = round.traders.slice().sort((a, b) => b.equity - a.equity);
    const filtered = sorted.filter((t) => {
      if (query) {
        const matchHandle = String(t.handle || "").toLowerCase().includes(query);
        const matchWallet = String(t.wallet || "").toLowerCase().includes(query);
        if (!matchHandle && !matchWallet) return false;
      }
      const faucetReasons = GC.aster && typeof GC.aster.getFaucetReasons === "function"
        ? GC.aster.getFaucetReasons(t)
        : (GC.aster ? GC.aster.getSuspiciousReasons(t) : []);
      const cached = GC.aster ? GC.aster.getAuditCache(t.id) : null;
      const priv = GC.aster && typeof GC.aster.getPrivacySummary === "function"
        ? GC.aster.getPrivacySummary(t)
        : { active: Boolean(t.privacyMode || (cached && cached.privacyModeActive)), changeCount: Number(t.privacyChanges || 0) };
      if (filterMode === "flagged") return faucetReasons.length > 0 || priv.active || priv.changeCount > 0;
      if (filterMode === "error") return Boolean(cached && cached.lastError);
      if (filterMode !== "all") return t.status === filterMode;
      return true;
    });

    const listEl = document.getElementById("adminTraderList");
    if (!sorted.length) {
      listEl.innerHTML = `<p style="font-family:var(--mono);font-size:12px;color:var(--muted);padding:12px 0;">Belum ada peserta di ${esc(round.label)}. Tambahkan lewat tab <strong>Antrean GForm</strong> atau <strong>Tambah Manual</strong>.</p>`;
      return;
    }
    if (!filtered.length) {
      listEl.innerHTML = `<p style="font-family:var(--mono);font-size:12px;color:var(--muted);padding:12px 0;">Tidak ada peserta yang cocok dengan pencarian/filter saat ini.</p>`;
      return;
    }

    listEl.innerHTML = filtered.map((t) => {
      const faucetReasons = GC.aster && typeof GC.aster.getFaucetReasons === "function"
        ? GC.aster.getFaucetReasons(t)
        : [];
      const cached = GC.aster ? GC.aster.getAuditCache(t.id) : null;
      const priv = GC.aster && typeof GC.aster.getPrivacySummary === "function"
        ? GC.aster.getPrivacySummary(t)
        : { active: Boolean(t.privacyMode || (cached && cached.privacyModeActive)), changeCount: Number(t.privacyChanges || 0), reason: null };

      const flagHtml = faucetReasons.length
        ? `<span class="warn-pill" title="${esc(faucetReasons.join(" | "))}">Cek Faucet? (${esc(faucetReasons[0])})</span>`
        : "";
      const privacyHtml = priv.active
        ? `<span class="privacy-pill" style="margin-left:6px;" title="${esc(priv.reason || "API Aster Explorer menyembunyikan saldo karena Privacy Mode aktif")}">Privacy Mode Active${priv.changeCount > 0 ? ` (${priv.changeCount}x)` : ""}</span>`
        : (priv.changeCount > 0
          ? `<span class="privacy-history-pill" style="margin-left:6px;" title="Jumlah transaksi ChangePrivacyMode yang tercatat">Privacy: ${priv.changeCount}x</span>`
          : "");

      let radarHtml = `
        <div class="radar-strip">
          <span>Belum di-sync dari Aster Explorer &middot; Klik <strong>Sync</strong> untuk tarik Equity Testnet, cek saldo ASTER, &amp; pantau Privacy Mode.</span>
        </div>
      `;

      if (priv.active) {
        const asterPart = cached && typeof cached.aster === "number"
          ? `<span class="${cached.aster > config.FAUCET_ASTER_CAP + 0.05 ? "warn-pill" : "ok-pill"}" style="margin-left:0;">ASTER: ${cached.aster.toFixed(2)}</span>`
          : "";
        const changePart = priv.changeCount > 0 ? `<span>&middot;</span><span>ChangePrivacyMode: <strong style="color:#d8b4fe">${priv.changeCount}x</strong></span>` : "";
        const syncPart = cached && cached.syncedAt ? `<span>&middot;</span><span>Sync: ${esc(cached.syncedAt)}</span>` : "";
        radarHtml = `
          <div class="radar-strip">
            <span class="privacy-pill">Privacy Mode Active</span>
            ${asterPart}
            ${changePart}
            <span style="color:#e9d5ff;">${esc(priv.reason || "Saldo disembunyikan oleh Aster Explorer (butuh Viewer Pass — equity tidak ditimpa)")}</span>
            ${syncPart}
          </div>
        `;
      } else if (cached && cached.lastError) {
        radarHtml = `
          <div class="radar-strip">
            <span class="err-pill">Sync Error</span>
            <span style="color:#fecaca;">${esc(cached.lastError)}</span>
            <span>&middot; ${esc(cached.syncedAt || "")}</span>
          </div>
        `;
      } else if (cached && (typeof cached.usdt === "number" || typeof cached.aster === "number")) {
        const asterPart = typeof cached.aster === "number"
          ? `<span class="${cached.aster > config.FAUCET_ASTER_CAP + 0.05 ? "warn-pill" : "ok-pill"}" style="margin-left:0;">ASTER: ${cached.aster.toFixed(2)}</span>`
          : "";
        const sourceLabel = cached.usdtSource === "dex_rpc"
          ? "Equity DEX"
          : (cached.usdtSource === "explorer_testnet" ? "Equity Testnet" : "USDT Explorer (Fallback)");
        const upnlPart = typeof cached.unrealizedPnlUsdt === "number"
          ? `<span>&middot;</span><span>uPnL: <strong style="color:${cached.unrealizedPnlUsdt >= 0 ? "var(--green)" : "var(--red)"}">${cached.unrealizedPnlUsdt >= 0 ? "+" : ""}${fmtUsd(cached.unrealizedPnlUsdt)}</strong></span>`
          : "";
        const privStatText = priv.changeCount > 0 ? `Public (${priv.changeCount}x ganti)` : "Public (0x)";
        radarHtml = `
          <div class="radar-strip">
            ${asterPart}
            <span>${esc(sourceLabel)}: <strong style="color:#fff">${fmtUsd(cached.usdt)}</strong></span>
            ${upnlPart}
            <span>&middot;</span>
            <span>Privacy: <strong style="color:${priv.changeCount > 0 ? "var(--gold)" : "var(--green)"}">${esc(privStatText)}</strong></span>
            <span>&middot;</span>
            <span>Order On-Chain: <strong style="color:var(--gold)">${Number(cached.orderCount || 0)} tx</strong></span>
            <span>&middot;</span>
            <span>Sync: ${esc(cached.syncedAt)}</span>
          </div>
        `;
      }

      return `
        <div class="admin-card" data-id="${esc(t.id)}">
          <div class="admin-card-top">
            <div>
              <span style="font-family:var(--mono);font-size:13px;font-weight:700;color:#fff;">${esc(t.handle)}</span>
              ${flagHtml}
              ${privacyHtml}
              <span style="margin-left:6px;">${renderWalletHtml(t.wallet)}</span>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn-mini btn-sync-row" style="padding:5px 10px;color:var(--gold);border-color:var(--gold-border);">Sync</button>
              <button class="btn-primary btn-save-row" style="padding:5px 12px;font-size:11.5px;">Simpan</button>
              <button class="btn-danger btn-del-row" style="padding:5px 10px;font-size:11.5px;">Hapus</button>
            </div>
          </div>
          ${radarHtml}
          <div class="admin-card-fields">
            <div class="mini-field">
              <label>Tim</label>
              <select class="inp-team">${teamOptionsForRow(t.teamId)}</select>
            </div>
            <div class="mini-field">
              <label>Equity USDT ($)</label>
              <input type="number" step="0.01" class="inp-eq" value="${Number(t.equity)}" />
            </div>
            <div class="mini-field">
              <label>Open</label>
              <input type="number" class="inp-open" value="${Number(t.openPositions || 0)}" />
            </div>
            <div class="mini-field">
              <label>Volume ($)</label>
              <input type="number" step="0.01" class="inp-vol" value="${Number(t.volume || 0)}" />
            </div>
            <div class="mini-field">
              <label>Status</label>
              <select class="inp-status">
                <option value="Active" ${t.status === "Active" ? "selected" : ""}>Active</option>
                <option value="Under Review" ${t.status === "Under Review" ? "selected" : ""}>Under Review</option>
                <option value="Disqualified" ${t.status === "Disqualified" ? "selected" : ""}>Disqualified</option>
              </select>
            </div>
          </div>
        </div>
      `;
    }).join("");

    // Sync individual trader
    listEl.querySelectorAll(".btn-sync-row").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const card = btn.closest(".admin-card");
        const id = card.dataset.id;
        const trader = round.traders.find((x) => x.id === id);
        if (!trader || !runtime.sb) return;

        btn.disabled = true;
        btn.textContent = "Syncing...";
        try {
          const { newEq, auditInfo, privacyModeActive, usdtSource, unrealizedPnlUsdt } = await GC.aster.syncSingleTraderFromExplorer(trader, round, { reloadAfter: true });
          if (privacyModeActive) {
            showToast(`${trader.handle}: Privacy Mode Active — badge ditampilkan, equity tidak ditimpa`);
          } else {
            const upnlNote = usdtSource === "dex_rpc" && typeof unrealizedPnlUsdt === "number"
              ? ` (uPnL ${unrealizedPnlUsdt >= 0 ? "+" : ""}${fmtUsd(unrealizedPnlUsdt)})`
              : (usdtSource === "explorer_fallback" ? " [Explorer Fallback]" : "");
            const warnNote = auditInfo.flags.length ? ` | Peringatan: ${auditInfo.flags.join(", ")}` : "";
            showToast(`${trader.handle} tersinkron: ${fmtUsd(newEq)}${upnlNote}${warnNote}`);
          }
        } catch (err) {
          console.error(err);
          showToast(`Gagal sync ${trader.handle}: ${err.message || err}`);
        }
      });
    });

    // Simpan manual per peserta
    listEl.querySelectorAll(".btn-save-row").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const card = btn.closest(".admin-card");
        const id = card.dataset.id;
        const trader = round.traders.find((x) => x.id === id);
        if (!trader || !runtime.sb) return;

        const newEq = parseFloat(card.querySelector(".inp-eq").value);
        if (isNaN(newEq)) return;

        const prevOrder = getByStatusSorted(round, "Active");
        const prevIdx = prevOrder.findIndex((x) => x.id === id);
        const newPrevRank = prevIdx >= 0 ? (prevIdx + 1) : trader.prevRank;
        const prevEq = Number(trader.equity);
        const newTeamId = card.querySelector(".inp-team").value || null;
        const newOpen = parseInt(card.querySelector(".inp-open").value, 10) || 0;
        const newVol = parseFloat(card.querySelector(".inp-vol").value) || 0;
        const newStatus = card.querySelector(".inp-status").value;

        btn.disabled = true;
        btn.textContent = "...";

        try {
          const { error: upErr } = await runtime.sb
            .from("traders")
            .update({
              team_id: newTeamId,
              equity: newEq,
              open_positions: newOpen,
              volume: newVol,
              status: newStatus,
              prev_rank: newPrevRank,
              updated_at: new Date().toISOString()
            })
            .eq("id", id);
          if (upErr) throw upErr;

          if (newEq !== prevEq) {
            const { error: snapErr } = await runtime.sb
              .from("equity_snapshots")
              .insert({
                trader_id: id,
                recorded_at: new Date().toISOString(),
                equity: newEq
              });
            if (snapErr) throw snapErr;
          }

          await loadFromSupabase({ refreshAdmin: true });
          showToast(`${trader.handle} tersimpan ke cloud (${newStatus})`);
        } catch (err) {
          console.error(err);
          showToast("Gagal menyimpan: " + (err.message || err));
          btn.disabled = false;
          btn.textContent = "Simpan";
        }
      });
    });

    // Hapus peserta
    listEl.querySelectorAll(".btn-del-row").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const card = btn.closest(".admin-card");
        const id = card.dataset.id;
        const trader = round.traders.find((x) => x.id === id);
        if (!trader || !runtime.sb) return;
        if (!confirm(`Hapus permanen peserta ${trader.handle} dari database?`)) return;

        btn.disabled = true;
        try {
          const { error } = await runtime.sb.from("traders").delete().eq("id", id);
          if (error) throw error;
          if (GC.aster && typeof GC.aster.deleteAuditCache === "function") {
            GC.aster.deleteAuditCache(id);
          }
          await loadFromSupabase({ refreshAdmin: true });
          showToast(`${trader.handle} dihapus permanen`);
        } catch (err) {
          showToast("Gagal menghapus: " + (err.message || err));
          btn.disabled = false;
        }
      });
    });
  }

  function renderAdminPanel() {
    const round = getRound();
    if (!round || !runtime.currentUser) return;

    const orderedRounds = getOrderedRounds();
    const modalSel = document.getElementById("modalRoundSelect");
    modalSel.innerHTML = orderedRounds.map((r) =>
      `<option value="${esc(r.id)}" ${r.id === state.activeRound ? "selected" : ""}>${esc(r.label)}</option>`
    ).join("");

    const sortedForAdmin = round.traders.slice().sort((a, b) => b.equity - a.equity);

    // Dropdown peserta di Tab Audit CSV
    const auditSel = document.getElementById("auditTraderSelect");
    const prevAuditVal = auditSel.value;
    auditSel.innerHTML = `<option value="">-- Pilih Peserta (${esc(round.label)}) --</option>` +
      sortedForAdmin.map((t) =>
        `<option value="${esc(t.id)}" data-wallet="${esc(t.wallet)}">${esc(t.handle)} (${esc(shortWallet(t.wallet))})</option>`
      ).join("");
    if (prevAuditVal && Array.from(auditSel.options).some((o) => o.value === prevAuditVal)) {
      auditSel.value = prevAuditVal;
    }

    // Label & kontrol opsi filter kick-off di Audit CSV
    const kickChk = document.getElementById("auditFilterKickoffCheck");
    const kickLbl = document.getElementById("auditFilterKickoffLabel");
    const customKickWrap = document.getElementById("auditCustomKickoffWrap");
    kickChk.disabled = false;
    if (round.startTime) {
      kickLbl.textContent = `Hanya hitung transaksi setelah Kick-Off Ronde (${formatUnixTime(Math.floor(new Date(round.startTime).getTime() / 1000))})`;
      customKickWrap.style.display = "none";
    } else {
      kickLbl.textContent = "Hanya hitung transaksi setelah waktu Kick-Off (pilih waktu uji di bawah):";
      customKickWrap.style.display = kickChk.checked ? "flex" : "none";
    }

    renderAdminTraderCards();
    renderQueueAdmin();

    const teamSel = document.getElementById("newTeam");
    const prevTeamSel = teamSel.value;
    teamSel.innerHTML =
      `<option value="">-- Solo (Tanpa Tim) --</option>` +
      round.teams.map((tm) => `<option value="${esc(tm.id)}">${esc(tm.name)}</option>`).join("") +
      `<option value="${config.NEW_TEAM_SENTINEL}">+ Buat Tim Baru Langsung...</option>`;

    if (prevTeamSel && Array.from(teamSel.options).some((o) => o.value === prevTeamSel)) {
      teamSel.value = prevTeamSel;
    }
    toggleInlineNewTeamBox();

    const defaultRoundSel = document.getElementById("setDefaultRound");
    defaultRoundSel.innerHTML = orderedRounds.map((r) =>
      `<option value="${esc(r.id)}" ${r.id === state.defaultRound ? "selected" : ""}>${esc(r.label)}</option>`
    ).join("");

    document.getElementById("setRegistrationUrl").value = state.registrationUrl || "";
    const regHintEl = document.getElementById("regUrlSqlHint");
    if (!runtime.hasRegistrationUrlColumn) {
      regHintEl.innerHTML = `<span style="color:var(--amber)">Catatan: jalankan skrip SQL Bagian 1 di Supabase agar link Google Form bisa disimpan ke cloud.</span>`;
    } else {
      regHintEl.textContent = "Isi link Google Form resmi untuk memunculkan tombol emas \"Daftar Sekarang\" di halaman publik. Kosongkan jika pendaftaran sudah ditutup.";
    }

    document.getElementById("setRoundLabel").value = round.label || "";
    document.getElementById("setAnnouncement").value = round.announcement || "";
    document.getElementById("setMinVol").value = round.minTeamVolume || 25000;
    document.getElementById("setFormat").value = state.competitionFormat || "both";
    document.getElementById("setStartTime").value = round.startTime ? toDatetimeLocalValue(round.startTime) : "";

    const hintEl = document.getElementById("startTimeSqlHint");
    if (!runtime.hasStartTimeColumn) {
      hintEl.innerHTML = `<span style="color:var(--amber)">Catatan: jalankan 1 baris SQL <code>add column start_time</code> di Supabase agar jam kick-off kustom bisa disimpan.</span>`;
    } else {
      hintEl.textContent = "Semua garis Top 10 otomatis dimulai sejajar di waktu ini pada modal awal masing-masing (data tes sebelum kick-off tidak tampil di grafik).";
    }

    if (round.endTime) {
      document.getElementById("setEndTime").value = toDatetimeLocalValue(round.endTime);
    }

    renderTeamsManageAdmin(round);
    renderRoundsManageAdmin();
  }

  function toggleInlineNewTeamBox() {
    const sel = document.getElementById("newTeam");
    const box = document.getElementById("inlineNewTeamBox");
    const nameInput = document.getElementById("inlineTeamName");
    const isNew = sel.value === config.NEW_TEAM_SENTINEL;
    box.classList.toggle("show", isNew);
    nameInput.required = isNew;
  }

  function openAdminModal() {
    const modal = document.getElementById("adminModal");
    if (!modal) return;
    if (adminModalCloseTimer !== null) {
      clearTimeout(adminModalCloseTimer);
      adminModalCloseTimer = null;
    }
    if (modal.classList) {
      modal.classList.remove("is-closing");
      modal.classList.add("open");
    }
    if (runtime.currentUser) {
      renderAdminPanel();
      loadPendingRegistrations();
    }
  }

  function closeAdminModal() {
    const modal = document.getElementById("adminModal");
    if (!modal || (modal.classList && !modal.classList.contains("open"))) return;
    if (modal.classList) modal.classList.remove("open");

    if (adminModalCloseTimer !== null) {
      clearTimeout(adminModalCloseTimer);
      adminModalCloseTimer = null;
    }

    const reduced = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      if (modal.classList) modal.classList.remove("is-closing");
      return;
    }

    if (modal.classList) modal.classList.add("is-closing");
    adminModalCloseTimer = setTimeout(() => {
      if (modal.classList) modal.classList.remove("is-closing");
      adminModalCloseTimer = null;
    }, 210);
  }

  function initAdminUI() {
    document.getElementById("newTeamColor").innerHTML = buildColorOptionsHtml("#e0c184");
    document.getElementById("inlineTeamColor").innerHTML = buildColorOptionsHtml("#e0c184");

    document.getElementById("newTeam").addEventListener("change", toggleInlineNewTeamBox);
    document.getElementById("adminSearchInput").addEventListener("input", renderAdminTraderCards);
    document.getElementById("adminFilterSelect").addEventListener("change", renderAdminTraderCards);
    document.getElementById("queueStatusFilter").addEventListener("change", renderQueueAdmin);

    document.getElementById("refreshQueueBtn").addEventListener("click", async () => {
      await loadPendingRegistrations();
      showToast("Antrean GForm diperbarui");
    });

    const modal = document.getElementById("adminModal");
    document.getElementById("openAdminBtn").addEventListener("click", openAdminModal);
    document.getElementById("closeAdminBtn").addEventListener("click", closeAdminModal);
    modal.addEventListener("click", (e) => { if (e.target === modal) closeAdminModal(); });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && modal.classList.contains("open")) {
        closeAdminModal();
      }
    });

    document.getElementById("modalRoundSelect").addEventListener("change", (e) => {
      state.activeRound = e.target.value;
      runtime.lockedTraderId = null;
      if (GC.ui && typeof GC.ui.renderAll === "function") {
        GC.ui.renderAll({ refreshAdmin: true });
      }
    });

    // Login Supabase Auth
    document.getElementById("crewLoginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!runtime.sb) {
        showToast("Pasang SUPABASE_KEY terlebih dahulu di supabase-client.js");
        return;
      }

      const email = document.getElementById("loginEmail").value.trim();
      const password = document.getElementById("loginPassword").value;
      const errEl = document.getElementById("loginError");
      const submitBtn = document.getElementById("loginSubmitBtn");

      errEl.style.display = "none";
      submitBtn.disabled = true;
      submitBtn.textContent = "Memeriksa...";

      const { data, error } = await runtime.sb.auth.signInWithPassword({ email, password });
      submitBtn.disabled = false;
      submitBtn.textContent = "Masuk Panel Crew";

      if (error) {
        errEl.textContent = "Login gagal: email atau password salah.";
        errEl.style.display = "block";
        return;
      }

      runtime.currentUser = data.user;
      document.getElementById("loginPassword").value = "";
      updateAuthUI();
      showToast("Berhasil masuk sebagai Genesis Crew");
    });

    // Logout lokal
    document.getElementById("logoutBtn").addEventListener("click", async () => {
      if (!runtime.sb) return;
      if (GC.aster && typeof GC.aster.setAutoSyncInterval === "function") {
        GC.aster.setAutoSyncInterval(0);
      }
      await runtime.sb.auth.signOut({ scope: "local" });
      runtime.currentUser = null;
      updateAuthUI();
      showToast("Berhasil logout dari perangkat ini");
    });

    document.getElementById("refreshCloudBtn").addEventListener("click", async () => {
      await loadFromSupabase({ refreshAdmin: true });
      showToast("Data terbaru dari cloud dimuat");
    });

    document.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-tab]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        document.querySelectorAll(".admin-tab").forEach((t) => { t.style.display = "none"; });
        document.getElementById(btn.dataset.tab).style.display = "block";
        if (btn.dataset.tab === "tabQueue") {
          loadPendingRegistrations();
        }
      });
    });

    // Preset tombol cepat untuk Waktu Mulai Grafik (Kick-Off)
    document.querySelectorAll("[data-start-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.startPreset;
        if (val === "clear") {
          document.getElementById("setStartTime").value = "";
          return;
        }
        const hrs = parseFloat(val) || 0;
        const target = new Date(Date.now() + hrs * 3600 * 1000);
        document.getElementById("setStartTime").value = toDatetimeLocalValue(target);
      });
    });

    // Preset tombol cepat untuk Batas Akhir Lomba
    document.querySelectorAll("[data-preset-hours]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const hrs = parseFloat(btn.dataset.presetHours);
        const target = new Date(Date.now() + hrs * 3600 * 1000);
        document.getElementById("setEndTime").value = toDatetimeLocalValue(target);
      });
    });

    // Tambah Peserta Manual (dengan cek duplikat wallet di ronde yang sama)
    document.getElementById("addTraderForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const round = getRound();
      if (!round || !runtime.sb) return;

      const submitBtn = document.getElementById("addTraderSubmitBtn");
      const handleRaw = document.getElementById("newHandle").value.trim();
      const handle = handleRaw.startsWith("@") ? handleRaw : "@" + handleRaw;
      const wallet = document.getElementById("newWallet").value.trim();
      const selectedTeam = document.getElementById("newTeam").value;
      const initial = parseFloat(document.getElementById("newInitial").value) || config.FAUCET_USDT_CAP;

      const duplicate = round.traders.find((t) => String(t.wallet || "").trim().toLowerCase() === wallet.toLowerCase());
      if (duplicate) {
        showToast(`Alamat wallet ini sudah terdaftar atas nama ${duplicate.handle} di ${round.label}`);
        return;
      }

      const newId = "u_" + Date.now();
      const color = config.PALETTE[round.traders.length % config.PALETTE.length];

      submitBtn.disabled = true;
      submitBtn.textContent = "Menyimpan...";

      try {
        let finalTeamId = selectedTeam || null;

        if (selectedTeam === config.NEW_TEAM_SENTINEL) {
          const teamName = document.getElementById("inlineTeamName").value.trim();
          if (!teamName) {
            showToast("Isi nama tim baru terlebih dahulu");
            submitBtn.disabled = false;
            submitBtn.textContent = "+ Tambah Peserta ke Ronde Terpilih";
            return;
          }
          const teamMax = parseInt(document.getElementById("inlineTeamMax").value, 10) || 4;
          const teamColor = sanitizeHexColor(document.getElementById("inlineTeamColor").value, "#e0c184");
          const createdTeamId = "tm_" + Date.now();

          const { error: tmErr } = await runtime.sb.from("teams").insert({
            id: createdTeamId,
            round_id: round.id,
            name: teamName,
            color: teamColor,
            max_members: teamMax
          });
          if (tmErr) throw tmErr;
          finalTeamId = createdTeamId;
        }

        const { error: trErr } = await runtime.sb.from("traders").insert({
          id: newId,
          round_id: round.id,
          handle,
          wallet,
          team_id: finalTeamId,
          initial_equity: initial,
          equity: initial,
          prev_rank: round.traders.length + 1,
          volume: 0,
          open_positions: 0,
          status: "Active",
          color
        });
        if (trErr) throw trErr;

        const { error: snapErr } = await runtime.sb.from("equity_snapshots").insert({
          trader_id: newId,
          recorded_at: new Date().toISOString(),
          equity: initial
        });
        if (snapErr) throw snapErr;

        e.target.reset();
        document.getElementById("newInitial").value = String(config.FAUCET_USDT_CAP);
        document.getElementById("inlineTeamMax").value = "4";
        document.getElementById("newTeam").value = "";
        toggleInlineNewTeamBox();

        await loadFromSupabase({ refreshAdmin: true });
        showToast(`${handle} ditambahkan & otomatis sejajar di grafik`);
      } catch (err) {
        console.error(err);
        showToast("Gagal menambah peserta: " + (err.message || err));
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = "+ Tambah Peserta ke Ronde Terpilih";
      }
    });

    // Tambah Tim Baru di Tab Kelola Tim
    document.getElementById("addTeamForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const round = getRound();
      if (!round || !runtime.sb) return;

      const name = document.getElementById("newTeamName").value.trim();
      const maxMembers = parseInt(document.getElementById("newTeamMax").value, 10) || 4;
      const color = sanitizeHexColor(document.getElementById("newTeamColor").value, "#e0c184");
      if (!name) return;

      const btn = document.getElementById("addTeamSubmitBtn");
      btn.disabled = true;
      btn.textContent = "Menambahkan...";

      try {
        const { error } = await runtime.sb.from("teams").insert({
          id: "tm_" + Date.now(),
          round_id: round.id,
          name,
          color,
          max_members: maxMembers
        });
        if (error) throw error;

        e.target.reset();
        document.getElementById("newTeamMax").value = "4";
        await loadFromSupabase({ refreshAdmin: true });
        showToast(`Tim "${name}" ditambahkan ke ${round.label}`);
      } catch (err) {
        showToast("Gagal menambah tim: " + (err.message || err));
      } finally {
        btn.disabled = false;
        btn.textContent = "+ Tambahkan Tim";
      }
    });

    // Buat Ronde Baru
    document.getElementById("addRoundForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!runtime.sb) return;

      const orderedRounds = getOrderedRounds();
      if (orderedRounds.length >= config.MAX_ROUNDS) {
        showToast(`Maksimal ${config.MAX_ROUNDS} ronde sudah tercapai`);
        return;
      }

      const label = document.getElementById("newRoundLabel").value.trim();
      if (!label) return;

      const hours = parseFloat(document.getElementById("newRoundDuration").value) || 168;
      const minVol = parseFloat(document.getElementById("newRoundMinVol").value) || 25000;
      const announcement = document.getElementById("newRoundAnnouncement").value.trim()
        || `Garuda Chain ID Trading Competition (${label}) Supported by Aster sedang berlangsung. Wajib 1x klaim faucet (1,000 USDT + 1,000 ASTER) sebelum kick-off.`;
      const copyTeams = document.getElementById("copyTeamsCheck").checked;
      const makeDefault = document.getElementById("makeDefaultRoundCheck").checked;

      const newRoundId = "round_" + Date.now();
      const nowIso = new Date().toISOString();
      const endIso = new Date(Date.now() + hours * 3600 * 1000).toISOString();
      const currentRound = getRound();
      const btn = document.getElementById("addRoundSubmitBtn");

      btn.disabled = true;
      btn.textContent = "Membuat ronde...";

      try {
        const roundPayload = {
          id: newRoundId,
          label,
          announcement,
          end_time: endIso,
          min_team_volume: minVol
        };
        if (runtime.hasStartTimeColumn) {
          roundPayload.start_time = nowIso;
        }

        const { error: rErr } = await runtime.sb.from("rounds").insert(roundPayload);
        if (rErr) throw rErr;

        if (copyTeams && currentRound && currentRound.teams.length) {
          const teamRows = currentRound.teams.map((tm, idx) => ({
            id: `tm_${Date.now()}_${idx}`,
            round_id: newRoundId,
            name: tm.name,
            color: tm.color,
            max_members: tm.maxMembers
          }));
          const { error: tErr } = await runtime.sb.from("teams").insert(teamRows);
          if (tErr) throw tErr;
        }

        if (makeDefault) {
          const { error: sErr } = await runtime.sb
            .from("app_settings")
            .update({ active_round_id: newRoundId, updated_at: nowIso })
            .eq("id", "main");
          if (sErr) throw sErr;
        }

        e.target.reset();
        document.getElementById("newRoundMinVol").value = "25000";
        document.getElementById("copyTeamsCheck").checked = true;
        document.getElementById("makeDefaultRoundCheck").checked = true;

        state.activeRound = newRoundId;
        runtime.lockedTraderId = null;
        await loadFromSupabase({ refreshAdmin: true });
        showToast(`${label} berhasil dibuat!`);
      } catch (err) {
        console.error(err);
        showToast("Gagal membuat ronde: " + (err.message || err));
      } finally {
        btn.disabled = false;
        btn.textContent = "+ Buat Ronde Baru";
      }
    });

    // Simpan Pengaturan Lomba ke Supabase
    document.getElementById("saveSettingsBtn").addEventListener("click", async () => {
      const round = getRound();
      if (!round || !runtime.sb) return;

      const btn = document.getElementById("saveSettingsBtn");
      const label = document.getElementById("setRoundLabel").value.trim() || round.label;
      const announcement = document.getElementById("setAnnouncement").value.trim();
      const minVol = parseFloat(document.getElementById("setMinVol").value) || 25000;
      const format = document.getElementById("setFormat").value;
      const defaultRound = document.getElementById("setDefaultRound").value;
      const regUrl = document.getElementById("setRegistrationUrl").value.trim();
      const startVal = document.getElementById("setStartTime").value;
      const endVal = document.getElementById("setEndTime").value;
      const endIso = endVal ? new Date(endVal).toISOString() : round.endTime;

      if (regUrl && !isValidHttpUrl(regUrl)) {
        showToast("Link Google Form harus diawali https://");
        return;
      }

      btn.disabled = true;
      btn.textContent = "Menyimpan...";

      try {
        const updatePayload = {
          label,
          announcement,
          min_team_volume: minVol,
          end_time: endIso
        };

        if (runtime.hasStartTimeColumn) {
          updatePayload.start_time = startVal ? new Date(startVal).toISOString() : null;
        }

        const { error: rErr } = await runtime.sb
          .from("rounds")
          .update(updatePayload)
          .eq("id", round.id);
        if (rErr) throw rErr;

        const settingsPayload = {
          competition_format: format,
          active_round_id: defaultRound,
          updated_at: new Date().toISOString()
        };
        if (runtime.hasRegistrationUrlColumn) {
          settingsPayload.registration_url = regUrl;
        }

        const { error: sErr } = await runtime.sb
          .from("app_settings")
          .update(settingsPayload)
          .eq("id", "main");
        if (sErr) throw sErr;

        await loadFromSupabase({ refreshAdmin: true });
        showToast("Pengaturan lomba tersimpan di cloud");
      } catch (err) {
        console.error(err);
        showToast("Gagal menyimpan pengaturan: " + (err.message || err));
      } finally {
        btn.disabled = false;
        btn.textContent = "Simpan Pengaturan ke Cloud";
      }
    });

    // Set modal awal seluruh peserta di ronde aktif ke $1,000 USDT
    document.getElementById("normalizeInitialBtn").addEventListener("click", async () => {
      const round = getRound();
      if (!round || !runtime.sb) return;
      if (!confirm(`Ubah modal awal (Initial Equity) seluruh peserta di ${round.label} menjadi $1,000.00 USDT?`)) return;

      const btn = document.getElementById("normalizeInitialBtn");
      btn.disabled = true;
      try {
        const { error } = await runtime.sb
          .from("traders")
          .update({ initial_equity: config.FAUCET_USDT_CAP, updated_at: new Date().toISOString() })
          .eq("round_id", round.id);
        if (error) throw error;
        await loadFromSupabase({ refreshAdmin: true });
        showToast(`Modal awal semua peserta di ${round.label} diatur ke $1,000.00`);
      } catch (err) {
        showToast("Gagal memperbarui modal awal: " + (err.message || err));
      } finally {
        btn.disabled = false;
      }
    });

    // Export Backup JSON
    document.getElementById("exportJsonBtn").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `garudachain-cloud-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    });
  }

  GC.config = config;
  GC.state = state;
  GC.runtime = runtime;
  GC.utils = {
    esc,
    sanitizeHexColor,
    fmtUsd,
    shortWallet,
    isValidWallet,
    isValidHttpUrl,
    renderWalletHtml,
    renderProofLinksHtml,
    buildColorOptionsHtml,
    hexToRgba,
    formatUnixTime,
    toDatetimeLocalValue,
    getRawSortedHistory,
    showToast,
    showConfigAlert,
    setSyncBadge,
    getRound,
    getOrderedRounds,
    getByStatusSorted
  };
  GC.supabase = {
    initSupabase,
    loadPendingRegistrations,
    updatePendingBadges,
    loadFromSupabase,
    subscribeRealtime,
    updateAuthUI,
    updateTraderSyncedEquity,
    updateTraderPrivacyMode,
    updateTraderStatus
  };
  GC.admin = {
    openAdminModal,
    closeAdminModal,
    renderQueueAdmin,
    renderTeamsManageAdmin,
    renderRoundsManageAdmin,
    renderAdminTraderCards,
    renderAdminPanel,
    toggleInlineNewTeamBox,
    initAdminUI
  };
})();
