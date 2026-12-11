/**
 * ============================================================================
 * Garuda Chain ID — Trading Competition Leaderboard (Fase 4: Google Form Sync)
 * Template Google Apps Script -> Supabase RPC (`submit_gform_registration`)
 * ============================================================================
 *
 * CARA PEMASANGAN:
 * 1. Buat Google Form pendaftaran peserta, lalu hubungkan ke Google Sheets
 *    (tab Responses -> Link to Sheets).
 * 2. Di Google Sheets, buka menu: Extensions -> Apps Script.
 * 3. Tempel seluruh isi file ini ke `Code.gs`.
 * 4. (Disarankan) Simpan kredensial di Project Settings -> Script Properties:
 *    - SUPABASE_URL  : https://YOUR_PROJECT_REF.supabase.co
 *    - SUPABASE_KEY  : YOUR_SUPABASE_PUBLISHABLE_OR_ANON_KEY
 *    - SECRET_TOKEN  : YOUR_GFORM_SECRET_TOKEN
 *    Atau isi langsung di objek `CONFIG` di bawah (JANGAN commit kunci asli ke repo publik!).
 * 5. Buka menu Triggers (ikon jam) -> + Add Trigger:
 *    - Choose which function to run : onFormSubmit
 *    - Select event source          : From spreadsheet
 *    - Select event type            : On form submit
 * 6. Pastikan nama parameter payload di fungsi `callSupabaseRegistrationRpc_`
 *    (`p_secret`, `p_handle`, `p_wallet`, `p_team_name`, `p_contact`, `p_proof_url`, `p_notes`)
 *    cocok dengan definisi fungsi RPC `public.submit_gform_registration` di Supabase Anda.
 *
 * REKOMENDASI PERTANYAAN / KOLOM GOOGLE FORM (SESUAI TABEL `pending_registrations`):
 * 1. Handle / Username
 *    - Tipe: Short answer (Wajib) | Contoh: @nama_trader
 * 2. Wallet Address Aster Testnet (0x...)
 *    - Tipe: Short answer (Wajib)
 *    - Response validation -> Regular expression -> Matches: ^0x[a-fA-F0-9]{40}$
 * 3. Nama Tim
 *    - Tipe: Short answer (Opsional — kosongkan jika ikut kategori Solo)
 * 4. Kontak (Telegram / WhatsApp / Instagram)
 *    - Tipe: Short answer (Wajib/Opsional untuk verifikasi panitia)
 * 5. Link Bukti Syarat
 *    - Tipe: Short answer / File upload Drive link (Opsional — pisahkan koma jika > 1 URL)
 * 6. Catatan Tambahan
 *    - Tipe: Paragraph (Opsional)
 */

const CONFIG = {
  SUPABASE_URL: "https://YOUR_PROJECT_REF.supabase.co",
  SUPABASE_KEY: "YOUR_SUPABASE_PUBLISHABLE_OR_ANON_KEY",
  SECRET_TOKEN: "YOUR_GFORM_SECRET_TOKEN",
  RPC_NAME: "submit_gform_registration"
};

/**
 * Pemetaan judul kolom Google Sheets ke field payload Supabase.
 * Tambahkan variasi judul pertanyaan Form jika Anda mengubah teks pertanyaan.
 */
const COLUMN_MAP = {
  handle: [
    "Handle / Username",
    "Handle",
    "Username",
    "Nama Trader"
  ],
  wallet: [
    "Wallet Address Aster Testnet (0x...)",
    "Wallet Address (0x...)",
    "Wallet Address",
    "Alamat Wallet"
  ],
  team_name: [
    "Nama Tim",
    "Team Name",
    "Tim"
  ],
  contact: [
    "Kontak (Telegram / WhatsApp / Instagram)",
    "Kontak",
    "Contact"
  ],
  proof_url: [
    "Link Bukti Syarat",
    "Bukti Syarat",
    "Proof URL"
  ],
  notes: [
    "Catatan Tambahan",
    "Catatan",
    "Notes"
  ]
};

/**
 * Mengambil konfigurasi dari Script Properties (prioritas) atau fallback ke CONFIG.
 * @return {{ supabaseUrl: string, supabaseKey: string, secretToken: string }}
 */
function getRuntimeConfig_() {
  const props = PropertiesService.getScriptProperties();
  const supabaseUrl = String(props.getProperty("SUPABASE_URL") || CONFIG.SUPABASE_URL).trim().replace(/\/+$/, "");
  const supabaseKey = String(props.getProperty("SUPABASE_KEY") || CONFIG.SUPABASE_KEY).trim();
  const secretToken = String(props.getProperty("SECRET_TOKEN") || CONFIG.SECRET_TOKEN).trim();

  if (
    !supabaseUrl || supabaseUrl.indexOf("YOUR_") !== -1 ||
    !supabaseKey || supabaseKey.indexOf("YOUR_") !== -1 ||
    !secretToken || secretToken.indexOf("YOUR_") !== -1
  ) {
    throw new Error("Konfigurasi SUPABASE_URL, SUPABASE_KEY, atau SECRET_TOKEN masih menggunakan placeholder.");
  }

  return { supabaseUrl, supabaseKey, secretToken };
}

/**
 * Validasi format alamat EVM/Aster Testnet (`0x` diikuti 40 karakter hex).
 * @param {string} wallet
 * @return {boolean}
 */
function isValidWallet(wallet) {
  return /^0x[a-fA-F0-9]{40}$/.test(String(wallet || "").trim());
}

/**
 * Memastikan handle peserta diawali `@`.
 * @param {string} rawHandle
 * @return {string}
 */
function normalizeHandle(rawHandle) {
  const clean = String(rawHandle || "").trim();
  if (!clean) return "";
  return clean.charAt(0) === "@" ? clean : "@" + clean;
}

/**
 * Mengambil nilai pertama yang cocok dari `e.namedValues` (tidak peka huruf besar/kecil).
 * @param {Object<string, string[]>} namedValues
 * @param {string[]} candidateHeaders
 * @return {string}
 */
function pickFieldValue_(namedValues, candidateHeaders) {
  if (!namedValues) return "";
  const lowerMap = {};
  Object.keys(namedValues).forEach((key) => {
    lowerMap[String(key).trim().toLowerCase()] = namedValues[key];
  });

  for (let i = 0; i < candidateHeaders.length; i++) {
    const targetKey = candidateHeaders[i].trim().toLowerCase();
    const valArr = lowerMap[targetKey];
    if (Array.isArray(valArr) && valArr.length) {
      const joined = valArr.map((v) => String(v || "").trim()).filter(Boolean).join(", ");
      if (joined) return joined;
    }
  }
  return "";
}

/**
 * Menulis status sinkronisasi di kolom paling kanan baris sheet (opsional, untuk audit admin Sheet).
 * @param {GoogleAppsScript.Events.SheetsOnFormSubmit} e
 * @param {string} statusText
 */
function writeSheetSyncStatus_(e, statusText) {
  try {
    if (!e || !e.range) return;
    const sheet = e.range.getSheet();
    const row = e.range.getRow();
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    let statusCol = headers.indexOf("Sync Status") + 1;
    if (statusCol <= 0) {
      statusCol = sheet.getLastColumn() + 1;
      sheet.getRange(1, statusCol).setValue("Sync Status");
    }
    sheet.getRange(row, statusCol).setValue(statusText);
  } catch (err) {
    Logger.log("Gagal menulis Sync Status ke Sheet: " + err.message);
  }
}

/**
 * Mengirim payload pendaftaran ke Supabase RPC `submit_gform_registration`.
 * @param {Object} registration
 * @return {{ ok: boolean, status: number, body: string }}
 */
function callSupabaseRegistrationRpc_(registration) {
  const cfg = getRuntimeConfig_();
  const endpoint = cfg.supabaseUrl + "/rest/v1/rpc/" + CONFIG.RPC_NAME;

  const payload = {
    p_secret: cfg.secretToken,
    p_handle: registration.handle,
    p_wallet: registration.wallet,
    p_team_name: registration.team_name || null,
    p_contact: registration.contact || null,
    p_proof_url: registration.proof_url || null,
    p_notes: registration.notes || null
  };

  const response = UrlFetchApp.fetch(endpoint, {
    method: "post",
    contentType: "application/json",
    headers: {
      apikey: cfg.supabaseKey,
      Authorization: "Bearer " + cfg.supabaseKey
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  const status = response.getResponseCode();
  const body = response.getContentText();
  return { ok: status >= 200 && status < 300, status, body };
}

/**
 * Trigger otomatis saat peserta mengirimkan Google Form.
 * @param {GoogleAppsScript.Events.SheetsOnFormSubmit} e
 */
function onFormSubmit(e) {
  try {
    const namedValues = (e && e.namedValues) || {};
    const handle = normalizeHandle(pickFieldValue_(namedValues, COLUMN_MAP.handle));
    const wallet = pickFieldValue_(namedValues, COLUMN_MAP.wallet).trim();
    const teamName = pickFieldValue_(namedValues, COLUMN_MAP.team_name);
    const contact = pickFieldValue_(namedValues, COLUMN_MAP.contact);
    const proofUrl = pickFieldValue_(namedValues, COLUMN_MAP.proof_url);
    const notes = pickFieldValue_(namedValues, COLUMN_MAP.notes);

    if (!handle) {
      Logger.log("Ditolak: Handle/Username kosong.");
      writeSheetSyncStatus_(e, "ERROR: Handle kosong");
      return;
    }

    if (!isValidWallet(wallet)) {
      Logger.log("Ditolak: Format alamat wallet tidak valid -> " + wallet);
      writeSheetSyncStatus_(e, "ERROR: Format wallet 0x... tidak valid");
      return;
    }

    const res = callSupabaseRegistrationRpc_({
      handle,
      wallet,
      team_name: teamName,
      contact,
      proof_url: proofUrl,
      notes
    });

    if (!res.ok) {
      Logger.log("Supabase RPC gagal (" + res.status + "): " + res.body);
      writeSheetSyncStatus_(e, "ERROR RPC (" + res.status + "): " + res.body);
      return;
    }

    Logger.log("Berhasil dikirim ke Supabase (" + res.status + ") untuk " + handle + " (" + wallet + ")");
    writeSheetSyncStatus_(e, "SYNCED (" + new Date().toISOString() + ")");
  } catch (err) {
    Logger.log("onFormSubmit error: " + (err && err.stack ? err.stack : err));
    writeSheetSyncStatus_(e, "ERROR: " + (err && err.message ? err.message : err));
  }
}

/**
 * Fungsi uji manual dari editor Apps Script (menggunakan alamat dummy).
 */
function testSendSampleRegistration() {
  const sample = {
    handle: "@dummy_test_trader",
    wallet: "0x000000000000000000000000000000000000dEaD",
    team_name: "Garuda Alpha",
    contact: "@dummy_tg",
    proof_url: "https://example.com/proof",
    notes: "Uji manual dari Apps Script"
  };

  if (!isValidWallet(sample.wallet)) {
    throw new Error("Alamat wallet uji tidak valid");
  }

  const res = callSupabaseRegistrationRpc_(sample);
  Logger.log("Status: " + res.status + " | Body: " + res.body);
}
