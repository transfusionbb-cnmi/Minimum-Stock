(function () {
  "use strict";

  const EXCEL_COL = {
    bagNumber: 0,
    productType: 1,
    bloodGroup: 2,
    rh: 3,
    location: 4,
    sex: 5,
    donateSource: 6,
    collectDate: 7,
    expireDate: 8,
    status: 9,
    dateStockIn: 10,
    dateStockOut: 11,
    destroyReason: 12
  };

  let cachedClient = null;
  let cachedSummarySnapshot = null;
  let cachedFullSnapshot = null;
  let cachedOutreachSnapshot = null;
  let outreachTrendFallbackRowsCache = { key: "", rows: [], at: 0 };

  const SUMMARY_SELECT = [
    "id",
    "created_at",
    "file_name",
    "calculated_at",
    "total_rows",
    "released_rows",
    "result_rows",
    "start_date",
    "end_date",
    "results"
  ].join(",");

  // ระบุเฉพาะคอลัมน์เดิม เพื่อไม่ดึง outreach_analysis ก้อนใหญ่ตอนเปิด Mobile Unit Planning
  const FULL_SELECT = [
    "id",
    "created_at",
    "file_name",
    "calculated_at",
    "total_rows",
    "released_rows",
    "result_rows",
    "start_date",
    "end_date",
    "results",
    "stock_rows",
    "usage_history_rows",
    "in_history_rows",
    "raw_preview"
  ].join(",");

  const OUTREACH_SELECT = [
    "id",
    "created_at",
    "file_name",
    "calculated_at",
    "outreach_analysis"
  ].join(",");

  function getConfig() {
    return window.MINIMUM_STOCK_CONFIG || {};
  }

  function isConfigured() {
    const cfg = getConfig();
    return Boolean(
      window.supabase &&
      cfg.SUPABASE_URL &&
      cfg.SUPABASE_ANON_KEY &&
      cfg.SUPABASE_URL.startsWith("https://") &&
      !cfg.SUPABASE_URL.includes("YOUR_PROJECT_ID") &&
      !cfg.SUPABASE_ANON_KEY.includes("YOUR_SUPABASE") &&
      cfg.SUPABASE_ANON_KEY.length > 30
    );
  }

  function getClient() {
    if (!isConfigured()) return null;
    if (cachedClient) return cachedClient;

    const cfg = getConfig();
    cachedClient = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    });
    return cachedClient;
  }

  function getTableName() {
    return getConfig().SNAPSHOT_TABLE || "minimum_stock_snapshots";
  }

  function clearCachedSnapshotState() {
    cachedSummarySnapshot = null;
    cachedFullSnapshot = null;
    cachedOutreachSnapshot = null;
    outreachTrendFallbackRowsCache = { key: "", rows: [], at: 0 };
  }

  async function clearAllSnapshots(options = {}) {
    clearCachedSnapshotState();

    if (!isConfigured()) {
      return {
        ok: true,
        message: "ล้าง cache ฝั่งแอพแล้ว แต่ยังไม่ได้ตั้งค่า Supabase",
        deleted: 0
      };
    }

    const client = getClient();
    if (!client) {
      return { ok: true, message: "ไม่พบ Supabase client", deleted: 0 };
    }

    // แนะนำให้รันไฟล์ supabase-clear-before-upload.sql เพื่อสร้าง RPC นี้
    const { data, error } = await client.rpc("minimum_stock_clear_all_snapshots");

    if (error) {
      throw new Error(
        "ล้างข้อมูลเดิมใน Supabase ไม่สำเร็จ: " +
        (error.message || "ไม่มีสิทธิ์") +
        " | ฟังก์ชันนี้อนุญาตเฉพาะ Admin"
      );
    }

    return data || { ok: true, message: "ล้างข้อมูลเดิมแล้ว", deleted: null };
  }


  async function adminClearAllData() {
    if (!isConfigured()) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const client = getClient();
    if (!client) throw new Error("ไม่พบ Supabase client");

    // v2.9.32: ใช้ RPC เดียวเพื่อให้การลบ snapshot + ฐาน LIS เป็น transaction เดียว
    // และฐานข้อมูลตรวจ role=admin อีกครั้ง ไม่พึ่งแค่การซ่อนปุ่มใน UI
    const { data, error } = await client.rpc("minimum_stock_admin_clear_all_v2932");
    if (error) {
      const message = String(error.message || error || "");
      if (/admin|permission|access denied|ไม่มีสิทธิ์/i.test(message)) {
        throw new Error("ไม่มีสิทธิ์ล้างฐานข้อมูล การดำเนินการนี้อนุญาตเฉพาะ Admin");
      }
      if (/Could not find the function|PGRST202|does not exist/i.test(message)) {
        throw new Error("ยังไม่ได้ติดตั้งระบบ Admin-only v2.9.32 กรุณารัน SQL-v2.9.32-ADMIN-ONLY-DATABASE-CLEAR.sql ก่อน");
      }
      throw new Error("ล้างฐานข้อมูลไม่สำเร็จ: " + message);
    }
    clearCachedSnapshotState();
    return data || { ok: true };
  }

  async function fallbackGetDashboard(gasWebAppUrl) {
    if (!gasWebAppUrl) throw new Error("ยังไม่ได้ตั้งค่า Supabase และไม่มี GAS_WEB_APP_URL สำรอง");
    const res = await fetch(gasWebAppUrl + "?action=getDashboard");
    return res.json();
  }

  async function fallbackMobilePlanning(gasWebAppUrl, selectedDate, planDays) {
    if (!gasWebAppUrl) throw new Error("ยังไม่ได้ตั้งค่า Supabase และไม่มี GAS_WEB_APP_URL สำรอง");
    const url =
      gasWebAppUrl +
      "?action=getMobilePlanning&selectedDate=" +
      encodeURIComponent(selectedDate || todayYmd()) +
      "&planDays=" +
      encodeURIComponent(planDays || 14);
    const res = await fetch(url);
    return res.json();
  }

  async function fallbackUploadExcel(file, gasWebAppUrl) {
    if (!gasWebAppUrl) throw new Error("ยังไม่ได้ตั้งค่า Supabase และไม่มี GAS_WEB_APP_URL สำรอง");

    const base64 = await fileToBase64(file);
    const formData = new FormData();
    formData.append("action", "uploadExcel");
    formData.append("fileName", file.name);
    formData.append("fileBase64", base64);

    const res = await fetch(gasWebAppUrl, {
      method: "POST",
      body: formData
    });
    return res.json();
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("อ่านไฟล์ไม่สำเร็จ"));
      reader.readAsDataURL(file);
    });
  }

  function todayYmd() {
    return formatYmd(new Date());
  }

  function formatYmd(date) {
    if (!(date instanceof Date) || isNaN(date)) return "";
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function excelSerialToDate(value) {
    const excelEpoch = Date.UTC(1899, 11, 30);
    return new Date(excelEpoch + Number(value) * 86400000);
  }

  function normalizeAnyDate(value) {
    if (!value) return "";

    if (value instanceof Date && !isNaN(value)) {
      return formatYmd(value);
    }

    if (typeof value === "number" && isFinite(value)) {
      return formatYmd(excelSerialToDate(value));
    }

    const text = String(value).trim();
    if (!text) return "";

    const dateOnly = text.split(" ")[0];
    const parts = dateOnly.split(/[\/\-]/);
    if (parts.length !== 3) return "";

    let d;
    let m;
    let y;

    if (String(parts[0]).length === 4) {
      y = Number(parts[0]);
      m = Number(parts[1]);
      d = Number(parts[2]);
    } else {
      d = Number(parts[0]);
      m = Number(parts[1]);
      y = Number(parts[2]);
    }

    if (y > 2400) y -= 543;

    const result = new Date(y, m - 1, d);
    if (isNaN(result)) return "";
    return formatYmd(result);
  }

  function normalizeDateStockOut(value) {
    return normalizeAnyDate(value);
  }

  function parseYmdDate(value) {
    if (!value) return null;
    if (value instanceof Date && !isNaN(value)) {
      return new Date(value.getFullYear(), value.getMonth(), value.getDate());
    }

    const cleanText = normalizeAnyDate(value);
    if (!cleanText) return null;

    const parts = cleanText.split("-");
    if (parts.length !== 3) return null;

    const result = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    return isNaN(result) ? null : result;
  }

  function buildMinimumStockGroups() {
    return [
      {
        key: "PRC",
        componentGroup: "Leukocyte Poor PRC / Leukocyte Depleted PRC",
        type: "LPRC / LDPRC",
        useBloodGroup: true,
        bloodGroups: ["A", "B", "O", "AB"],
        unitMultiplier: 1
      },
      {
        key: "FFP",
        componentGroup: "Fresh Frozen Plasma",
        type: "FFP",
        useBloodGroup: true,
        bloodGroups: ["A", "B", "O", "AB"],
        unitMultiplier: 1
      },
      {
        key: "LDPPC",
        componentGroup: "Leukocyte Depleted Pooled Platelet Concentrate",
        type: "LDPPC",
        useBloodGroup: true,
        bloodGroups: ["A", "B", "O", "AB"],
        unitMultiplier: 1
      },
      {
        key: "CRYO",
        componentGroup: "Cryoprecipitate",
        type: "Cryo",
        useBloodGroup: false,
        bloodGroups: ["ไม่แยกหมู่"],
        unitMultiplier: 10
      },
      {
        key: "SDP",
        componentGroup: "Single Donor Platelet",
        type: "SDP",
        useBloodGroup: true,
        bloodGroups: ["A", "B", "O", "AB"],
        unitMultiplier: 1
      }
    ];
  }

  function matchProductGroup(productType) {
    const p = String(productType || "").trim().toLowerCase();
    const groups = buildMinimumStockGroups();

    // กลุ่ม PRC ของแอปนี้ต้องนับเฉพาะ LPRC / LDPRC เท่านั้น
    // ห้ามใช้คำกว้าง ๆ ว่า "pack red cell" เพราะจะดึง PRC ชนิดอื่นเข้ามารวม
    // และทำให้ยอด LPRC/LDPRC สูงกว่าจำนวนถุงจริง
    const isLprcOrLdprc =
      p.includes("leukocyte poor prc") ||
      p.includes("leukocyte-poor prc") ||
      p.includes("leukocyte poor packed red cell") ||
      p.includes("leukocyte-poor packed red cell") ||
      p.includes("leukocyte depleted prc") ||
      p.includes("leukocyte-depleted prc") ||
      p.includes("leukocyte depleted pack red cell") ||
      p.includes("leukocyte depleted packed red cell") ||
      /(^|[^a-z0-9])lprc([^a-z0-9]|$)/i.test(p) ||
      /(^|[^a-z0-9])ldprc([^a-z0-9]|$)/i.test(p);

    if (isLprcOrLdprc) {
      return groups.find(g => g.key === "PRC");
    }

    if (p.includes("fresh frozen plasma (female)")) return null;

    if (
      p.includes("fresh frozen plasma") ||
      p.includes("frozen plasma") ||
      p.includes("ffp")
    ) {
      return groups.find(g => g.key === "FFP");
    }

    if (p.includes("single donor platelet") || p.includes("sdp")) {
      return groups.find(g => g.key === "SDP");
    }

    if (
      p.includes("leukocyte depleted pooled platelet concentrate") ||
      p.includes("pooled platelet concentrate") ||
      p.includes("ldppc")
    ) {
      return groups.find(g => g.key === "LDPPC");
    }

    // Cryo-Removed Plasma เป็น plasma ที่เอา cryoprecipitate ออกแล้ว ไม่ใช่ Cryoprecipitate
    if (p.includes("cryo-removed plasma") || p.includes("cryo removed plasma")) return null;

    if (p.includes("cryo")) return groups.find(g => g.key === "CRYO");

    return null;
  }

  function normalizeBagKey(value) {
    return String(value || "")
      .trim()
      .toUpperCase()
      .replace(/\s+/g, "");
  }

  function isSplitSubunitBagNumber(value) {
    // ถุงย่อย/แบ่งส่วน เช่น .S1, .S2, .S10 ไม่ถือเป็น 1 standard unit
    // ส่วน suffix อื่น เช่น .P5 ของ pooled product ยังนับตามปกติ
    return /\.[SU]\.?\d+$/i.test(normalizeBagKey(value));
  }

  function normalizeCurrentStockLocation(value) {
    const text = String(value || "").trim().toLowerCase();
    // Patient/ward locations take precedence even if their raw LIS label also
    // contains "Blood Bank". Reserved components are never routine stock.
    if (text.includes("patient") || text.includes("ผู้ป่วย")) return "PATIENT";
    if (text === "lr" || /(^|[^a-z])lr([^a-z]|$)/.test(text)) return "LR";
    if (/^blood[\s_-]*bank(?:$|[\s_\-/])/i.test(text) || text.includes("คลังเลือด")) return "BLOOD_BANK";
    return "OTHER";
  }

  function normalizeCurrentStockStatus(value) {
    const status = String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
    if (status === "available") return "Available";
    if (status === "readytoissue" || status === "ready to issue") return "ReadyToIssue";
    if (status === "in screening process" || status === "inscreeningprocess") return "In Screening Process";
    if (status === "quarantine") return "Quarantine";
    return "OTHER";
  }

  function currentStockStatusPriority(status) {
    if (status === "ReadyToIssue") return 4;
    if (status === "Quarantine") return 3;
    if (status === "In Screening Process") return 3;
    if (status === "Available") return 2;
    return 0;
  }

  function currentStockLocationPriority(location) {
    const category = normalizeCurrentStockLocation(location);
    if (category === "PATIENT") return 4;
    if (category === "LR") return 3;
    if (category === "BLOOD_BANK") return 2;
    return 1;
  }

  // v2.9.128: a Patient location is a hard reservation, independent of status.
  // Resolve conflicting current rows conservatively before counting a physical bag.
  function preferCurrentStockRecord(candidate, previous) {
    const cp = normalizeCurrentStockLocation(candidate.location) === "PATIENT";
    const pp = normalizeCurrentStockLocation(previous.location) === "PATIENT";
    if (cp !== pp) return cp;
    const cs = currentStockStatusPriority(candidate.status);
    const ps = currentStockStatusPriority(previous.status);
    return cs > ps || (cs === ps &&
      currentStockLocationPriority(candidate.location) > currentStockLocationPriority(previous.location));
  }

  function currentStockCountField(status, location) {
    const loc = normalizeCurrentStockLocation(location);
    if (loc === "PATIENT") return "patientManual";
    if (status === "ReadyToIssue") return "readyToIssue";
    if (status === "Available") {
      if (loc === "BLOOD_BANK") return "available";
      if (loc === "LR") return "lrSpare";
    }
    if ((status === "In Screening Process" || status === "Quarantine") && loc === "BLOOD_BANK") return "pendingScreening";
    return "excludedOtherLocation";
  }

  function collectUniqueCurrentStockRows(dataRows) {
    const unique = new Map();

    dataRows.forEach((row, rowIndex) => {
      if (isExcludedCalculationRow(row)) return;
      const bagNumber = row[EXCEL_COL.bagNumber];
      const productType = String(row[EXCEL_COL.productType] || "").trim();
      const bloodGroup = String(row[EXCEL_COL.bloodGroup] || "").trim();
      const location = String(row[EXCEL_COL.location] || "").trim();
      const status = normalizeCurrentStockStatus(row[EXCEL_COL.status]);

      const isCurrentStock =
        status === "Available" ||
        status === "In Screening Process" ||
        status === "Quarantine" ||
        status === "ReadyToIssue";
      if (!isCurrentStock) return;

      const matchedGroup = matchProductGroup(productType);
      if (!matchedGroup) return;

      const targetBloodGroup = matchedGroup.useBloodGroup ? bloodGroup : "ไม่แยกหมู่";
      const normalizedBag = normalizeBagKey(bagNumber).replace(/\.00$/, "");
      // De-duplicate เฉพาะเลขถุงที่ตรงกันทั้งข้อความเท่านั้น
      // suffix .S ยังเก็บเป็นรายการแยกเพื่อรายงานจำนวนที่ถูกตัดออก แต่จะไม่รวมใน standard unit
      // ถ้าไม่มีเลขถุง ห้ามรวมหลายแถวเป็นถุงเดียวกัน จึงใช้เลขแถวเป็น fallback
      const key = matchedGroup.key + "||" + targetBloodGroup + "||" + (normalizedBag || "ROW_" + rowIndex);
      const candidate = { row, matchedGroup, targetBloodGroup, status, location };
      const existing = unique.get(key);

      if (!existing) {
        unique.set(key, candidate);
        return;
      }

      // ถ้าถุงเดียวซ้ำหลายแถว ให้เลือกสถานะที่จำกัดการใช้งานมากกว่า
      // เพื่อไม่ให้ถุงเดียวถูกนับซ้ำทั้ง Available และ ReadyToIssue/Quarantine
      if (preferCurrentStockRecord(candidate, existing)) {
        unique.set(key, candidate);
      }
    });

    return Array.from(unique.values());
  }

  // v2.9.125: reconcile the minimum-stock dashboard against actual per-bag
  // StockRows from the SAME uploaded LIS snapshot. A patient-reserved bag must
  // never become a routine available unit, even if an older summary included it.
  // This does not alter Supabase records, usage history or past KPI calculations.
  function reconcileDashboardCurrentStock(snapshot) {
    const originalResults = Array.isArray(snapshot?.results) ? snapshot.results : [];
    const stockRows = snapshot?.stock_rows ?? snapshot?.stockRows;
    // Never certify old summary counters as current on-hand when bag-level
    // source is missing. Unknown is safer than a fabricated numeric stock.
    const unverified = (reason) => ({
      results: originalResults.map(row => ({ ...row, available: null,
        netAvailable: null, grossBeforePatient: null, gap: null, alertLevel: "Unverified",
        stockVerified: false, patientManual: null, pendingScreening: null })),
      stockAudit: { verified: false, reason }
    });
    if (!Array.isArray(stockRows) || stockRows.length === 0) {
      return unverified("Snapshot ไม่มี stock_rows จึงยืนยันสต๊อกพร้อมใช้ไม่ได้");
    }

    const unique = new Map();
    let ignoredNoBag = 0;
    for (const record of stockRows) {
      const type = String(record?.type || "").trim();
      const bloodGroup = String(record?.bloodGroup || "").trim();
      const bagNo = normalizeBagKey(record?.bagNumber);
      const status = normalizeCurrentStockStatus(record?.status);
      if (!type || !bloodGroup || !bagNo) { ignoredNoBag++; continue; }
      if (isSplitSubunitBagNumber(bagNo)) continue;
      if (!["Available", "ReadyToIssue", "In Screening Process", "Quarantine"].includes(status)) continue;
      const key = [type, bloodGroup, bagNo.replace(/\.00$/, "")].join("||");
      const candidate = { ...record, status, location: String(record?.location || "") };
      const previous = unique.get(key);
      if (!previous || preferCurrentStockRecord(candidate, previous)) {
        unique.set(key, candidate);
      }
    }
    // Do not certify a zero stock if stock rows are unreadable/without bag identifiers.
    if (unique.size === 0) {
      return unverified("ไม่พบเลขถุงที่ใช้ตรวจสอบได้");
    }
    const byGroup = new Map();
    const groupKey = (type, bloodGroup) => [String(type || "").trim(), String(bloodGroup || "").trim()].join("||");
    for (const record of unique.values()) {
      const key = groupKey(record.type, record.bloodGroup);
      if (!byGroup.has(key)) {
        byGroup.set(key, { available: 0, lrSpare: 0, patientManual: 0,
          pendingScreening: 0, readyToIssue: 0, excludedOtherLocation: 0 });
      }
      const bucket = byGroup.get(key);
      bucket[currentStockCountField(record.status, record.location)]++;
    }

    const changes = [];
    const results = originalResults.map(row => {
      const key = groupKey(row.type, row.bloodGroup);
      const counts = byGroup.get(key) || { available: 0, lrSpare: 0, patientManual: 0,
        pendingScreening: 0, readyToIssue: 0, excludedOtherLocation: 0 };
      // Gross here is explicitly the union of available Blood Bank bags and Patient bags.
      // Patient is counted once in gross, then deducted once; never deduct from an already-net count.
      const grossBeforePatient = counts.available + counts.patientManual;
      const netAvailable = grossBeforePatient - counts.patientManual;
      const minimumStock = Number(row.minimumStock || 0);
      const gap = netAvailable - minimumStock;
      let alertLevel = "Normal", suggestion = "เพียงพอ", suggestedAction = "ติดตาม stock ตามรอบปกติ";
      if (gap <= -5) {
        alertLevel = "Critical"; suggestion = "ต่ำกว่า Minimum มาก"; suggestedAction = "ควรพิจารณาเติม stock โดยเร็ว";
      } else if (gap < 0) {
        alertLevel = "Warning"; suggestion = "ต่ำกว่า Minimum"; suggestedAction = "ควรพิจารณาเติม stock";
      } else if (gap === 0) {
        alertLevel = "Watch"; suggestion = "พอดี Minimum"; suggestedAction = "ควรเฝ้าระวังใกล้ชิด";
      } else if (minimumStock > 0 && gap > minimumStock * 3) {
        alertLevel = "Overstock"; suggestion = "สูงกว่า Minimum มาก";
        suggestedAction = "ระวังหมดอายุ / พิจารณาชะลอการเติม stock";
      }
      if (Number(row.netAvailable ?? row.available ?? 0) !== netAvailable) {
        changes.push({ type: row.type, bloodGroup: row.bloodGroup,
          before: Number(row.netAvailable ?? row.available ?? 0), after: netAvailable });
      }
      return { ...row, ...counts, grossBeforePatient, netAvailable, gap, alertLevel, suggestion, suggestedAction, stockVerified: ignoredNoBag === 0 };
    });
    return { results, stockAudit: {
      verified: ignoredNoBag === 0, checkedBags: unique.size, ignoredNoBag, changes,
      reason: ignoredNoBag ? "บางรายการไม่มีเลขถุง จึงยังไม่รับรองยอด" : "นับจาก StockRows ตามสถานะและ Location ของถุงจริง"
    } };
  }

  function calculateMinimumStock(dataRows) {
    const calcDays = Number(getConfig().CALC_DAYS || 180);
    const today = new Date();
    const endDate = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const startDate = new Date(endDate);
    startDate.setDate(startDate.getDate() - calcDays + 1);

    const groups = buildMinimumStockGroups();
    const bucket = {};
    const uniqueCurrentStockRows = collectUniqueCurrentStockRows(dataRows);
    // The fallback upload calculator must use the same origin-bag unit as the
    // historical SQL. LIS exports can repeat a released component in many rows.
    const countedReleasedFamilies = new Set();

    groups.forEach(g => {
      if (!bucket[g.key]) {
        bucket[g.key] = {
          componentGroup: g.componentGroup,
          type: g.type,
          useBloodGroup: g.useBloodGroup,
          bloodGroups: {}
        };
      }

      g.bloodGroups.forEach(bg => {
        bucket[g.key].bloodGroups[bg] = {
          daily: {},
          totalUsed: 0,
          available: 0,
          lrSpare: 0,
          patientManual: 0,
          pendingScreening: 0,
          readyToIssue: 0,
          excludedOtherLocation: 0,
          splitSubunitExcluded: 0
        };
      });
    });

    dataRows.forEach(row => {
      if (isExcludedCalculationRow(row)) return;
      const bagNumber = row[EXCEL_COL.bagNumber];
      const productType = String(row[EXCEL_COL.productType] || "").trim();
      const bloodGroup = String(row[EXCEL_COL.bloodGroup] || "").trim();
      const location = String(row[EXCEL_COL.location] || "").trim();
      const status = String(row[EXCEL_COL.status] || "").trim();
      const dateStockOut = row[EXCEL_COL.dateStockOut];

      const matchedGroup = matchProductGroup(productType);
      if (!matchedGroup) return;

      const targetBloodGroup = matchedGroup.useBloodGroup ? bloodGroup : "ไม่แยกหมู่";
      if (!bucket[matchedGroup.key]) return;
      if (!bucket[matchedGroup.key].bloodGroups[targetBloodGroup]) return;

      const item = bucket[matchedGroup.key].bloodGroups[targetBloodGroup];
      const releasedMultiplier = matchedGroup.unitMultiplier || 1;

      // Current stock จะนับจากรายการที่ de-duplicate ตามเลขถุงด้านล่าง
      // ใน loop นี้ใช้เฉพาะประวัติ Released เพื่อคำนวณ Minimum Stock
      if (status !== "Released") return;

      const cleanDateText = normalizeDateStockOut(dateStockOut);
      if (!cleanDateText) return;

      const cleanDate = parseYmdDate(cleanDateText);
      if (!cleanDate) return;
      if (cleanDate < startDate || cleanDate > endDate) return;

      const familyKey = normalizeOutreachFamilyBagKey(bagNumber);
      if (!familyKey) return;
      const useKey = `${matchedGroup.key}|${targetBloodGroup}|${familyKey}`;
      if (countedReleasedFamilies.has(useKey)) return;
      countedReleasedFamilies.add(useKey);

      item.totalUsed += releasedMultiplier;
      item.daily[cleanDateText] = (item.daily[cleanDateText] || 0) + releasedMultiplier;
    });

    uniqueCurrentStockRows.forEach(record => {
      const { matchedGroup, targetBloodGroup, status, location } = record;
      const item = bucket[matchedGroup.key]?.bloodGroups?.[targetBloodGroup];
      if (!item) return;

      const bagNumber = record.row[EXCEL_COL.bagNumber];
      if (isSplitSubunitBagNumber(bagNumber)) {
        item.splitSubunitExcluded += 1;
        return;
      }
      item[currentStockCountField(status, location)] += 1;
    });

    const results = [];

    Object.keys(bucket).forEach(groupKey => {
      const group = bucket[groupKey];

      Object.keys(group.bloodGroups).forEach(bg => {
        const item = group.bloodGroups[bg];
        const totalUsed = item.totalUsed;
        const dailyValues = Object.values(item.daily);
        const maxDay = dailyValues.length ? Math.max(...dailyValues) : 0;
        const avgDay = totalUsed / calcDays;
        const minimumStock = Math.ceil(Math.max(avgDay * 2, maxDay));

        const available = item.available;
        const lrSpare = item.lrSpare;
        const patientManual = item.patientManual;
        const pendingScreening = item.pendingScreening;
        const readyToIssue = item.readyToIssue;
        const excludedOtherLocation = item.excludedOtherLocation;
        const splitSubunitExcluded = item.splitSubunitExcluded;

        const grossBeforePatient = available + patientManual;
        const netAvailable = grossBeforePatient - patientManual;
        const gap = netAvailable - minimumStock;

        let alertLevel = "Normal";
        let suggestion = "เพียงพอ";
        let suggestedAction = "ติดตาม stock ตามรอบปกติ";

        if (gap <= -5) {
          alertLevel = "Critical";
          suggestion = "ต่ำกว่า Minimum มาก";
          suggestedAction = "ควรพิจารณาเติม stock โดยเร็ว";
        } else if (gap < 0) {
          alertLevel = "Warning";
          suggestion = "ต่ำกว่า Minimum";
          suggestedAction = "ควรพิจารณาเติม stock";
        } else if (gap === 0) {
          alertLevel = "Watch";
          suggestion = "พอดี Minimum";
          suggestedAction = "ควรเฝ้าระวังใกล้ชิด";
        } else if (minimumStock > 0 && gap > minimumStock * 3) {
          alertLevel = "Overstock";
          suggestion = "สูงกว่า Minimum มาก";
          suggestedAction = "ระวังหมดอายุ / พิจารณาชะลอการเติม stock";
        }

        results.push({
          componentGroup: group.componentGroup,
          bloodGroup: bg,
          totalUsed,
          countDays: calcDays,
          maxDay,
          avgDay: Number(avgDay.toFixed(2)),
          minimumStock,
          available,
          lrSpare,
          patientManual,
          pendingScreening,
          readyToIssue,
          excludedOtherLocation,
          splitSubunitExcluded,
          grossBeforePatient,
          netAvailable,
          gap,
          suggestion,
          alertLevel,
          suggestedAction,
          type: group.type
        });
      });
    });

    return {
      startDate: formatYmd(startDate),
      endDate: formatYmd(endDate),
      results
    };
  }

  function isExcludedDonateSource(value) {
    return isExcludedOutreachSource(value);
  }

  function mapDonateSource(value) {
    const text = String(value || "").trim();
    if (text === "ศูนย์บริการโลหิตแห่งชาติ สภากาชาดไทย") return "TRC";
    return "CNMI";
  }

  function buildLatestStockDetail(dataRows) {
    const output = [];
    const uniqueCurrentStockRows = collectUniqueCurrentStockRows(dataRows);

    uniqueCurrentStockRows.forEach(record => {
      const row = record.row;
      const bagNumber = row[EXCEL_COL.bagNumber];
      const productType = String(row[EXCEL_COL.productType] || "").trim();
      const bloodGroupRaw = String(row[EXCEL_COL.bloodGroup] || "").trim();
      const rh = String(row[EXCEL_COL.rh] || "").trim();
      const location = String(row[EXCEL_COL.location] || "").trim();
      const donateSourceRaw = String(row[EXCEL_COL.donateSource] || "").trim();
      const sourceInfo = classifyOutreachRowSource(donateSourceRaw, location, bagNumber);
      const collectDate = row[EXCEL_COL.collectDate];
      const expireDate = row[EXCEL_COL.expireDate];
      const status = String(row[EXCEL_COL.status] || "").trim();
      const dateStockIn = row[EXCEL_COL.dateStockIn];
      const dateStockOut = row[EXCEL_COL.dateStockOut];

      if (!bagNumber && !productType && !status) return;
      if (isSplitSubunitBagNumber(bagNumber)) return;

      const matchedGroup = record.matchedGroup;
      if (sourceInfo.excluded) return;

      output.push({
        bagNumber: String(bagNumber || ""),
        productType,
        componentGroup: matchedGroup.componentGroup,
        type: matchedGroup.type,
        bloodGroup: matchedGroup.useBloodGroup ? bloodGroupRaw : "ไม่แยกหมู่",
        rh,
        location,
        donateSourceRaw,
        sourceGroup: mapDonateSource(donateSourceRaw),
        collectDate: normalizeAnyDate(collectDate),
        expireDate: normalizeAnyDate(expireDate),
        status,
        dateStockIn: normalizeAnyDate(dateStockIn),
        dateStockOut,
        cleanDateStockOut: normalizeDateStockOut(dateStockOut)
      });
    });

    return output;
  }

  function buildLatestUsageHistory(dataRows) {
    const today = new Date();
    const endDate = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const startDate = new Date(endDate);
    startDate.setFullYear(startDate.getFullYear() - 2);
    const bucket = {};

    dataRows.forEach(row => {
      const bagNumber = row[EXCEL_COL.bagNumber];
      const productType = String(row[EXCEL_COL.productType] || "").trim();
      const bloodGroup = String(row[EXCEL_COL.bloodGroup] || "").trim();
      const status = String(row[EXCEL_COL.status] || "").trim();
      const dateStockOut = row[EXCEL_COL.dateStockOut];

      if (isExcludedCalculationRow(row)) return;
      if (status !== "Released") return;
      if (isSplitSubunitBagNumber(bagNumber)) return;

      const matchedGroup = matchProductGroup(productType);
      if (!matchedGroup || matchedGroup.type !== "LPRC / LDPRC") return;

      const cleanDateText = normalizeDateStockOut(dateStockOut);
      if (!cleanDateText) return;

      const cleanDate = parseYmdDate(cleanDateText);
      if (!cleanDate || cleanDate < startDate || cleanDate > endDate) return;

      const targetBloodGroup = matchedGroup.useBloodGroup ? bloodGroup : "ไม่แยกหมู่";
      const used = Number(matchedGroup.unitMultiplier || 1);
      const key = cleanDateText + "||" + matchedGroup.type + "||" + targetBloodGroup;

      if (!bucket[key]) {
        bucket[key] = {
          dateStockOut: cleanDateText,
          type: matchedGroup.type,
          bloodGroup: targetBloodGroup,
          used: 0
        };
      }

      bucket[key].used += used;
    });

    return Object.keys(bucket)
      .map(key => bucket[key])
      .sort((a, b) => a.dateStockOut.localeCompare(b.dateStockOut) || a.bloodGroup.localeCompare(b.bloodGroup));
  }

  function buildLatestInHistory(dataRows) {
    const today = new Date();
    const endDate = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const startDate = new Date(endDate);
    startDate.setFullYear(startDate.getFullYear() - 2);
    const bucket = {};

    dataRows.forEach(row => {
      const bagNumber = row[EXCEL_COL.bagNumber];
      const productType = String(row[EXCEL_COL.productType] || "").trim();
      const bloodGroup = String(row[EXCEL_COL.bloodGroup] || "").trim();
      const donateSourceRaw = String(row[EXCEL_COL.donateSource] || "").trim();
      const dateStockIn = row[EXCEL_COL.dateStockIn];

      const matchedGroup = matchProductGroup(productType);
      if (!matchedGroup || matchedGroup.type !== "LPRC / LDPRC") return;
      if (isExcludedCalculationRow(row)) return;
      if (isSplitSubunitBagNumber(bagNumber)) return;
      if (mapDonateSource(donateSourceRaw) !== "CNMI") return;

      const cleanDateText = normalizeAnyDate(dateStockIn);
      if (!cleanDateText) return;

      const cleanDate = parseYmdDate(cleanDateText);
      if (!cleanDate || cleanDate < startDate || cleanDate > endDate) return;

      const targetBloodGroup = matchedGroup.useBloodGroup ? bloodGroup : "ไม่แยกหมู่";
      const inUnit = Number(matchedGroup.unitMultiplier || 1);
      const key = cleanDateText + "||" + matchedGroup.type + "||" + targetBloodGroup;

      if (!bucket[key]) {
        bucket[key] = {
          dateStockIn: cleanDateText,
          type: matchedGroup.type,
          bloodGroup: targetBloodGroup,
          inUnit: 0
        };
      }

      bucket[key].inUnit += inUnit;
    });

    return Object.keys(bucket)
      .map(key => bucket[key])
      .sort((a, b) => a.dateStockIn.localeCompare(b.dateStockIn) || a.bloodGroup.localeCompare(b.bloodGroup));
  }

  function buildRawPreview(dataRows) {
    return dataRows.slice(0, 50).map(row => {
      const expireDate = row[EXCEL_COL.expireDate];
      const dateStockOut = row[EXCEL_COL.dateStockOut];
      return {
        bagNumber: row[EXCEL_COL.bagNumber] || "",
        productType: row[EXCEL_COL.productType] || "",
        bloodGroup: row[EXCEL_COL.bloodGroup] || "",
        rh: row[EXCEL_COL.rh] || "",
        location: row[EXCEL_COL.location] || "",
        sex: row[EXCEL_COL.sex] || "",
        donateSource: row[EXCEL_COL.donateSource] || "",
        collectDate: normalizeAnyDate(row[EXCEL_COL.collectDate]),
        expireDate: normalizeAnyDate(expireDate),
        status: row[EXCEL_COL.status] || "",
        dateStockIn: normalizeAnyDate(row[EXCEL_COL.dateStockIn]),
        dateStockOut: dateStockOut || "",
        cleanDateStockOut: normalizeDateStockOut(dateStockOut),
        destroyReason: row[EXCEL_COL.destroyReason] || ""
      };
    });
  }


  const OUTREACH_REQUIRED_HEADERS = [
    "BagNumber",
    "ProductType",
    "DonateSource",
    "DateStockIn",
    "DateStockOut",
    "Status",
    "DestroyReason"
  ];

  const OUTREACH_OPTIONAL_HEADERS = ["BloodGroup", "Rh", "Location", "CollectDate"];

  function normalizeHeaderName(value) {
    return String(value || "")
      .trim()
      .toLowerCase()
      .replace(/[\s_\-()]+/g, "");
  }

  function buildHeaderMap(headers) {
    const map = {};
    (headers || []).forEach((header, index) => {
      const key = normalizeHeaderName(header);
      if (key && map[key] === undefined) map[key] = index;
    });
    return map;
  }

  function getHeaderIndex(headerMap, name) {
    const key = normalizeHeaderName(name);
    return headerMap[key] === undefined ? -1 : headerMap[key];
  }

  function getHeaderValue(row, headerMap, name) {
    const index = getHeaderIndex(headerMap, name);
    return index < 0 ? "" : row[index];
  }

  function normalizeAnyDateStrict(value) {
    if (value === null || value === undefined || value === "") return "";

    if (value instanceof Date && !isNaN(value)) {
      return formatYmd(value);
    }

    if (typeof value === "number" && isFinite(value)) {
      const d = excelSerialToDate(value);
      return isNaN(d) ? "" : formatYmd(d);
    }

    const text = String(value).trim();
    if (!text) return "";
    const dateOnly = text.split(/[ T]/)[0];
    const parts = dateOnly.split(/[\/\-]/);
    if (parts.length !== 3) return "";

    let d, m, y;
    if (String(parts[0]).length === 4) {
      y = Number(parts[0]);
      m = Number(parts[1]);
      d = Number(parts[2]);
    } else {
      d = Number(parts[0]);
      m = Number(parts[1]);
      y = Number(parts[2]);
    }

    if (![d, m, y].every(Number.isFinite)) return "";
    if (y > 2400) y -= 543;
    if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return "";

    const candidate = new Date(y, m - 1, d);
    if (
      isNaN(candidate) ||
      candidate.getFullYear() !== y ||
      candidate.getMonth() !== m - 1 ||
      candidate.getDate() !== d
    ) return "";

    return formatYmd(candidate);
  }

  const OUTREACH_SOURCE_GROUPS = {
    SELF_INHOUSE: "หาเอง – รับบริจาคในโรงพยาบาล",
    SELF_OUTREACH: "หาเอง – ออกหน่วย",
    TRC: "กาชาดไทย",
    OTHER_HOSPITAL: "รับจากโรงพยาบาลอื่น",
    REVIEW: "ไม่ระบุ/ต้องตรวจสอบ",
    EXCLUDED: "ตัดออกจากการวิเคราะห์"
  };

  // v2.9.30: วันที่อ้างอิงสำหรับ cohort รายเดือน
  // - เลือดที่ CNMI เก็บเอง (ใน รพ./ออกหน่วย) ใช้ CollectDate
  // - กาชาด/รับจาก รพ.อื่น ใช้ DateStockIn
  // fallback DateStockIn ใช้เฉพาะกรณีข้อมูล CollectDate เดิมยังไม่ถูกอัปโหลดใหม่
  function getOutreachCohortDate(sourceGroup, collectDate, dateStockIn) {
    const collect = normalizeAnyDateStrict(collectDate) || normalizeAnyDate(collectDate) || "";
    const stockIn = normalizeAnyDateStrict(dateStockIn) || normalizeAnyDate(dateStockIn) || "";
    if (sourceGroup === OUTREACH_SOURCE_GROUPS.SELF_INHOUSE || sourceGroup === OUTREACH_SOURCE_GROUPS.SELF_OUTREACH) {
      return collect || stockIn;
    }
    return stockIn;
  }

  const OUTREACH_OUTCOME = {
    USED: "used",
    EXPIRED: "expired",
    REJECTED: "rejected",
    OTHER_DISCARD: "other_discard",
    DESTROYED: "destroyed", // legacy outcome_code from older imports
    TRANSFORMED: "transformed",
    UNRESOLVED: "unresolved",
    CONFLICT: "conflict"
  };

  // v2.7.1: ผู้ใช้ยืนยันว่ารายการตรวจสอบ 28 component ด้านล่างเป็นข้อมูลสมมติ/ใช้สอนทั้งหมด
  // จึงกันออกจาก CQI/KPI โดยอิง BagNumber เพื่อไม่ให้กลับมาปรากฏเป็น "ต้องตรวจสอบ" อีก
  // 28 component นี้มาจาก 22 BagNumber (บาง BagNumber มีมากกว่า 1 ProductType)
  const OUTREACH_TRAINING_BAG_KEYS = new Set([
    "10062310166", "10062310170", "10062310210", "10062310225",
    "10062710219", "10062710259", "10062810164", "10062A20629",
    "10062J10210", "10062N10387", "10062V17612", "10063020888",
    "10066K08484", "10066M16169", "10066V34903", "10068040382",
    "120", "9009", "X201", "X202", "X203", "X204"
  ]);

  // v2.9.20: ผู้ใช้ยืนยันให้ตัดเลขถุงเหล่านี้ออกจากการคำนวณทุกกรณี
  // รวมถุงแบ่ง .S1/.S2/... ของเลขถุงต้นทางเดียวกันด้วย
  const OUTREACH_HARD_EXCLUDED_BAG_KEYS = new Set([
    "10062Q79877",
    "10067R02375"
  ]);

  function normalizeTrainingBagKey(value) {
    let key = normalizeBagKey(value);
    // CSV จาก LIS บางช่วง export เลขถุงแบบ numeric แล้วเติม .00
    if (/^\d+\.00$/.test(key)) key = key.slice(0, -3);
    return key;
  }

  function normalizeOutreachFamilyBagKey(value) {
    let key = normalizeTrainingBagKey(value);
    key = key.replace(/\.S\d+$/i, "");
    return key;
  }

  function isHardExcludedOutreachBag(value) {
    return OUTREACH_HARD_EXCLUDED_BAG_KEYS.has(normalizeOutreachFamilyBagKey(value));
  }

  function isExcludedTrainingBag(value) {
    return OUTREACH_TRAINING_BAG_KEYS.has(normalizeTrainingBagKey(value));
  }

  function isExcludedOutreachSource(value) {
    const text = String(value || "").trim();
    if (!text) return false;

    // v2.9.20 hard exclusion: 1B6 / EQA / Test ต้องไม่ถูกนำไปคิดเลย
    if (/1b6|eqa|test/i.test(text)) return true;
    if (/ทดสอบ|ข้อมูลทดสอบ|สอนแพทย์|สอนพยาบาล|สอนเจ้าหน้าที่/i.test(text)) return true;

    // กรณีระบบต้นทางเผลอนำเลขถุงไปอยู่ใน DonateSource
    const compact = text.replace(/\s+/g, "").toUpperCase();
    if (OUTREACH_HARD_EXCLUDED_BAG_KEYS.has(compact)) return true;

    return false;
  }

  function isExcludedOutreachLocation(value) {
    const text = String(value || "").trim();
    if (!text) return false;

    // v2.9.20: 1B6 ไม่ว่าจะเขียนเดี่ยว ๆ หรือ 1B6/Test ให้ตัดทั้งหมด
    // รวม EQA / Test / ข้อมูลทดสอบ / ใช้สอน
    return /1b6|eqa|test/i.test(text) ||
      /ทดสอบ|ข้อมูลทดสอบ|สอนแพทย์|สอนพยาบาล|สอนเจ้าหน้าที่/i.test(text);
  }

  function isExcludedExternalTransferSource(donateSourceValue, locationValue) {
    const donateSource = String(donateSourceValue || "").trim();
    const location = String(locationValue || "").trim();
    const combined = `${donateSource} ${location}`.trim();
    if (!combined) return false;

    // โรงพยาบาลของหน่วยเองต้องไม่โดนคำว่า “รามาธิบดี” จับผิดเป็น transfer
    if (/จักรีนฤบดินทร์/i.test(combined)) return false;

    // v2.9.19: ถุงที่รับต่อมาจากรามาธิบดี/พญาไท (รวมถุงกาชาดที่ส่งต่อมา)
    // ไม่ใช่ผลการบริจาค/ออกหน่วยของ CNMI จึงตัดออกจาก CQI/KPI
    return /รามาธิบดี|ramathibodi|พญาไท|phyathai/i.test(combined);
  }

  function classifyOutreachRowSource(donateSourceValue, locationValue, bagValue) {
    if (isHardExcludedOutreachBag(bagValue)) {
      return { group: OUTREACH_SOURCE_GROUPS.EXCLUDED, eligible: false, excluded: true, reason: "เลขถุงอยู่ในรายการห้ามนำไปคำนวณ" };
    }
    if (isExcludedTrainingBag(bagValue)) {
      return { group: OUTREACH_SOURCE_GROUPS.EXCLUDED, eligible: false, excluded: true, reason: "ข้อมูลสมมติ/ทดสอบ/สอน (BagNumber)" };
    }
    if (isExcludedOutreachLocation(locationValue)) {
      return { group: OUTREACH_SOURCE_GROUPS.EXCLUDED, eligible: false, excluded: true, reason: "Location ระบุ Test/EQA/สอน/ทดสอบ" };
    }
    if (isExcludedExternalTransferSource(donateSourceValue, locationValue)) {
      return { group: OUTREACH_SOURCE_GROUPS.EXCLUDED, eligible: false, excluded: true, reason: "รับต่อจากรามาธิบดี/พญาไท" };
    }
    return classifyOutreachSource(donateSourceValue);
  }

  function isExcludedCalculationRow(row) {
    if (!row) return false;
    const bagNumber = row[EXCEL_COL.bagNumber];
    const donateSource = row[EXCEL_COL.donateSource];
    const location = row[EXCEL_COL.location];
    return classifyOutreachRowSource(donateSource, location, bagNumber).excluded;
  }

  function classifyOutreachSource(value) {
    const text = String(value || "").trim();
    if (!text) {
      return { group: OUTREACH_SOURCE_GROUPS.REVIEW, eligible: false, excluded: false, reason: "DonateSource ว่าง" };
    }
    if (isExcludedOutreachSource(text)) {
      return { group: OUTREACH_SOURCE_GROUPS.EXCLUDED, eligible: false, excluded: true, reason: "ข้อมูลสมมติ/ทดสอบ/สอน" };
    }
    if (text === "ศูนย์บริการโลหิตแห่งชาติ สภากาชาดไทย") {
      return { group: OUTREACH_SOURCE_GROUPS.TRC, eligible: true, excluded: false, reason: "" };
    }
    if (text === "โรงพยาบาลรามาธิบดีจักรีนฤบดินทร์") {
      return { group: OUTREACH_SOURCE_GROUPS.SELF_INHOUSE, eligible: true, excluded: false, reason: "" };
    }
    if (text === "โรงพยาบาลรามาธิบดี" || text === "ศิริราชพยาบาล") {
      return { group: OUTREACH_SOURCE_GROUPS.OTHER_HOSPITAL, eligible: true, excluded: false, reason: "" };
    }
    // ถ้ามีโรงพยาบาลใหม่ที่ไม่เคย map มาก่อน ไม่เดาให้เอง
    if (text.includes("โรงพยาบาล")) {
      return { group: OUTREACH_SOURCE_GROUPS.REVIEW, eligible: false, excluded: false, reason: "พบชื่อโรงพยาบาลใหม่ ต้องตรวจสอบว่าเป็นยืม/แลกหรือออกหน่วย" };
    }

    // ตามกติกางานจริง: แหล่งอื่นที่ไม่ใช่กาชาด/รพ.อื่น/ข้อมูลทดสอบ ถือเป็นจุดออกหน่วยของ CNMI
    return { group: OUTREACH_SOURCE_GROUPS.SELF_OUTREACH, eligible: true, excluded: false, reason: "" };
  }

  function textContainsDestroySignal(value) {
    const text = String(value || "").trim().toLowerCase();
    if (!text) return false;
    const keywords = [
      "destroy", "destroyed", "discard", "discarded", "disposed", "disposal", "expired", "expire",
      "damage", "damaged", "reject", "rejected", "waste", "wasted",
      "ทิ้ง", "ทำลาย", "หมดอายุ", "เสีย", "ชำรุด", "ไม่ผ่านเกณฑ์", "ไม่ผ่าน"
    ];
    return keywords.some(keyword => text.includes(keyword));
  }

  function normalizeOutreachStatus(value) {
    return String(value || "").trim();
  }

  function isKnownOutreachStatus(value) {
    const status = normalizeOutreachStatus(value);
    if (!status) return false;
    const known = new Set([
      "Released",
      "Available",
      "Booked",
      "Dedicated",
      "In Screening Process",
      "Quarantine",
      "ReadyToIssue",
      "Be Transformed",
      "Destroyed",
      "Discarded",
      "Disposed",
      "Expired",
      "Rejected"
    ]);
    return known.has(status) || textContainsDestroySignal(status);
  }

  function classifyOutreachOutcome(statusValue, destroyReasonValue) {
    const status = normalizeOutreachStatus(statusValue);
    const destroyReason = String(destroyReasonValue || "").trim();

    // v2.9.27: แยกความหมายทางงานให้ชัดเจน
    // Dedicated = จ่าย/ส่งต่อให้ รพ.อื่น, Expired = หมดอายุจริง, Rejected = ไม่เหมาะสมต่อการใช้
    if (status === "Released" || status === "Dedicated") return OUTREACH_OUTCOME.USED;
    if (status === "Rejected") return OUTREACH_OUTCOME.REJECTED;
    if (status === "Expired") return OUTREACH_OUTCOME.EXPIRED;
    if (status === "Be Transformed") return OUTREACH_OUTCOME.TRANSFORMED;
    if (["Destroyed", "Discarded", "Disposed"].includes(status)) return OUTREACH_OUTCOME.OTHER_DISCARD;

    // DestroyReason เป็นข้อมูลประกอบเท่านั้น ไม่ให้เปลี่ยน Rejected/Expired ปะปนกัน
    if (destroyReason && textContainsDestroySignal(destroyReason)) return OUTREACH_OUTCOME.OTHER_DISCARD;
    return OUTREACH_OUTCOME.UNRESOLVED;
  }

  function normalizeDateTimeDisplay(value) {
    if (value === null || value === undefined || value === "") return "";
    if (value instanceof Date && !isNaN(value)) {
      const ymd = formatYmd(value);
      const hh = String(value.getHours()).padStart(2, "0");
      const mm = String(value.getMinutes()).padStart(2, "0");
      return `${ymd} ${hh}:${mm}`;
    }
    if (typeof value === "number" && isFinite(value)) {
      const d = excelSerialToDate(value);
      if (!isNaN(d)) {
        const ymd = formatYmd(d);
        const hh = String(d.getUTCHours()).padStart(2, "0");
        const mm = String(d.getUTCMinutes()).padStart(2, "0");
        return `${ymd} ${hh}:${mm}`;
      }
    }
    return String(value).trim();
  }

  function normalizeComponentKeyPart(value) {
    return String(value || "").trim().toUpperCase().replace(/\s+/g, " ");
  }

  function makeOutreachComponentKey(bagNumber, productType, dateStockIn, rowIndex) {
    const bag = normalizeBagKey(bagNumber);
    const product = normalizeComponentKeyPart(productType);
    const date = normalizeAnyDateStrict(dateStockIn);
    if (!bag || !product || !date) return `ROW_${rowIndex}`;
    return `${bag}||${product}||${date}`;
  }

  function parseCsvTextToRows(text) {
    const input = String(text || "").replace(/^\uFEFF/, "");
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;

    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i];
      if (ch === '"') {
        if (inQuotes && input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
        continue;
      }
      if (ch === "," && !inQuotes) {
        row.push(field);
        field = "";
        continue;
      }
      if ((ch === "\n" || ch === "\r") && !inQuotes) {
        if (ch === "\r" && input[i + 1] === "\n") i += 1;
        row.push(field);
        field = "";
        if (row.some(cell => String(cell || "").length > 0)) rows.push(row);
        row = [];
        continue;
      }
      field += ch;
    }
    if (field.length || row.length) {
      row.push(field);
      if (row.some(cell => String(cell || "").length > 0)) rows.push(row);
    }
    return rows;
  }

  function parseLisReportDate(text) {
    const match = String(text || "").trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
    if (!match) return "";
    const months = { jan:1, feb:2, mar:3, apr:4, may:5, jun:6, jul:7, aug:8, sep:9, oct:10, nov:11, dec:12 };
    const d = Number(match[1]);
    const m = months[match[2].toLowerCase()];
    let y = Number(match[3]);
    if (!m || !d || !y) return "";
    if (y > 2400) y -= 543;
    const candidate = new Date(y, m - 1, d);
    if (isNaN(candidate) || candidate.getFullYear() !== y || candidate.getMonth() !== m - 1 || candidate.getDate() !== d) return "";
    return formatYmd(candidate);
  }

  function extractLisReportRange(values, headerRowIndex) {
    const lines = (values || []).slice(0, Math.max(0, headerRowIndex)).map(row => (row || []).join(" "));
    for (const line of lines) {
      const match = String(line || "").match(/ระหว่างวันที่\s+(\d{1,2}-[A-Za-z]{3}-\d{4})\s+ถึง\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/i);
      if (!match) continue;
      const startDate = parseLisReportDate(match[1]);
      const endDate = parseLisReportDate(match[2]);
      if (startDate && endDate) return { startDate, endDate, source: "lis-report-header" };
    }
    return { startDate: "", endDate: "", source: "" };
  }

  function subtractCalendarYears(ymd, years) {
    const parts = String(ymd || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some(v => !Number.isFinite(v))) return "";
    const [y, m, d] = parts;
    const candidate = new Date(y - Number(years || 0), m - 1, d);
    // 29 Feb -> 28 Feb in non-leap year
    if (candidate.getMonth() !== m - 1) candidate.setDate(0);
    return formatYmd(candidate);
  }

  function daysBetweenYmd(a, b) {
    const da = new Date(String(a || "") + "T00:00:00");
    const db = new Date(String(b || "") + "T00:00:00");
    if (isNaN(da) || isNaN(db)) return NaN;
    return Math.round((db.getTime() - da.getTime()) / 86400000);
  }

  function validateLisUploadCoverage(reportRange, state = {}) {
    const baselineEstablished = Boolean(state?.baselineEstablished);
    const startDate = reportRange?.startDate || "";
    const endDate = reportRange?.endDate || "";

    if (!baselineEstablished) {
      return {
        ok: Boolean(startDate && endDate),
        mode: "baseline",
        startDate,
        endDate,
        message: startDate && endDate
          ? "ไฟล์นี้จะใช้สร้างฐานย้อนหลังครั้งแรก"
          : "ไม่พบช่วงวันที่จากหัวรายงาน LIS"
      };
    }

    if (!startDate || !endDate) {
      return {
        ok: false,
        mode: "rolling_2y",
        startDate,
        endDate,
        message: "หลังมีฐานข้อมูลแล้ว ไฟล์ LIS ต้องครอบคลุมย้อนหลังอย่างน้อย 2 ปี และมีหัวรายงานช่วงวันที่"
      };
    }

    const expectedStart = subtractCalendarYears(endDate, 2);
    const coverageToExpectedStart = daysBetweenYmd(startDate, expectedStart);
    const endAge = daysBetweenYmd(endDate, todayYmd());
    const spanDays = daysBetweenYmd(startDate, endDate);

    // v2.9.15: รับไฟล์ที่ครอบคลุมย้อนหลัง "อย่างน้อย" 2 ปี
    // มากกว่า 2 ปีรับได้ทั้งหมด; ตีกลับเฉพาะไฟล์ที่ช่วงสั้นกว่า 2 ปี
    // เผื่อความคลาดเคลื่อนหัวรายงานไม่เกิน 7 วัน
    const startOk = Number.isFinite(coverageToExpectedStart) && coverageToExpectedStart >= -7;
    const endOk = Number.isFinite(endAge) && endAge >= -1 && endAge <= 14;
    const spanOk = Number.isFinite(spanDays) && spanDays >= 720;
    const ok = startOk && endOk && spanOk;

    return {
      ok,
      mode: "rolling_2y",
      startDate,
      endDate,
      expectedStart,
      spanDays,
      message: ok
        ? `ช่วงไฟล์ถูกต้อง: ${startDate} ถึง ${endDate} (ย้อนหลังอย่างน้อย 2 ปี)`
        : !endOk
          ? `วันสิ้นสุดรายงานต้องเป็นข้อมูลล่าสุด (ไม่เกิน 14 วันจากวันนี้)`
          : `ไฟล์อัปเดตต้องครอบคลุมย้อนหลังอย่างน้อย 2 ปี โดยเริ่มไม่ช้ากว่าประมาณ ${expectedStart || "-"}; มากกว่า 2 ปีสามารถอัปโหลดได้`
    };
  }

  async function readExcelSheet(file) {
    const lowerName = String(file?.name || "").toLowerCase();
    let values = [];

    if (lowerName.endsWith(".csv")) {
      // LIS ส่งออก CSV UTF-8 และมีหัวรายงาน 2 บรรทัดก่อน header จริง
      const text = await file.text();
      values = parseCsvTextToRows(text);
    } else {
      if (!window.XLSX) {
        throw new Error("โหลดไลบรารีอ่าน Excel ไม่สำเร็จ กรุณาตรวจสอบอินเทอร์เน็ตหรือ CDN xlsx");
      }
      const buffer = await file.arrayBuffer();
      const workbook = window.XLSX.read(buffer, {
        type: "array",
        cellDates: true,
        raw: true
      });
      const firstSheetName = workbook.SheetNames[0];
      if (!firstSheetName) throw new Error("ไม่พบข้อมูลในไฟล์ Excel");
      const sheet = workbook.Sheets[firstSheetName];
      values = window.XLSX.utils.sheet_to_json(sheet, {
        header: 1,
        raw: true,
        defval: ""
      });
    }

    if (!values || values.length < 2) throw new Error("ไม่พบข้อมูลในไฟล์ Excel/CSV");

    // LIS CSV จริงมีหัวรายงาน 2 บรรทัดก่อน header จึงค้นหา BagNumber แทนการสมมติว่า header อยู่บรรทัดแรก
    const headerRowIndex = values.findIndex(row => Array.isArray(row) && row.some(cell => String(cell || "").trim() === "BagNumber"));
    if (headerRowIndex === -1) throw new Error("หาแถวหัวตาราง BagNumber ไม่เจอ");

    const headers = values[headerRowIndex].map(value => String(value || "").trim());
    const headerMap = buildHeaderMap(headers);
    const dataRows = values.slice(headerRowIndex + 1).filter(row => {
      return row && (row[EXCEL_COL.bagNumber] || row[EXCEL_COL.productType] || row[EXCEL_COL.status]);
    });

    const reportRange = extractLisReportRange(values, headerRowIndex);
    return { values, headerRowIndex, headers, headerMap, dataRows, reportRange };
  }

  function chooseUniqueText(values) {
    const unique = Array.from(new Set((values || []).map(v => String(v || "").trim()).filter(Boolean)));
    return { value: unique[0] || "", conflict: unique.length > 1, values: unique };
  }

  function analyzeOutreachData(dataRows, headerMap) {
    const missingHeaders = OUTREACH_REQUIRED_HEADERS.filter(name => getHeaderIndex(headerMap, name) < 0);
    if (missingHeaders.length) {
      return {
        rows: [],
        filterOptions: {},
        excludedComponentCount: 0,
        validation: {
          ok: false,
          blocking: true,
          missingHeaders,
          issueCount: missingHeaders.length,
          duplicateComponentCount: 0,
          multiProductBagCount: 0,
          invalidDateCount: 0,
          unknownStatusCount: 0,
          unknownSourceCount: 0,
          missingBagCount: 0,
          outcomeConflictCount: 0,
          sourceConflictCount: 0,
          excludedRawRowCount: 0,
          issues: missingHeaders.map(name => ({ type: "missing_header", bagNumber: "", message: `ไม่พบคอลัมน์ ${name}` }))
        }
      };
    }

    const issues = [];
    const componentGroups = new Map();
    const productsByBag = new Map();
    const unknownStatuses = new Map();
    const unknownSources = new Map();
    let invalidDateCount = 0;
    let missingBagCount = 0;
    let excludedRawRowCount = 0;

    dataRows.forEach((row, rowIndex) => {
      const excelRow = rowIndex + 1;
      const bagRaw = getHeaderValue(row, headerMap, "BagNumber");
      const bagNumber = String(bagRaw || "").trim();
      const bagKey = normalizeBagKey(bagRaw);
      const productType = String(getHeaderValue(row, headerMap, "ProductType") || "").trim();
      const status = normalizeOutreachStatus(getHeaderValue(row, headerMap, "Status"));
      const donateSource = String(getHeaderValue(row, headerMap, "DonateSource") || "").trim();
      const location = String(getHeaderValue(row, headerMap, "Location") || "").trim();
      const collectDateRaw = getHeaderValue(row, headerMap, "CollectDate");
      const dateStockInRaw = getHeaderValue(row, headerMap, "DateStockIn");
      const dateStockOutRaw = getHeaderValue(row, headerMap, "DateStockOut");
      const destroyReason = String(getHeaderValue(row, headerMap, "DestroyReason") || "").trim();
      const sourceInfo = classifyOutreachRowSource(donateSource, location, bagRaw);

      if (sourceInfo.excluded) excludedRawRowCount += 1;

      if (!bagKey) {
        missingBagCount += 1;
        issues.push({ type: "missing_bag", bagNumber: "", message: `แถวข้อมูล ${excelRow}: ไม่มี BagNumber` });
      }

      const collectDate = normalizeAnyDateStrict(collectDateRaw);
      const dateStockIn = normalizeAnyDateStrict(dateStockInRaw);
      // ข้อมูลที่ตั้งใจตัดออกไม่ควรกลับมาสร้าง Warning/Review เพราะวันที่หรือ Status ของข้อมูลทดสอบ
      if (!sourceInfo.excluded) {
        if (!dateStockInRaw || !dateStockIn) {
          invalidDateCount += 1;
          issues.push({ type: "invalid_date", bagNumber, message: `DateStockIn ไม่ถูกต้อง (แถวข้อมูล ${excelRow})` });
        }
        if (dateStockOutRaw && !normalizeAnyDateStrict(dateStockOutRaw)) {
          invalidDateCount += 1;
          issues.push({ type: "invalid_date", bagNumber, message: `DateStockOut ไม่ถูกต้อง (แถวข้อมูล ${excelRow})` });
        }

        if (!status || !isKnownOutreachStatus(status)) {
          const key = status || "(ว่าง)";
          unknownStatuses.set(key, (unknownStatuses.get(key) || 0) + 1);
        }
      }

      if (!sourceInfo.excluded && !sourceInfo.eligible) {
        const key = donateSource || "(ว่าง)";
        unknownSources.set(key, (unknownSources.get(key) || 0) + 1);
      }

      const componentKey = makeOutreachComponentKey(bagRaw, productType, dateStockInRaw, rowIndex);
      if (!componentGroups.has(componentKey)) componentGroups.set(componentKey, []);
      componentGroups.get(componentKey).push({
        row,
        rowIndex,
        bagNumber,
        bagKey,
        productType,
        bloodGroup: String(getHeaderValue(row, headerMap, "BloodGroup") || "").trim(),
        rh: String(getHeaderValue(row, headerMap, "Rh") || "").trim(),
        donateSource,
        location,
        sourceInfo,
        collectDate,
        dateStockIn,
        expireDate: normalizeAnyDate(getHeaderValue(row, headerMap, 'ExpireDate')),
        dateStockOut: normalizeDateTimeDisplay(dateStockOutRaw),
        status,
        destroyReason,
        outcomeCode: classifyOutreachOutcome(status, destroyReason)
      });

      if (bagKey) {
        if (!productsByBag.has(bagKey)) productsByBag.set(bagKey, new Set());
        if (productType) productsByBag.get(bagKey).add(productType);
      }
    });

    unknownStatuses.forEach((count, status) => {
      issues.push({ type: "unknown_status", bagNumber: "", message: `Status ที่ยังไม่รู้จัก: ${status} (${count} รายการ)` });
    });
    unknownSources.forEach((count, source) => {
      issues.push({ type: "unknown_source", bagNumber: "", message: `DonateSource ต้องตรวจสอบ: ${source} (${count} รายการ)` });
    });

    const rows = [];
    let excludedComponentCount = 0;
    let duplicateComponentCount = 0;
    let sourceConflictCount = 0;
    let outcomeConflictCount = 0;

    componentGroups.forEach((items, componentKey) => {
      if (items.length > 1) duplicateComponentCount += 1;

      const usableItems = items.filter(item => !item.sourceInfo.excluded);
      if (!usableItems.length) {
        // v2.9.19: เก็บ component ที่ถูกตัดออกลง staging/master แบบ aggregate_eligible=false
        // เพื่อให้การอัปโหลดครั้งใหม่สามารถ “ปิด” รายการที่เวอร์ชันเก่าเคยนับเข้า KPI ได้
        excludedComponentCount += 1;
        const first = items[0] || {};
        const bagNumber = chooseUniqueText(items.map(item => item.bagNumber));
        const productType = chooseUniqueText(items.map(item => item.productType));
        const bloodGroup = chooseUniqueText(items.map(item => item.bloodGroup));
        const rh = chooseUniqueText(items.map(item => item.rh));
        const source = chooseUniqueText(items.map(item => item.donateSource));
        const statuses = chooseUniqueText(items.map(item => item.status));
        const reasons = chooseUniqueText(items.map(item => item.destroyReason));
        const collectDates = Array.from(new Set(items.map(item => item.collectDate).filter(Boolean))).sort();
        const dateStockIns = Array.from(new Set(items.map(item => item.dateStockIn).filter(Boolean))).sort();
        const expireDates = Array.from(new Set(items.map(item => item.expireDate).filter(Boolean))).sort();
        const dateStockOuts = items.map(item => item.dateStockOut).filter(Boolean);
        const sourceGroup = OUTREACH_SOURCE_GROUPS.EXCLUDED;
        const collectDate = collectDates[0] || normalizeAnyDateStrict(first?.row?.[EXCEL_COL.collectDate]) || "";
        const dateStockIn = dateStockIns[0] || normalizeAnyDateStrict(first?.row?.[EXCEL_COL.dateStockIn]) || "";
        rows.push({
          componentKey,
          bagNumber: bagNumber.value,
          productType: productType.value,
          bloodGroup: bloodGroup.value,
          rh: rh.value,
          donateSource: source.value,
          sourceGroup,
          collectDate,
          cohortDate: getOutreachCohortDate(sourceGroup, collectDate, dateStockIn),
          dateStockIn,
          expireDate: expireDates[0] || '',
          dateStockOut: dateStockOuts[dateStockOuts.length - 1] || "",
          status: statuses.conflict ? statuses.values.join(" | ") : statuses.value,
          destroyReason: reasons.conflict ? reasons.values.join(" | ") : reasons.value,
          outcomeCode: OUTREACH_OUTCOME.UNRESOLVED,
          aggregateEligible: false,
          duplicateCount: items.length,
          needsReview: false
        });
        return;
      }

      const bagNumber = chooseUniqueText(usableItems.map(item => item.bagNumber));
      const productType = chooseUniqueText(usableItems.map(item => item.productType));
      const bloodGroup = chooseUniqueText(usableItems.map(item => item.bloodGroup));
      const rh = chooseUniqueText(usableItems.map(item => item.rh));
      const source = chooseUniqueText(usableItems.map(item => item.donateSource));
      const sourceGroups = Array.from(new Set(usableItems.map(item => item.sourceInfo.group)));
      const statuses = chooseUniqueText(usableItems.map(item => item.status));
      const reasons = chooseUniqueText(usableItems.map(item => item.destroyReason));
      const outcomes = Array.from(new Set(usableItems.map(item => item.outcomeCode)));
      const collectDates = Array.from(new Set(usableItems.map(item => item.collectDate).filter(Boolean))).sort();
      const dateStockIns = Array.from(new Set(usableItems.map(item => item.dateStockIn).filter(Boolean))).sort();
      const expireDates = Array.from(new Set(usableItems.map(item => item.expireDate).filter(Boolean))).sort();
      const dateStockOuts = usableItems.map(item => item.dateStockOut).filter(Boolean);

      const sourceConflict = source.conflict || sourceGroups.length !== 1;
      if (sourceConflict) {
        sourceConflictCount += 1;
        issues.push({
          type: "source_conflict",
          bagNumber: bagNumber.value,
          message: `ผลิตภัณฑ์เดียวกันมี DonateSource มากกว่า 1 ค่า: ${source.values.join(" | ")}`
        });
      }

      let outcomeCode = outcomes.length === 1 ? outcomes[0] : OUTREACH_OUTCOME.CONFLICT;
      if (outcomeCode === OUTREACH_OUTCOME.CONFLICT || outcomes.length > 1) {
        outcomeConflictCount += 1;
        issues.push({
          type: "outcome_conflict",
          bagNumber: bagNumber.value,
          message: `Status / DestroyReason ให้ผลลัพธ์ขัดแย้งใน ${productType.value || "ผลิตภัณฑ์"}`
        });
      }

      const collectDateConflict = collectDates.length > 1;
      const dateConflict = dateStockIns.length > 1;
      const fieldConflict = bagNumber.conflict || productType.conflict || bloodGroup.conflict || rh.conflict || collectDateConflict || dateConflict || expireDates.length>1;
      if (fieldConflict) {
        issues.push({
          type: "field_conflict",
          bagNumber: bagNumber.value,
          message: "พบข้อมูล BloodGroup / Rh / ProductType / CollectDate / DateStockIn ขัดแย้งในผลิตภัณฑ์เดียวกัน"
        });
      }

      const collectDate = collectDates[0] || "";
      const dateStockIn = dateStockIns[0] || "";
      const sourceGroup = sourceConflict ? OUTREACH_SOURCE_GROUPS.REVIEW : (sourceGroups[0] || OUTREACH_SOURCE_GROUPS.REVIEW);
      const cohortDate = getOutreachCohortDate(sourceGroup, collectDate, dateStockIn);
      const aggregateEligible = Boolean(
        cohortDate &&
        !sourceConflict &&
        sourceGroup !== OUTREACH_SOURCE_GROUPS.REVIEW &&
        sourceGroup !== OUTREACH_SOURCE_GROUPS.EXCLUDED
      );

      rows.push({
        componentKey,
        bagNumber: bagNumber.value,
        productType: productType.value,
        bloodGroup: bloodGroup.value,
        rh: rh.value,
        donateSource: sourceConflict ? source.values.join(" | ") : source.value,
        sourceGroup,
        collectDate,
        cohortDate,
        dateStockIn,
        expireDate: expireDates[0] || '',
        dateStockOut: dateStockOuts[dateStockOuts.length - 1] || "",
        status: statuses.conflict ? statuses.values.join(" | ") : statuses.value,
        destroyReason: reasons.conflict ? reasons.values.join(" | ") : reasons.value,
        outcomeCode,
        aggregateEligible,
        duplicateCount: items.length,
        needsReview: Boolean(
          !aggregateEligible ||
          outcomeCode === OUTREACH_OUTCOME.CONFLICT ||
          sourceConflict ||
          fieldConflict ||
          !isKnownOutreachStatus(statuses.value)
        )
      });
    });

    rows.sort((a, b) =>
      String(b.cohortDate || b.dateStockIn || "").localeCompare(String(a.cohortDate || a.dateStockIn || "")) ||
      String(a.donateSource || "").localeCompare(String(b.donateSource || ""), "th") ||
      String(a.bagNumber || "").localeCompare(String(b.bagNumber || ""))
    );

    const multiProductBagCount = Array.from(productsByBag.values()).filter(set => set.size > 1).length;
    const eligibleRows = rows.filter(row => row.aggregateEligible);
    const validDates = eligibleRows.map(row => row.cohortDate || row.dateStockIn).filter(Boolean).sort();
    const unique = values => Array.from(new Set(values.map(v => String(v || "").trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b, "th"));
    const filterOptions = {
      minDate: validDates[0] || "",
      maxDate: validDates[validDates.length - 1] || "",
      sourceGroups: unique(eligibleRows.map(row => row.sourceGroup)),
      sources: unique(eligibleRows.map(row => row.donateSource)),
      products: unique(eligibleRows.map(row => row.productType)),
      bloodGroups: unique(eligibleRows.map(row => row.bloodGroup)),
      rhs: unique(eligibleRows.map(row => row.rh))
    };

    const unknownStatusCount = Array.from(unknownStatuses.values()).reduce((a, b) => a + b, 0);
    const unknownSourceCount = Array.from(unknownSources.values()).reduce((a, b) => a + b, 0);
    const validation = {
      ok: true,
      blocking: false,
      missingHeaders: [],
      issueCount: issues.length,
      duplicateComponentCount,
      multiProductBagCount,
      invalidDateCount,
      unknownStatusCount,
      unknownSourceCount,
      missingBagCount,
      outcomeConflictCount,
      sourceConflictCount,
      excludedRawRowCount,
      issues: issues.slice(0, 500),
      issuesTruncated: issues.length > 500
    };

    return { rows, filterOptions, excludedComponentCount, validation };
  }

  function buildOutreachValidation(dataRows, headerMap) {
    return analyzeOutreachData(dataRows, headerMap).validation;
  }

  function buildOutreachAnalysis(dataRows, headerMap) {
    const analysis = analyzeOutreachData(dataRows, headerMap);
    if (analysis.validation.blocking) {
      throw new Error("ไฟล์ขาดคอลัมน์สำคัญ: " + analysis.validation.missingHeaders.join(", "));
    }

    return {
      schemaVersion: 2,
      generatedAt: new Date().toISOString(),
      requiredHeaders: OUTREACH_REQUIRED_HEADERS,
      optionalHeaders: OUTREACH_OPTIONAL_HEADERS,
      rawRowCount: dataRows.length,
      componentRowCount: analysis.rows.length,
      totalUniqueBags: new Set(analysis.rows.map(row => normalizeBagKey(row.bagNumber)).filter(Boolean)).size,
      eligibleComponentRows: analysis.rows.filter(row => row.aggregateEligible).length,
      excludedComponentCount: analysis.excludedComponentCount,
      validation: analysis.validation,
      filterOptions: analysis.filterOptions,
      rows: analysis.rows
    };
  }

  // v2.7.1 stores outreach history in a lifetime master table; snapshot keeps only a small pointer.
  // This function now returns only small metadata when a caller still expects outreach_analysis.
  function compactOutreachAnalysis(analysis, uploadId = "") {
    if (!analysis) return {};
    return {
      schemaVersion: 3,
      storage: "minimum_stock_outreach_master",
      uploadId: uploadId || "",
      generatedAt: analysis.generatedAt || "",
      rawRowCount: analysis.rawRowCount || 0,
      componentRowCount: analysis.componentRowCount || 0,
      totalUniqueBags: analysis.totalUniqueBags || 0,
      eligibleComponentRows: analysis.eligibleComponentRows || 0,
      excludedComponentCount: analysis.excludedComponentCount || 0
    };
  }

  function expandOutreachAnalysis(value) {
    return value && typeof value === "object" ? value : null;
  }

  async function preflightOutreachFile(file) {
    const sheetData = await readExcelSheet(file);
    const analysis = analyzeOutreachData(sheetData.dataRows, sheetData.headerMap);
    const state = isConfigured() ? await getLisDataState() : { baselineEstablished: false };
    const coverage = validateLisUploadCoverage(sheetData.reportRange, state);
    const validation = { ...analysis.validation };
    validation.uploadCoverage = coverage;
    if (!coverage.ok) {
      validation.blocking = true;
      validation.issueCount = Number(validation.issueCount || 0) + 1;
      validation.issues = [
        { type: "upload_range", bagNumber: "", message: coverage.message },
        ...(validation.issues || [])
      ];
    }
    return {
      ok: !validation.blocking,
      fileName: file.name,
      totalRows: sheetData.dataRows.length,
      componentRows: analysis.rows.length,
      validation,
      reportRange: sheetData.reportRange,
      uploadMode: coverage.mode,
      dataState: state
    };
  }

  async function parseExcelFile(file) {
    const sheetData = await readExcelSheet(file);
    const { dataRows, headerMap } = sheetData;

    let totalRows = 0;
    let releasedRows = 0;

    dataRows.forEach(row => {
      if (!row[EXCEL_COL.bagNumber] && !row[EXCEL_COL.productType] && !row[EXCEL_COL.status]) return;
      totalRows += 1;
      if (String(row[EXCEL_COL.status] || "").trim() === "Released") releasedRows += 1;
    });

    // Existing calculations are intentionally untouched.
    const calcResult = calculateMinimumStock(dataRows);
    const stockRows = buildLatestStockDetail(dataRows);
    const usageHistoryRows = buildLatestUsageHistory(dataRows);
    const inHistoryRows = buildLatestInHistory(dataRows);
    const outreachAnalysis = buildOutreachAnalysis(dataRows, headerMap);

    return {
      ok: true,
      message: "อัปโหลดและคำนวณสำเร็จ",
      fileName: file.name,
      totalRows,
      releasedRows,
      resultRows: calcResult.results.length,
      stockDetailRows: stockRows.length,
      startDate: calcResult.startDate,
      endDate: calcResult.endDate,
      calculatedAt: new Date().toISOString(),
      results: calcResult.results,
      stockRows,
      usageHistoryRows,
      inHistoryRows,
      rawPreview: buildRawPreview(dataRows),
      sourceReportRange: sheetData.reportRange || { startDate: "", endDate: "" },
      outreachAnalysis
    };
  }


  function getExpiryRule(type) {
    if (type === "LPRC / LDPRC") return { high: 7, medium: 14, watch: 21 };
    if (type === "LDPPC" || type === "SDP") return { high: 1, medium: 3, watch: 5 };
    if (type === "FFP" || type === "Cryo") return { high: 30, medium: 60, watch: 90 };
    return { high: 7, medium: 14, watch: 21 };
  }

  function classifyExpiryRisk(type, expireDateText, selectedDateText) {
    if (!expireDateText) {
      return { daysToExpire: "", expiryLevel: "UNKNOWN", expiryLabel: "ไม่พบวันหมดอายุ" };
    }

    const expireDate = parseYmdDate(expireDateText);
    const selectedDate = parseYmdDate(selectedDateText);

    if (!expireDate || !selectedDate) {
      return { daysToExpire: "", expiryLevel: "UNKNOWN", expiryLabel: "วันหมดอายุไม่ถูกต้อง" };
    }

    const diffDays = Math.ceil((expireDate.getTime() - selectedDate.getTime()) / 86400000);

    if (diffDays < 0) return { daysToExpire: diffDays, expiryLevel: "EXPIRED", expiryLabel: "หมดอายุแล้ว" };

    const rule = getExpiryRule(type);
    if (diffDays <= rule.high) return { daysToExpire: diffDays, expiryLevel: "HIGH", expiryLabel: "ใกล้หมดอายุสูง" };
    if (diffDays <= rule.medium) return { daysToExpire: diffDays, expiryLevel: "MEDIUM", expiryLabel: "ใกล้หมดอายุปานกลาง" };
    if (diffDays <= rule.watch) return { daysToExpire: diffDays, expiryLevel: "WATCH", expiryLabel: "เฝ้าระวัง" };
    return { daysToExpire: diffDays, expiryLevel: "SAFE", expiryLabel: "ยังปลอดภัย" };
  }

  function addDays(date, days) {
    const result = new Date(date);
    result.setDate(result.getDate() + days);
    return result;
  }

  function addYears(date, years) {
    const result = new Date(date);
    result.setFullYear(result.getFullYear() + years);
    return result;
  }

  function sumLastYearUsage(usageRows, bloodGroup, selectedDateText, planDays) {
    const selectedDate = parseYmdDate(selectedDateText);
    if (!selectedDate) return 0;

    const effectiveDays = Math.max(1, Number(planDays || 1));
    const lastYearStart = addYears(selectedDate, -1);
    const lastYearEnd = addDays(lastYearStart, effectiveDays - 1);

    return usageRows.reduce((total, r) => {
      if (r.type !== "LPRC / LDPRC") return total;
      if (String(r.bloodGroup || "") !== String(bloodGroup || "")) return total;
      const usedDate = parseYmdDate(r.dateStockOut);
      if (!usedDate) return total;
      if (usedDate >= lastYearStart && usedDate <= lastYearEnd) return total + Number(r.used || 0);
      return total;
    }, 0);
  }

  function sumLastYearCnmiIn(inRows, bloodGroup, selectedDateText, planDays) {
    const selectedDate = parseYmdDate(selectedDateText);
    if (!selectedDate) return 0;

    const effectiveDays = Math.max(1, Number(planDays || 1));
    const lastYearStart = addYears(selectedDate, -1);
    const lastYearEnd = addDays(lastYearStart, effectiveDays - 1);

    return inRows.reduce((total, r) => {
      if (r.type !== "LPRC / LDPRC") return total;
      if (String(r.bloodGroup || "") !== String(bloodGroup || "")) return total;
      const inDate = parseYmdDate(r.dateStockIn);
      if (!inDate) return total;
      if (inDate >= lastYearStart && inDate <= lastYearEnd) return total + Number(r.inUnit || 0);
      return total;
    }, 0);
  }

  function getForecastAdvice(row) {
    const needToCollect = Number(row.needToCollect || 0);
    const projectedBalance = Number(row.projectedBalance || 0);
    const trcRatio = Number(row.trcRatio || 0);
    const lastYearCnmiIn = Number(row.lastYearCnmiIn || 0);
    const expiringBeforePlan = Number(row.expiringBeforePlan || 0);

    if (needToCollect > 0 && trcRatio >= 30) {
      return `ควรวางแผนออกหน่วยเพิ่ม หลังหักเลือดที่จะหมดอายุ ${expiringBeforePlan} unit และมีสัดส่วน TRC สูง`;
    }

    if (needToCollect > 0) {
      return `ควรวางแผนออกหน่วยเพิ่ม หลังหักเลือดที่จะหมดอายุ ${expiringBeforePlan} unit`;
    }

    if (projectedBalance <= 3) {
      return `คาดว่ายังพอใช้ แต่เหลือน้อย หลังรวมการจัดหาเอง ${lastYearCnmiIn} unit และหัก expiry ${expiringBeforePlan} unit`;
    }

    if (trcRatio >= 30) {
      return "ยังพอใช้ แต่สัดส่วน TRC สูง ควรพิจารณาออกหน่วยเพื่อลดการพึ่ง TRC";
    }

    return "ยังไม่จำเป็นต้องออกหน่วยเพิ่ม โดยระบบหักเลือดที่จะหมดอายุก่อนวันออกหน่วยแล้ว";
  }

  function sumExpiringBeforePlan(stockRows, bloodGroup, planDays) {
    const effectivePlanDays = Math.max(1, Number(planDays || 1));

    return stockRows.reduce((sum, r) => {
      if (r.type !== "LPRC / LDPRC") return sum;
      if (String(r.bloodGroup || "") !== String(bloodGroup || "")) return sum;
      if (String(r.status || "") !== "Available") return sum;

      const daysToExpire = Number(r.daysToExpire);
      if (isNaN(daysToExpire)) return sum;
      return daysToExpire <= effectivePlanDays ? sum + 1 : sum;
    }, 0);
  }

  function buildMobilePlanningSummary(stockRows, minimumRows, usageHistoryRows, inHistoryRows, selectedDateText, planDays) {
    const byTypeGroup = {};
    const sourceSummary = {};
    const expirySummary = {};

    stockRows.forEach(r => {
      const key = r.type + "||" + r.bloodGroup;

      if (!byTypeGroup[key]) {
        byTypeGroup[key] = {
          type: r.type,
          bloodGroup: r.bloodGroup,
          totalStock: 0,
          cnmi: 0,
          trc: 0,
          other: 0,
          expired: 0,
          expiryHigh: 0,
          expiryMedium: 0,
          expiryWatch: 0,
          expirySafe: 0,
          expiryUnknown: 0
        };
      }

      byTypeGroup[key].totalStock++;

      if (r.sourceGroup === "CNMI") byTypeGroup[key].cnmi++;
      else if (r.sourceGroup === "TRC") byTypeGroup[key].trc++;
      else byTypeGroup[key].other++;

      if (r.expiryLevel === "EXPIRED") byTypeGroup[key].expired++;
      else if (r.expiryLevel === "HIGH") byTypeGroup[key].expiryHigh++;
      else if (r.expiryLevel === "MEDIUM") byTypeGroup[key].expiryMedium++;
      else if (r.expiryLevel === "WATCH") byTypeGroup[key].expiryWatch++;
      else if (r.expiryLevel === "SAFE") byTypeGroup[key].expirySafe++;
      else byTypeGroup[key].expiryUnknown++;

      sourceSummary[r.sourceGroup] = (sourceSummary[r.sourceGroup] || 0) + 1;
      expirySummary[r.expiryLevel] = (expirySummary[r.expiryLevel] || 0) + 1;
    });

    const minimumMap = {};
    minimumRows.forEach(r => {
      minimumMap[r.type + "||" + r.bloodGroup] = r;
    });

    const typeGroupRows = Object.keys(byTypeGroup).map(key => {
      const row = byTypeGroup[key];
      const min = minimumMap[key] || {};
      const minimumStock = Number(min.minimumStock || 0);
      const netAvailable = Number(min.netAvailable || 0);
      const gap = Number(min.gap ?? (netAvailable - minimumStock));
      const need = Math.max(0, minimumStock - netAvailable);
      const trcRatio = row.totalStock > 0 ? Number(((row.trc / row.totalStock) * 100).toFixed(1)) : 0;
      const avgDay = Number(min.avgDay || 0);
      const effectivePlanDays = Math.max(1, Number(planDays || 14));

      const currentAvgExpectedUse = row.type === "LPRC / LDPRC" ? Math.ceil(avgDay * effectivePlanDays) : 0;
      const lastYearUsed = row.type === "LPRC / LDPRC"
        ? sumLastYearUsage(usageHistoryRows, row.bloodGroup, selectedDateText, effectivePlanDays)
        : 0;
      const lastYearCnmiIn = row.type === "LPRC / LDPRC"
        ? sumLastYearCnmiIn(inHistoryRows, row.bloodGroup, selectedDateText, effectivePlanDays)
        : 0;
      const expiringBeforePlan = row.type === "LPRC / LDPRC"
        ? sumExpiringBeforePlan(stockRows, row.bloodGroup, effectivePlanDays)
        : 0;

      const netAvailableAfterExpiry = row.type === "LPRC / LDPRC" ? Math.max(0, netAvailable - expiringBeforePlan) : netAvailable;
      const forecastUse = row.type === "LPRC / LDPRC" ? Math.max(currentAvgExpectedUse, lastYearUsed) : 0;
      const projectedBalance = row.type === "LPRC / LDPRC" ? netAvailableAfterExpiry + lastYearCnmiIn - forecastUse : 0;
      const needToCollect = row.type === "LPRC / LDPRC" ? Math.max(0, forecastUse - netAvailableAfterExpiry - lastYearCnmiIn) : 0;

      const resultRow = {
        type: row.type,
        bloodGroup: row.bloodGroup,
        totalStock: row.totalStock,
        minimumStock,
        netAvailable,
        gap,
        need,
        cnmi: row.cnmi,
        trc: row.trc,
        other: row.other,
        trcRatio,
        expired: row.expired,
        expiryHigh: row.expiryHigh,
        expiryMedium: row.expiryMedium,
        expiryWatch: row.expiryWatch,
        expirySafe: row.expirySafe,
        expiryUnknown: row.expiryUnknown,
        planDays: effectivePlanDays,
        avgDay,
        currentAvgExpectedUse,
        lastYearUsed,
        lastYearCnmiIn,
        expiringBeforePlan,
        netAvailableAfterExpiry,
        forecastUse,
        projectedBalance,
        needToCollect
      };

      resultRow.forecastAdvice = getForecastAdvice(resultRow);
      return resultRow;
    });

    const prcRows = typeGroupRows.filter(r => r.type === "LPRC / LDPRC");
    const totalPrcNeed = prcRows.reduce((sum, r) => sum + Number(r.need || 0), 0);
    const totalPrcTrc = prcRows.reduce((sum, r) => sum + Number(r.trc || 0), 0);
    const totalPrcStock = prcRows.reduce((sum, r) => sum + Number(r.totalStock || 0), 0);
    const totalPrcExpiryHigh = prcRows.reduce((sum, r) => sum + Number(r.expiryHigh || 0) + Number(r.expired || 0), 0);
    const totalForecastUse = prcRows.reduce((sum, r) => sum + Number(r.forecastUse || 0), 0);
    const totalExpectedCnmiIn = prcRows.reduce((sum, r) => sum + Number(r.lastYearCnmiIn || 0), 0);
    const totalExpiringBeforePlan = prcRows.reduce((sum, r) => sum + Number(r.expiringBeforePlan || 0), 0);
    const totalNetAvailableAfterExpiry = prcRows.reduce((sum, r) => sum + Number(r.netAvailableAfterExpiry || 0), 0);
    const totalProjectedBalance = prcRows.reduce((sum, r) => sum + Number(r.projectedBalance || 0), 0);
    const totalNeedToCollect = prcRows.reduce((sum, r) => sum + Number(r.needToCollect || 0), 0);
    const riskGroups = prcRows.filter(r => Number(r.needToCollect || 0) > 0).map(r => r.bloodGroup);
    const prcTrcRatio = totalPrcStock > 0 ? Number(((totalPrcTrc / totalPrcStock) * 100).toFixed(1)) : 0;

    return {
      sourceSummary,
      expirySummary,
      typeGroupRows,
      decisionBase: {
        totalPrcNeed,
        totalPrcStock,
        totalPrcTrc,
        prcTrcRatio,
        totalPrcExpiryHigh,
        planDays: Number(planDays || 14),
        totalForecastUse,
        totalExpectedCnmiIn,
        totalExpiringBeforePlan,
        totalNetAvailableAfterExpiry,
        totalProjectedBalance,
        totalNeedToCollect,
        riskGroups
      }
    };
  }

  function buildMobilePlanningData(snapshot, selectedDate, planDays) {
    const selectedDateText = selectedDate || todayYmd();
    const selectedPlanDays = Number(planDays || 14);
    const stockRowsRaw = snapshot.stock_rows || snapshot.stockRows || [];
    const minimumRows = snapshot.results || [];
    const usageHistoryRows = snapshot.usage_history_rows || snapshot.usageHistoryRows || [];
    const inHistoryRows = snapshot.in_history_rows || snapshot.inHistoryRows || [];

    const stockWithExpiry = stockRowsRaw.map(r => {
      const risk = classifyExpiryRisk(r.type, r.expireDate, selectedDateText);
      return {
        bagNumber: r.bagNumber,
        type: r.type,
        bloodGroup: r.bloodGroup,
        rh: r.rh,
        status: r.status,
        sourceGroup: r.sourceGroup,
        donateSourceRaw: r.donateSourceRaw,
        expireDate: r.expireDate,
        daysToExpire: risk.daysToExpire,
        expiryLevel: risk.expiryLevel,
        expiryLabel: risk.expiryLabel
      };
    });

    return {
      ok: true,
      message: "โหลด Mobile Unit Planning สำเร็จ",
      selectedDate: selectedDateText,
      planDays: selectedPlanDays,
      expiryRules: {
        prc: "LPRC / LDPRC: 7 / 14 / 21 วัน",
        platelet: "LDPPC / SDP: 1 / 3 / 5 วัน",
        plasmaCryo: "FFP / Cryo: 30 / 60 / 90 วัน"
      },
      sourceMapping: {
        CNMI: "โรงพยาบาลรามาธิบดีจักรีนฤบดินทร์",
        TRC: "ศูนย์บริการโลหิตแห่งชาติ สภากาชาดไทย",
        OTHER: "อื่น ๆ"
      },
      summary: buildMobilePlanningSummary(
        stockWithExpiry,
        minimumRows,
        usageHistoryRows,
        inHistoryRows,
        selectedDateText,
        selectedPlanDays
      ),
      stockRows: stockWithExpiry
    };
  }

  function toDashboard(snapshot) {
    if (!snapshot) {
      return { ok: true, message: "ยังไม่มีข้อมูล Minimum Stock", results: [] };
    }

    return {
      ok: true,
      message: "โหลด Dashboard สำเร็จ",
      fileName: snapshot.file_name || snapshot.fileName || "",
      calculatedAt: snapshot.calculated_at || snapshot.calculatedAt || snapshot.created_at || "",
      startDate: snapshot.start_date || snapshot.startDate || "",
      endDate: snapshot.end_date || snapshot.endDate || "",
      totalRows: snapshot.total_rows || snapshot.totalRows || 0,
      releasedRows: snapshot.released_rows || snapshot.releasedRows || 0,
      resultRows: snapshot.result_rows || snapshot.resultRows || 0,
      results: snapshot.results || []
    };
  }

  async function getLatestSnapshot(options = {}) {
    const full = Boolean(options.full);
    const forceRefresh = Boolean(options.forceRefresh);

    // ใช้หลังอัปโหลดเพื่อบังคับอ่าน snapshot ล่าสุดจาก Supabase จริง
    // ไม่คืนค่าจากตัวแปร cache ที่อาจยังเป็นข้อมูลรอบก่อนหน้า
    if (forceRefresh) clearCachedSnapshotState();

    if (!forceRefresh && full && cachedFullSnapshot) return cachedFullSnapshot;
    if (!forceRefresh && !full && cachedSummarySnapshot) return cachedSummarySnapshot;

    const client = getClient();
    if (!client) return null;

    // v2.9.13: หลังแยก Auth รายแอป RLS เดิมของ snapshot อาจมอง Auth ใหม่ไม่เห็น
    // อ่านผ่าน RPC ที่ตรวจสิทธิ์ Minimum Stock โดยตรงก่อน เพื่อไม่ให้หน้า Dashboard แสดงว่าไม่มีข้อมูลทั้งที่ snapshot ยังอยู่
    let data = null;
    const rpcResult = await client.rpc("minimum_stock_get_latest_snapshot", { p_full: full });
    if (!rpcResult.error) {
      data = rpcResult.data || null;
    } else {
      // fallback สำหรับช่วงที่ยังไม่ได้รัน SQL v2.9.13
      const direct = await client
        .from(getTableName())
        .select(full ? FULL_SELECT : SUMMARY_SELECT)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (direct.error) throw new Error("โหลดข้อมูลจาก Supabase ไม่สำเร็จ: " + direct.error.message);
      data = direct.data || null;
      if (!data && /function|schema cache|does not exist|could not find/i.test(String(rpcResult.error.message || ""))) {
        throw new Error("พบฐานข้อมูลเดิม แต่ยังไม่ได้เปิดสิทธิ์ Snapshot สำหรับ Auth แบบแยกแอป กรุณารัน SQL v2.9.13 หนึ่งครั้ง");
      }
    }

    if (full) {
      cachedFullSnapshot = data;
      cachedSummarySnapshot = data ? toSummarySnapshot(data) : null;
      return cachedFullSnapshot;
    }

    cachedSummarySnapshot = data;
    return cachedSummarySnapshot;
  }

  function toSummarySnapshot(snapshot) {
    if (!snapshot) return null;
    return {
      id: snapshot.id,
      created_at: snapshot.created_at,
      file_name: snapshot.file_name,
      calculated_at: snapshot.calculated_at,
      total_rows: snapshot.total_rows,
      released_rows: snapshot.released_rows,
      result_rows: snapshot.result_rows,
      start_date: snapshot.start_date,
      end_date: snapshot.end_date,
      results: snapshot.results || []
    };
  }

  function emitOutreachProgress(options, stage, current, total, message) {
    if (typeof options?.onProgress !== "function") return;
    try {
      options.onProgress({ stage, current: Number(current || 0), total: Number(total || 0), message: String(message || "") });
    } catch (err) {
      console.warn("outreach progress callback failed", err);
    }
  }

  function toOutreachDbRow(batchId, row) {
    return {
      batch_id: batchId,
      component_key: row.componentKey || "",
      bag_number: row.bagNumber || "",
      product_type: row.productType || "",
      blood_group: row.bloodGroup || "",
      rh: row.rh || "",
      donate_source: row.donateSource || "",
      source_group: row.sourceGroup || OUTREACH_SOURCE_GROUPS.REVIEW,
      collect_date: row.collectDate || null,
      cohort_date: row.cohortDate || getOutreachCohortDate(row.sourceGroup, row.collectDate, row.dateStockIn) || null,
      date_stock_in: row.dateStockIn || null,
      expire_date: row.expireDate || null,
      date_stock_out: row.dateStockOut || "",
      status: row.status || "",
      destroy_reason: row.destroyReason || "",
      outcome_code: row.outcomeCode || OUTREACH_OUTCOME.UNRESOLVED,
      aggregate_eligible: Boolean(row.aggregateEligible),
      needs_review: Boolean(row.needsReview),
      duplicate_count: Number(row.duplicateCount || 1)
    };
  }

  function fromOutreachDbRow(row) {
    return {
      id: row.id,
      componentKey: row.component_key || "",
      bagNumber: row.bag_number || "",
      productType: row.product_type || "",
      bloodGroup: row.blood_group || "",
      rh: row.rh || "",
      donateSource: row.donate_source || "",
      sourceGroup: row.source_group || OUTREACH_SOURCE_GROUPS.REVIEW,
      collectDate: row.collect_date || "",
      cohortDate: row.cohort_date || getOutreachCohortDate(row.source_group, row.collect_date, row.date_stock_in) || "",
      dateStockIn: row.date_stock_in || "",
      expireDate: row.expire_date || '',
      dateStockOut: row.date_stock_out || "",
      status: row.status || "",
      destroyReason: row.destroy_reason || "",
      outcomeCode: row.outcome_code || OUTREACH_OUTCOME.UNRESOLVED,
      aggregateEligible: Boolean(row.aggregate_eligible),
      needsReview: Boolean(row.needs_review),
      duplicateCount: Number(row.duplicate_count || 1)
    };
  }

  async function createOutreachBatch(parsed) {
    const client = getClient();
    const analysis = parsed.outreachAnalysis || {};
    const validation = analysis.validation || {};
    const filterOptions = analysis.filterOptions || {};
    const { data: userData } = await client.auth.getUser();
    const currentUserId = userData?.user?.id || null;

    const { data, error } = await client
      .from("minimum_stock_outreach_batches")
      .insert({
        file_name: parsed.fileName || "",
        calculated_at: parsed.calculatedAt || new Date().toISOString(),
        status: "processing",
        is_active: false,
        source_start_date: filterOptions.minDate || null,
        source_end_date: filterOptions.maxDate || null,
        raw_row_count: Number(analysis.rawRowCount || parsed.totalRows || 0),
        component_row_count: Number(analysis.componentRowCount || (analysis.rows || []).length || 0),
        unique_bag_count: Number(analysis.totalUniqueBags || 0),
        excluded_component_count: Number(analysis.excludedComponentCount || 0),
        validation,
        filter_options: filterOptions,
        created_by: currentUserId
      })
      .select("id")
      .single();

    if (error) throw new Error("สร้างชุดข้อมูลวิเคราะห์ออกหน่วยไม่สำเร็จ: " + error.message + " | กรุณารัน SQL v2.9.16");
    return data.id;
  }

  async function stageOutreachRows(batchId, analysis, options = {}) {
    const client = getClient();
    const rows = analysis?.rows || [];
    const chunkSize = 750;
    emitOutreachProgress(options, "outreach-save", 0, rows.length, `กำลังบันทึกข้อมูลวิเคราะห์ 0/${rows.length.toLocaleString()} รายการ`);

    for (let start = 0; start < rows.length; start += chunkSize) {
      const chunk = rows.slice(start, start + chunkSize).map(row => toOutreachDbRow(batchId, row));
      const { error } = await client.from("minimum_stock_outreach_rows").insert(chunk);
      if (error) {
        throw new Error(`บันทึกข้อมูลวิเคราะห์ช่วง ${start + 1}-${Math.min(start + chunkSize, rows.length)} ไม่สำเร็จ: ${error.message}`);
      }
      const current = Math.min(start + chunkSize, rows.length);
      emitOutreachProgress(options, "outreach-save", current, rows.length, `กำลังบันทึกข้อมูลวิเคราะห์ ${current.toLocaleString()}/${rows.length.toLocaleString()} รายการ`);
    }

    const { error: readyError } = await client
      .from("minimum_stock_outreach_batches")
      .update({ status: "ready" })
      .eq("id", batchId);
    if (readyError) throw new Error("ยืนยันชุดข้อมูลวิเคราะห์ไม่สำเร็จ: " + readyError.message);
  }

  async function discardOutreachBatch(batchId) {
    if (!batchId) return;
    const client = getClient();
    try {
      await client.from("minimum_stock_outreach_batches").delete().eq("id", batchId);
    } catch (err) {
      console.warn("discard outreach batch failed", err);
    }
  }

  async function activateOutreachBatch(batchId) {
    const client = getClient();
    const { data, error } = await client.rpc("minimum_stock_outreach_activate_batch", { p_batch_id: batchId });
    if (error) throw new Error("เปิดใช้ชุดข้อมูลวิเคราะห์ล่าสุดไม่สำเร็จ: " + error.message);
    return data;
  }

  async function clearAllOutreachBatches() {
    if (!isConfigured()) return { ok: true, deleted_batches: 0 };
    const client = getClient();
    const { data, error } = await client.rpc("minimum_stock_outreach_clear_all");
    if (error) throw new Error("ล้างข้อมูลวิเคราะห์ออกหน่วยไม่สำเร็จ: " + error.message);
    cachedOutreachSnapshot = null;
    return data || { ok: true };
  }

  async function cleanupOldSnapshots(keepId) {
    const client = getClient();
    const { error } = await client.rpc("minimum_stock_delete_other_snapshots", { p_keep_id: keepId });
    if (error) throw new Error("ล้าง snapshot เก่าหลังบันทึกสำเร็จไม่ครบ: " + error.message);
  }

  async function saveSnapshot(parsed, options = {}) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");

    const payload = {
      file_name: parsed.fileName,
      calculated_at: parsed.calculatedAt,
      total_rows: parsed.totalRows,
      released_rows: parsed.releasedRows,
      result_rows: parsed.resultRows,
      start_date: parsed.startDate || null,
      end_date: parsed.endDate || null,
      results: parsed.results || [],
      stock_rows: parsed.stockRows || [],
      usage_history_rows: parsed.usageHistoryRows || [],
      in_history_rows: parsed.inHistoryRows || [],
      raw_preview: parsed.rawPreview || [],
      outreach_analysis: compactOutreachAnalysis(parsed.outreachAnalysis, options.outreachBatchId || "")
    };

    let response = await client
      .from(getTableName())
      .insert(payload)
      .select(SUMMARY_SELECT)
      .single();

    // v2.9.16: ไม่ให้คอลัมน์ outreach_analysis รุ่นเก่าทำให้การอัปเดต LIS ทั้งชุดล้ม
    // ฐาน master ถูกอัปเดตก่อน snapshot อยู่แล้ว จึง retry snapshot แบบ legacy ได้อย่างปลอดภัย
    if (response.error && /outreach_analysis|PGRST204|column .* does not exist/i.test(String(response.error.message || response.error.code || ""))) {
      const legacyPayload = { ...payload };
      delete legacyPayload.outreach_analysis;
      console.warn("Snapshot schema is legacy; retrying without outreach_analysis.");
      response = await client
        .from(getTableName())
        .insert(legacyPayload)
        .select(SUMMARY_SELECT)
        .single();
    }

    if (response.error) {
      throw new Error("บันทึก Dashboard ลง Supabase ไม่สำเร็จ: " + String(response.error.message || response.error));
    }
    cachedSummarySnapshot = response.data;
    cachedFullSnapshot = null;
    return response.data;
  }

  async function getDashboard(options = {}) {
    if (!isConfigured()) return fallbackGetDashboard(options.gasWebAppUrl);

    // Full snapshot contains stock_rows for one-to-one verification of
    // Location Patient/ReadyToIssue. Summary JSON alone cannot prove availability.
    const snapshot = await getLatestSnapshot({
      full: true,
      forceRefresh: Boolean(options.forceRefresh)
    });
    const dashboard = toDashboard(snapshot);
    if (!snapshot) return dashboard;
    const checked = reconcileDashboardCurrentStock(snapshot);
    return { ...dashboard, results: checked.results, stockAudit: checked.stockAudit };
  }

  // v2.9.127: read-only planning view; keep the existing Minimum Stock formula intact.
  function classifyDonationProduct(productType) {
    const p = String(productType || "").trim().toLowerCase();
    const lprc = /leukocyte[ -]poor (?:prc|packed red cell)|(^|[^a-z0-9])lprc([^a-z0-9]|$)/i.test(p);
    const ldprc = /leukocyte[ -]depleted (?:prc|pack(?:ed)? red cell)|(^|[^a-z0-9])ldprc([^a-z0-9]|$)/i.test(p);
    return lprc === ldprc ? null : (lprc ? "LPRC" : "LDPRC");
  }

  function buildDonationPlanning(snapshot) {
    const meta = toDashboard(snapshot);
    const base = { fileName: meta.fileName || "", calculatedAt: meta.calculatedAt || "" };
    const fail = reason => ({ ...base, ok: false, reason, rows: [] });
    if (!snapshot) return fail("ยังไม่มีข้อมูล LIS Snapshot");
    const records = snapshot.stock_rows ?? snapshot.stockRows;
    if (!Array.isArray(records) || !records.length) return fail("ไม่พบรายการถุงใน LIS Snapshot จึงไม่สามารถยืนยันยอดแยกชนิดได้");
    const groups = ["A", "B", "O", "AB"];
    const types = ["LPRC", "LDPRC"];
    const mapped = [];
    const seen = new Map();
    for (const record of records) {
      const type = String(record?.type || "").trim();
      const status = normalizeCurrentStockStatus(record?.status);
      const bag = normalizeBagKey(record?.bagNumber);
      const group = String(record?.bloodGroup || "").trim();
      if (isSplitSubunitBagNumber(bag) || status === "OTHER") { mapped.push(record); continue; }
      const split = classifyDonationProduct(record?.productType);
      if (type !== "LPRC / LDPRC") {
        if (split || matchProductGroup(record?.productType)?.key === "PRC") return fail("พบ ProductType เม็ดเลือดแดงไม่สอดคล้องกับกลุ่มใน Snapshot");
        mapped.push(record); continue;
      }
      if (!split || !bag || !groups.includes(group)) return fail("พบถุง LPRC / LDPRC ที่แยก ProductType, หมู่เลือด หรือเลขถุงไม่ได้ กรุณาตรวจสอบ LIS ล่าสุด");
      const key = `${group}||${bag.replace(/\.00$/, "")}`;
      if (seen.has(key) && seen.get(key) !== split) return fail("พบเลขถุงซ้ำที่ระบุทั้ง LPRC และ LDPRC กรุณาตรวจสอบ LIS ล่าสุด");
      seen.set(key, split);
      mapped.push({ ...record, type: split, bloodGroup: group });
    }
    // Reuse the original deduplication, status and location rules, with only the PRC type split.
    const results = types.flatMap(type => groups.map(bloodGroup => ({ type, bloodGroup, minimumStock: 0 })));
    const checked = reconcileDashboardCurrentStock({ results, stock_rows: mapped });
    if (!checked.stockAudit.verified) return fail(checked.stockAudit.reason);
    return { ...base, ok: true, rows: checked.results.map(row => ({
      type: row.type, bloodGroup: row.bloodGroup, gross: row.grossBeforePatient, available: row.netAvailable,
      pending: row.pendingScreening, patient: row.patientManual,
      total: row.netAvailable + row.pendingScreening
    })) };
  }

  async function getDonationPlanning() {
    if (!isConfigured()) throw new Error("หน้าวางแผนบริจาคต้องเชื่อมต่อ Supabase");
    const snapshot = await getLatestSnapshot({ full: true, forceRefresh: true });
    return buildDonationPlanning(snapshot);
  }

  async function getMobilePlanning(options = {}) {
    const selectedDate = options.selectedDate || todayYmd();
    const planDays = Number(options.planDays || 14);

    if (!isConfigured()) {
      return fallbackMobilePlanning(options.gasWebAppUrl, selectedDate, planDays);
    }

    const snapshot = await getLatestSnapshot({ full: true });
    if (!snapshot) {
      return { ok: true, selectedDate, planDays, planningRows: [], stockRows: [], message: "ยังไม่มีข้อมูล Mobile Unit Planning" };
    }
    return buildMobilePlanningData(snapshot, selectedDate, planDays);
  }

  async function ensureOutreachSchema() {
    if (!isConfigured()) {
      throw new Error("การอัปเดต LIS ต้องใช้ Supabase");
    }
    const client = getClient();

    // v2.9.34: multi-select filters + Blood KPI + presentation-ready trend
    const { data, error } = await client.rpc("minimum_stock_schema_status_v2934");
    const missingRpc = error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""));
    if (missingRpc) {
      throw new Error("Supabase ยังไม่ได้ติดตั้งโครงสร้าง v2.9.34 | กรุณารัน SQL-v2.9.34-MULTI-FILTER-KPI-CHARTS.sql 1 ครั้ง");
    }
    if (error) {
      throw new Error("ตรวจสอบโครงสร้าง Supabase ไม่สำเร็จ: " + error.message + " | กรุณารัน SQL-v2.9.34-MULTI-FILTER-KPI-CHARTS.sql");
    }
    if (data && data.ok === false) {
      throw new Error(data.message || "โครงสร้าง Supabase v2.9.34 ยังไม่พร้อม | กรุณารัน SQL-v2.9.34-MULTI-FILTER-KPI-CHARTS.sql");
    }
    return data || { ok: true };
  }

  async function ensureLisUploadPerformancePatchV2968() {
    if (!isConfigured()) return { ok: true };
    const client = getClient();
    const { data, error } = await client.rpc("minimum_stock_lis_upload_patch_status_v2968");
    if (error && /Could not find the function|PGRST202|does not exist|schema cache/i.test(String(error.message || error.code || ""))) {
      throw new Error("Supabase ยังไม่ได้ติดตั้งตัวแก้อัปโหลด LIS v2.9.68 | กรุณารันไฟล์ SQL-v2.9.68-LIS-UPLOAD-TIMEOUT-FIX.sql 1 ครั้ง แล้วลองอัปโหลดใหม่");
    }
    if (error) {
      throw new Error("ตรวจสอบตัวแก้อัปโหลด LIS v2.9.68 ไม่สำเร็จ: " + error.message);
    }
    return data || { ok: true };
  }

  async function getLisDataState() {
    if (!isConfigured()) return { baselineEstablished: false, masterCount: 0, uniqueBags: 0, latestUpload: {} };
    const client = getClient();

    let { data, error } = await client.rpc("minimum_stock_lis_data_state_v2916");

    if (error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""))) {
      const previous = await client.rpc("minimum_stock_lis_data_state_v2914");
      data = previous.data;
      error = previous.error;
    }

    if (error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""))) {
      const legacy = await client.rpc("minimum_stock_lis_data_state");
      data = legacy.data;
      error = legacy.error;
    }

    if (error) throw new Error("โหลดสถานะฐาน LIS ไม่สำเร็จ: " + error.message + " | กรุณารัน SQL v2.9.16");
    return data || { baselineEstablished: false, masterCount: 0, uniqueBags: 0, latestUpload: {} };
  }

  function normalizeOutreachFilters(filters = {}) {
    const normalizeList = (many, one) => Array.from(new Set((Array.isArray(many) ? many : (one ? [one] : []))
      .map(value => String(value || "").trim())
      .filter(Boolean)));
    return {
      dateFrom: filters.dateFrom || "",
      dateTo: filters.dateTo || "",
      sourceGroups: normalizeList(filters.sourceGroups, filters.sourceGroup),
      sources: normalizeList(filters.sources, filters.source),
      productTypes: normalizeList(filters.productTypes, filters.productType),
      bloodGroups: normalizeList(filters.bloodGroups, filters.bloodGroup),
      rhs: normalizeList(filters.rhs, filters.rh)
    };
  }

  function getOutreachProductFamily(productType) {
    const p = String(productType || "").trim().toLowerCase();
    if (!p) return "UNKNOWN";

    if (p.includes("cryo-removed plasma") || p.includes("cryo removed plasma")) return "PLASMA";
    if (p.includes("cryoprecipitate") || /(^|[^a-z])cryo([^a-z]|$)/i.test(p)) return "CRYO";
    if (p.includes("platelet") || /(^|[^a-z0-9])(sdp|ldpc|ldppc|ppc)([^a-z0-9]|$)/i.test(p)) return "PLATELET";
    if (p.includes("fresh frozen plasma") || p.includes("frozen plasma") || p.includes("plasma") || /(^|[^a-z0-9])ffp([^a-z0-9]|$)/i.test(p)) return "PLASMA";
    if (p.includes("red cell") || p.includes("packed cell") || /(^|[^a-z0-9])(prc|lprc|ldprc|rbc)([^a-z0-9]|$)/i.test(p)) return "RBC";
    if (p.includes("whole blood")) return "WHOLE_BLOOD";
    if (p.includes("buffy coat")) return "BUFFY_COAT";
    if (p.includes("autologous")) return "AUTOLOGOUS";

    return `OTHER:${p.replace(/\s+/g, " ").toUpperCase()}`;
  }

  function getOutreachFamilyKeyFromBagNumber(bagNumber, productType) {
    const clean = String(bagNumber || "").trim().toUpperCase();
    if (!clean) return "";
    const bag = clean.replace(/\.S\d+$/i, "");
    return `${bag}||${getOutreachProductFamily(productType)}`;
  }

  function buildOutreachMonthlyTrendFromRows(year, rows = [], filters = {}) {
    const safeYear = Number(year || new Date().getFullYear());
    const families = new Map();

    (Array.isArray(rows) ? rows : []).forEach((row) => {
      if (!row || row.aggregateEligible === false) return;
      const familyKey = getOutreachFamilyKeyFromBagNumber(row.bagNumber, row.productType);
      if (!familyKey) return;
      const cohortDate = parseYmdDate(row.cohortDate || getOutreachCohortDate(row.sourceGroup, row.collectDate, row.dateStockIn));
      const current = families.get(familyKey) || {
        cohortDate: null,
        hasUsed: false,
        hasRejected: false,
        hasExpired: false,
        hasOtherDiscard: false,
        hasConflict: false
      };
      if (cohortDate && (!current.cohortDate || cohortDate < current.cohortDate)) current.cohortDate = cohortDate;
      const status = String(row.status || "");
      const outcomeCode = String(row.outcomeCode || "");
      if (status === "Released" || status === "Dedicated" || outcomeCode === "used") current.hasUsed = true;
      if (status === "Rejected" || outcomeCode === "rejected") current.hasRejected = true;
      if (status === "Expired" || outcomeCode === "expired") current.hasExpired = true;
      if (["Destroyed","Discarded","Disposed"].includes(status) || ["other_discard","destroyed"].includes(outcomeCode)) current.hasOtherDiscard = true;
      if (outcomeCode === "conflict") current.hasConflict = true;
      families.set(familyKey, current);
    });

    const years = new Set();
    const months = Array.from({ length: 12 }, (_, index) => ({
      month: index + 1,
      stockIn: 0,
      released: 0,
      expired: 0,
      rejected: 0,
      unresolved: 0
    }));

    families.forEach((family) => {
      const d = family.cohortDate;
      if (!(d instanceof Date) || isNaN(d)) return;
      const y = d.getFullYear();
      years.add(y);
      if (y !== safeYear) return;
      const bucket = months[d.getMonth()];
      bucket.stockIn += 1;
      if (family.hasUsed) bucket.released += 1;
      else if (family.hasRejected || family.hasOtherDiscard) bucket.rejected += 1;
      else if (family.hasExpired) bucket.expired += 1;
      else bucket.unresolved += 1;
    });

    return {
      year: safeYear,
      years: Array.from(years).filter(Number.isFinite).sort((a, b) => b - a),
      months
    };
  }

  async function runOutreachReport(filters = {}) {
    const client = getClient();
    const f = normalizeOutreachFilters(filters);
    const params = {
      p_date_from: f.dateFrom || null,
      p_date_to: f.dateTo || null,
      p_source_groups: f.sourceGroups.length ? f.sourceGroups : null,
      p_donate_sources: f.sources.length ? f.sources : null,
      p_product_types: f.productTypes.length ? f.productTypes : null,
      p_blood_groups: f.bloodGroups.length ? f.bloodGroups : null,
      p_rhs: f.rhs.length ? f.rhs : null
    };
    // v2.9.124: use private snapshot-backed Bag Family report when the approved
    // Supabase activation SQL has been installed. A missing function falls back
    // to legacy, never silently replace a genuine calculation/permission error.
    const canonical = await client.rpc("minimum_stock_outreach_master_report_v29124", params);
    if (!canonical.error) return { ...(canonical.data || { summary: {}, groups: [], sources: [] }), __canonical: true };
    if (!/Could not find the function|PGRST202|42883|does not exist/i.test(String(canonical.error.message || canonical.error.code || ""))) {
      throw new Error("รายงาน Bag Family v2.9.124 ไม่สำเร็จ: " + canonical.error.message);
    }
    let { data, error } = await client.rpc("minimum_stock_outreach_master_report_v2934", params);
    const missing = error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""));
    if (missing) {
      const multiRequested = f.sourceGroups.length > 1 || f.sources.length > 1 || f.bloodGroups.length > 1 || f.rhs.length > 1;
      if (multiRequested) throw new Error("Supabase ยังไม่ได้ติดตั้งตัวกรองหลายรายการ v2.9.34 | กรุณารัน SQL-v2.9.34-MULTI-FILTER-KPI-CHARTS.sql");
      const legacyParams = {
        p_date_from: f.dateFrom || null,
        p_date_to: f.dateTo || null,
        p_source_group: f.sourceGroups[0] || null,
        p_donate_source: f.sources[0] || null,
        p_product_types: f.productTypes.length ? f.productTypes : null,
        p_blood_group: f.bloodGroups[0] || null,
        p_rh: f.rhs[0] || null
      };
      const previous = await client.rpc("minimum_stock_outreach_master_report_v2933", legacyParams);
      data = previous.data;
      error = previous.error;
    }
    if (error) throw new Error("คำนวณรายงานวิเคราะห์ออกหน่วยไม่สำเร็จ: " + error.message);
    return { ...(data || { summary: {}, groups: [], sources: [] }), __canonical: false };
  }

  async function getOutreachMonthlyTrend(year, filters = {}) {
    const client = getClient();
    const f = normalizeOutreachFilters(filters);
    const safeYear = Number(year || new Date().getFullYear());
    const params = {
      p_year: safeYear,
      p_date_from: f.dateFrom || null,
      p_date_to: f.dateTo || null,
      p_source_groups: f.sourceGroups.length ? f.sourceGroups : null,
      p_donate_sources: f.sources.length ? f.sources : null,
      p_product_types: f.productTypes.length ? f.productTypes : null,
      p_blood_groups: f.bloodGroups.length ? f.bloodGroups : null,
      p_rhs: f.rhs.length ? f.rhs : null
    };
    // Keep trend and summary on the same indexed cached family cohort assignment.
    const canonical = await client.rpc("minimum_stock_outreach_monthly_trend_v29124", params);
    if (!canonical.error) return { ...(canonical.data || { year: safeYear, years: [], months: [] }), __canonical: true };
    if (!/Could not find the function|PGRST202|42883|does not exist/i.test(String(canonical.error.message || canonical.error.code || ""))) {
      throw new Error("แนวโน้ม Bag Family v2.9.124 ไม่สำเร็จ: " + canonical.error.message);
    }
    let { data, error } = await client.rpc("minimum_stock_outreach_monthly_trend_v2934", params);
    const missing = error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""));
    if (missing) {
      const multiRequested = f.sourceGroups.length > 1 || f.sources.length > 1 || f.bloodGroups.length > 1 || f.rhs.length > 1;
      if (!multiRequested) {
        const legacyParams = {
          p_year: safeYear,
          p_date_from: f.dateFrom || null,
          p_date_to: f.dateTo || null,
          p_source_group: f.sourceGroups[0] || null,
          p_donate_source: f.sources[0] || null,
          p_product_types: f.productTypes.length ? f.productTypes : null,
          p_blood_group: f.bloodGroups[0] || null,
          p_rh: f.rhs[0] || null
        };
        const previous = await client.rpc("minimum_stock_outreach_monthly_trend_v2933", legacyParams);
        data = previous.data;
        error = previous.error;
      }
    }
    if (!error) return data || { year: safeYear, years: [], months: [] };

    try {
      console.warn("outreach monthly trend rpc failed, fallback to family-complete client aggregation", error);
      const cacheKey = JSON.stringify(f);
      const now = Date.now();
      let fallbackRows = outreachTrendFallbackRowsCache.key === cacheKey && (now - outreachTrendFallbackRowsCache.at) < 30000
        ? outreachTrendFallbackRowsCache.rows
        : null;
      if (!fallbackRows) {
        const loaded = await getOutreachFamilyRows(f);
        fallbackRows = loaded?.rows || [];
        outreachTrendFallbackRowsCache = { key: cacheKey, rows: fallbackRows, at: now };
      }
      return buildOutreachMonthlyTrendFromRows(safeYear, fallbackRows, f);
    } catch (fallbackErr) {
      throw new Error("โหลดกราฟแนวโน้มรายเดือนไม่สำเร็จ: " + (fallbackErr?.message || error?.message || error));
    }
  }

  async function getOutreachFilterOptions() {
    const client = getClient();
    let { data, error } = await client.rpc("minimum_stock_outreach_filter_options_v2930");
    if (error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""))) {
      const previous = await client.rpc("minimum_stock_outreach_filter_options_v2916");
      data = previous.data;
      error = previous.error;
    }
    if (error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""))) {
      const previous = await client.rpc("minimum_stock_outreach_filter_options_v2915");
      data = previous.data;
      error = previous.error;
    }
    if (error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""))) {
      const legacy = await client.rpc("minimum_stock_outreach_filter_options");
      data = legacy.data;
      error = legacy.error;
    }
    if (error) throw new Error("โหลดตัวกรองรายงานไม่สำเร็จ: " + error.message);
    return data || {};
  }

  async function getOutreachFilterBootstrap() {
    if (!isConfigured()) throw new Error("รายงานวิเคราะห์ผลถุงเลือดต้องใช้ Supabase");
    await ensureOutreachSchema();
    const [state, latestUpload, filterOptions] = await Promise.all([
      getLisDataState(),
      getLatestLisUpload(),
      getOutreachFilterOptions()
    ]);
    return {
      ok: true,
      batchId: state?.baselineEstablished ? "master" : "",
      calculatedAt: latestUpload?.created_at || "",
      fileName: latestUpload?.file_name || "",
      sourceStartDate: filterOptions?.minDate || state?.masterMinDate || "",
      sourceEndDate: filterOptions?.maxDate || state?.masterMaxDate || "",
      filterOptions: filterOptions || {},
      filters: {},
      validation: { ...(latestUpload?.validation || {}), masterReviewCount: Number(state?.reviewCount || 0) },
      dataState: state || {},
      latestUpload: latestUpload || null,
      report: null,
      reportLoaded: false
    };
  }

  async function getOutreachReviewRows(limit = 100) {
    const client = getClient();
    const { data, error } = await client
      .from("minimum_stock_outreach_master")
      .select("component_key,bag_number,product_type,blood_group,rh,donate_source,source_group,collect_date,cohort_date,date_stock_in,date_stock_out,status,destroy_reason,outcome_code,aggregate_eligible,needs_review,duplicate_count")
      .eq("needs_review", true)
      .order("date_stock_in", { ascending: false, nullsFirst: false })
      .limit(Math.max(1, Math.min(500, Number(limit || 100))));
    if (error) throw new Error("โหลดรายการที่ต้องตรวจสอบไม่สำเร็จ: " + error.message);
    return (data || []).map(fromOutreachDbRow);
  }

  async function getLatestLisUpload() {
    const client = getClient();
    const { data, error } = await client
      .from("minimum_stock_lis_uploads")
      .select("id,created_at,file_name,upload_mode,source_start_date,source_end_date,raw_row_count,component_row_count,unique_bag_count,excluded_component_count,upserted_count,validation")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error("โหลดข้อมูลอัปเดต LIS ล่าสุดไม่สำเร็จ: " + error.message);
    return data || null;
  }

  async function getOutreachAnalysis(options = {}) {
    if (!isConfigured()) throw new Error("รายงานวิเคราะห์ผลถุงเลือดออกหน่วยต้องใช้ Supabase");
    await ensureOutreachSchema();
    if (options.forceRefresh) cachedOutreachSnapshot = null;

    const filters = normalizeOutreachFilters(options.filters || {});
    const hasFilters = Boolean(
      filters.dateFrom || filters.dateTo || filters.sourceGroups.length || filters.sources.length ||
      filters.productTypes.length || filters.bloodGroups.length || filters.rhs.length
    );
    if (!hasFilters && !options.forceRefresh && cachedOutreachSnapshot) return cachedOutreachSnapshot;

    const [state, latestUpload, report] = await Promise.all([
      getLisDataState(),
      getLatestLisUpload(),
      runOutreachReport(filters)
    ]);

    if (!state.baselineEstablished) {
      return { ok: true, message: "ยังไม่มีข้อมูลวิเคราะห์ผลถุงเลือดออกหน่วย", report: { summary: {}, groups: [], sources: [] }, filterOptions: {} };
    }

    // v2.9.12: ตัวกรองเป็นข้อมูลประกอบ ไม่ควรทำให้ทั้งรายงานเปิดไม่ได้
    // หาก RPC ตัวกรอง scan ฐานย้อนหลังนานจน statement timeout ให้เปิดรายงานหลักต่อ
    // และใช้ช่วงวันที่จาก data state เป็น fallback แทน
    let filterOptions = {
      minDate: state.masterMinDate || "",
      maxDate: state.masterMaxDate || "",
      sourceGroups: [],
      sources: [],
      products: [],
      bloodGroups: [],
      rhs: []
    };
    let filterWarning = "";
    try {
      const loadedFilterOptions = await getOutreachFilterOptions();
      filterOptions = { ...filterOptions, ...(loadedFilterOptions || {}) };
    } catch (filterErr) {
      filterWarning = String(filterErr?.message || filterErr || "");
      console.warn("outreach filter options fallback", filterErr);
    }

    let reviewRows = [];
    if (!hasFilters) reviewRows = await getOutreachReviewRows(100);

    const result = {
      ok: true,
      message: "โหลดรายงานวิเคราะห์ผลถุงเลือดออกหน่วยสำเร็จ",
      batchId: "master",
      fileName: latestUpload?.file_name || "",
      calculatedAt: latestUpload?.created_at || "",
      sourceStartDate: filterOptions.minDate || state.masterMinDate || "",
      sourceEndDate: filterOptions.maxDate || state.masterMaxDate || "",
      rawRowCount: Number(latestUpload?.raw_row_count || 0),
      componentRowCount: Number(state.masterCount || 0),
      totalUniqueBags: Number(state.uniqueBags || 0),
      excludedComponentCount: Number(latestUpload?.excluded_component_count || 0),
      validation: { ...(latestUpload?.validation || {}), masterReviewCount: Number(state.reviewCount || 0) },
      filterOptions,
      filterWarning,
      reviewRows,
      report,
      filters,
      dataState: state,
      latestUpload
    };

    if (!hasFilters) cachedOutreachSnapshot = result;
    return result;
  }

  async function getBloodKpiRedCellDependency(year = null) {
    if (!isConfigured()) throw new Error("KPI เลือดต้องใช้ Supabase");
    await ensureOutreachSchema();
    const client = getClient();
    const safeYear = year === null || year === undefined || year === "" ? null : Number(year);
    const params = { p_year: Number.isFinite(safeYear) ? safeYear : null };

    let { data, error } = await client.rpc("minimum_stock_rbc_trc_dependency_v2936", params);
    const missingFn = (err) => err && /Could not find the function|PGRST202|does not exist|schema cache/i.test(String(err.message || err.code || ""));

    if (missingFn(error)) {
      const v2935 = await client.rpc("minimum_stock_rbc_trc_dependency_v2935", params);
      data = v2935.data;
      error = v2935.error;
      if (data && typeof data === "object") data.sdrTrackingReady = false;
    }

    if (missingFn(error)) {
      const legacy = await client.rpc("minimum_stock_rbc_trc_dependency_v2934", params);
      data = legacy.data;
      error = legacy.error;
      if (data && typeof data === "object") {
        data.specialTrackingReady = false;
        data.sdrTrackingReady = false;
      }
    }

    if (error) throw new Error("โหลด KPI การพึ่งพาเลือดแดงจากสภากาชาดไทยไม่สำเร็จ: " + error.message);
    if (data && typeof data === "object") {
      if (data.specialTrackingReady !== false) data.specialTrackingReady = true;
      if (data.sdrTrackingReady !== false) data.sdrTrackingReady = true;
    }
    return data || { year: null, years: [], summary: {}, months: [], specialTrackingReady: false, sdrTrackingReady: false };
  }

  async function getHistoricalMinimumDay(date) {
    if (!isConfigured()) throw new Error("สต๊อกย้อนหลังต้องใช้ Supabase");
    const client = getClient();
    const { data, error } = await client.rpc("minimum_stock_historical_day_v2973", { p_day: String(date || "").slice(0, 10) });
    if (error) throw new Error("โหลดสต๊อกย้อนหลังไม่สำเร็จ: " + error.message);
    return data || { rows: [], canEvaluate: false };
  }

  async function getCqiOutings(dateFrom, dateTo) {
    const client=getClient();
    const {data,error}=await client.from('minimum_stock_cqi_mobile_outings').select('*')
      .gte('outing_date',dateFrom).lte('outing_date',dateTo).order('outing_date',{ascending:false});
    if(error) throw new Error('โหลดรายการออกหน่วยไม่ได้: '+error.message);
    return data||[];
  }

  async function getCqiPlans(dateFrom, dateTo) {
    const {data,error}=await getClient().from('minimum_stock_cqi_decision_plans').select('*')
      .gte('outing_date',dateFrom).lte('outing_date',dateTo).order('outing_date',{ascending:false});
    if(error) throw new Error('โหลดแผน CQI ไม่สำเร็จ: '+error.message);
    return data||[];
  }


  async function registerCqiPlan({decisionAt,evidenceRef,outingDate,site}) {
    const {data,error}=await getClient().rpc('minimum_stock_cqi_register_decision_v2980',{
      p_decision_at:decisionAt,p_evidence_ref:evidenceRef,p_outing_date:outingDate,p_site:site
    });
    if(error) throw new Error('บันทึกแผน CQI ไม่สำเร็จ: '+error.message);
    return data;
  }

  async function updateCqiPlan({id,decisionAt,evidenceRef,outingDate,site,reason}) {
    const {data,error}=await getClient().rpc('minimum_stock_cqi_update_decision_v2982',{
      p_id:id,p_decision_at:decisionAt,p_evidence_ref:evidenceRef,p_outing_date:outingDate,p_site:site,p_reason:reason
    });
    if(error) throw new Error('แก้ไขแผน CQI ไม่สำเร็จ: '+error.message);
    return data;
  }

  async function archiveCqiPlan(id,reason) {
    const {error}=await getClient().rpc('minimum_stock_cqi_archive_decision_v2988',{
      p_id:id,p_reason:reason
    });
    if(error) throw new Error('ยกเลิกรายการ KPI 1 ไม่สำเร็จ: '+error.message);
  }

  async function uploadCqiEvidence(file) {
    if (!file || !['image/jpeg','image/png','image/webp'].includes(file.type) || file.size>5*1024*1024) throw new Error('รูปต้องเป็น JPG, PNG หรือ WebP ขนาดไม่เกิน 5 MB');
    const {data:{user},error:authError}=await getClient().auth.getUser();
    if(authError||!user)throw new Error('กรุณาเข้าสู่ระบบก่อนแนบรูป');
    const extension={'image/jpeg':'jpg','image/png':'png','image/webp':'webp'}[file.type];
    const path=`${user.id}/${crypto.randomUUID()}.${extension}`;
    const {error}=await getClient().storage.from('minimum-stock-cqi-evidence').upload(path,file,{contentType:file.type,upsert:false});
    if(error)throw new Error('อัปโหลดรูปไม่ได้: '+error.message);
    return path;
  }

  async function attachCqiEvidence(id,path,reason) {
    const {data,error}=await getClient().rpc('minimum_stock_cqi_attach_evidence_v2983',{
      p_id:id,p_path:path,p_reason:reason
    });
    if(error)throw new Error('ผูกรูปเข้ากับแผนไม่ได้: '+error.message);
    return data;
  }

  async function discardCqiEvidenceUpload(path) {
    if(!path)return;
    await getClient().storage.from('minimum-stock-cqi-evidence').remove([path]);
  }

  async function getCqiEvidenceUrl(path) {
    const {data,error}=await getClient().storage.from('minimum-stock-cqi-evidence').createSignedUrl(path,60);
    if(error||!data?.signedUrl)throw new Error(error?.message||'ไม่พบรูปหลักฐาน');
    return data.signedUrl;
  }

  async function saveCqiOuting(payload) {
    const client=getClient();
    const fields=['outing_date','site','start_at','inspected_by_name','area_ok','ventilation_ok','workstations_ok','equipment_ok','donor_beds_ok','consumables_ok','emergency_kit_ok','cold_chain_ok','facilities_ok','issue_text','resolution_text'];
    const record=Object.fromEntries(fields.map(key=>[key,payload[key]]));
    const query=payload.id ? client.from('minimum_stock_cqi_mobile_outings').update(record).eq('id',payload.id)
      :client.from('minimum_stock_cqi_mobile_outings').insert(record);
    const {data,error}=await query.select('*').single();
    if(error) throw new Error('บันทึกการออกหน่วยไม่ได้: '+error.message);
    return data;
  }

  async function confirmCqiOuting(id) {
    const {data,error}=await getClient().rpc('minimum_stock_cqi_confirm_outing_v2976',{p_id:id});
    if(error) throw new Error('ยืนยันความพร้อมไม่ได้: '+error.message);
    return data;
  }

  async function getTrcMinimumReview(filters = {}) {
    if (!isConfigured()) throw new Error("KPI เทียบ Minimum Stock ต้องใช้ Supabase");
    const client = getClient();
    const dateFrom = String(filters?.dateFrom || "").slice(0, 10) || null;
    const dateTo = String(filters?.dateTo || "").slice(0, 10) || null;
    const { data, error } = await client.rpc("minimum_stock_trc_minimum_review_v2961", {
      p_date_from: dateFrom,
      p_date_to: dateTo
    });
    if (error) {
      const message = String(error.message || error.code || "");
      if (/Could not find the function|PGRST202|does not exist|schema cache/i.test(message)) {
        return {
          schemaReady: false,
          message: "ยังไม่ได้ติดตั้ง KPI เทียบ Minimum Stock v2.9.61 | กรุณารัน SQL-v2.9.61-TRC-MINIMUM-REVIEW.sql 1 ครั้ง",
          summary: {},
          monthly: [],
          days: []
        };
      }
      if (/statement timeout|canceling statement|cancelling statement/i.test(message)) {
        return {
          schemaReady: false,
          performancePatchRequired: true,
          message: "การคำนวณเดิมใช้เวลานานเกินไป กรุณารัน SQL-v2.9.64-TRC-MINIMUM-REVIEW-PERFORMANCE.sql 1 ครั้ง แล้วลองใหม่",
          summary: {},
          monthly: [],
          days: []
        };
      }
      throw new Error("โหลด KPI กาชาดเทียบ Minimum Stock ไม่สำเร็จ: " + error.message);
    }
    return data || { schemaReady: true, summary: {}, monthly: [], days: [] };
  }

  async function getTrcClassification() {
    if (!isConfigured()) throw new Error("ระบบจำแนกต้องใช้ Supabase");
    const state = await getLisDataState();
    if (!state.baselineEstablished) throw new Error("ยังไม่มีประวัติ LIS master กรุณาอัปเดต LIS ก่อน");
    const {data,error} = await getClient().rpc("minimum_stock_trc_class_list_v29131");
    if (error) throw new Error("โหลดระบบจำแนกไม่สำเร็จ: " + error.message + " | ตรวจสอบ SQL-v2.9.131-TRC-CLASSIFICATION.sql");
    if (!Array.isArray(data?.rows) || !Array.isArray(data?.legacyRows) || !Array.isArray(data?.legacyUnmatched)) throw new Error("ผลตอบกลับไม่ครบ ไม่สามารถยืนยันยอดได้");
    return data;
  }
  async function getTrcReasonRules() {
    const {data,error}=await getClient().rpc('minimum_stock_trc_reason_rules_v29135');
    if(error)throw new Error(error.message);
    if(!Array.isArray(data))throw new Error('รายการจัดการเหตุผลไม่ครบ');
    return data;
  }
  async function saveTrcReasonRule(rule) {
    const {data,error}=await getClient().rpc('minimum_stock_trc_reason_rule_save_v29135',{p_rule:rule});
    if(error)throw new Error(error.message);
    if(!Array.isArray(data))throw new Error('ยังยืนยันการบันทึกไม่ได้ กรุณาโหลดใหม่');
    return data;
  }
  async function saveTrcClassification(items) {
    if (!isConfigured()) throw new Error("ระบบจำแนกต้องใช้ Supabase");
    const {data,error} = await getClient().rpc("minimum_stock_trc_class_save_v29131", {p_items:items});
    if (error) throw new Error([error.message, error.code && `SQLSTATE: ${error.code}`, error.hint].filter(Boolean).join(" | "));
    if (data?.ok !== true || data.saved !== items.length) throw new Error("ยังยืนยันผลบันทึกไม่ได้ กรุณาโหลดใหม่ก่อนทำซ้ำ");
    clearCachedSnapshotState();
    return data;
  }

  async function getTrcRareRegistry(limit = 300) {
    if (!isConfigured()) throw new Error("ทะเบียนกาชาดจำเป็นต้องใช้ Supabase");
    const client = getClient();
    const safeLimit = Math.max(1, Math.min(500, Number(limit || 300)));
    const { data, error } = await client.rpc("minimum_stock_trc_rare_list_v2935", { p_limit: safeLimit });
    if (error) {
      if (/Could not find the function|PGRST202|does not exist|schema cache/i.test(String(error.message || error.code || ""))) {
        throw new Error("ยังไม่ได้ติดตั้งทะเบียนกาชาดจำเป็น v2.9.35 | กรุณารัน SQL-v2.9.35-TRC-RARE-REGISTRY.sql 1 ครั้ง");
      }
      throw new Error("โหลดทะเบียนกาชาดจำเป็นไม่สำเร็จ: " + error.message);
    }
    return data || { summary: {}, rows: [] };
  }

  async function saveTrcRareTag(payload = {}) {
    if (!isConfigured()) throw new Error("ทะเบียนกาชาดจำเป็นต้องใช้ Supabase");
    const client = getClient();
    const bagNumber = String(payload.bagNumber || "").trim();
    const productType = String(payload.productType || "").trim();
    const note = String(payload.note || "").trim();
    if (!bagNumber) throw new Error("กรุณายิงหรือกรอก Bag No.");
    if (!productType) throw new Error("กรุณาเลือกชนิดผลิตภัณฑ์");
    const { data, error } = await client.rpc("minimum_stock_trc_rare_upsert_v2935", {
      p_bag_number: bagNumber,
      p_product_type: productType,
      p_note: note
    });
    if (error) {
      if (/Could not find the function|PGRST202|does not exist|schema cache/i.test(String(error.message || error.code || ""))) {
        throw new Error("ยังไม่ได้ติดตั้งทะเบียนกาชาดจำเป็น v2.9.35 | กรุณารัน SQL-v2.9.35-TRC-RARE-REGISTRY.sql 1 ครั้ง");
      }
      throw new Error("บันทึกถุงกาชาดจำเป็นไม่สำเร็จ: " + error.message);
    }
    try { await logAudit("trc_rare_tag_save", { bagNumber, productType }); } catch (_) {}
    return data || { ok: true };
  }

  async function removeTrcRareTag(id) {
    if (!isConfigured()) throw new Error("ทะเบียนกาชาดจำเป็นต้องใช้ Supabase");
    const client = getClient();
    const safeId = Number(id);
    if (!Number.isFinite(safeId)) throw new Error("ไม่พบรายการที่ต้องการยกเลิก");
    const { data, error } = await client.rpc("minimum_stock_trc_rare_remove_v2935", { p_id: safeId });
    if (error) throw new Error("ยกเลิกรายการไม่สำเร็จ: " + error.message);
    try { await logAudit("trc_rare_tag_remove", { id: safeId }); } catch (_) {}
    return data || { ok: true };
  }

  function applyOutreachRowQueryFilters(query, filters = {}) {
    const f = normalizeOutreachFilters(filters);
    if (f.dateFrom) query = query.gte("cohort_date", f.dateFrom);
    if (f.dateTo) query = query.lte("cohort_date", f.dateTo);
    if (f.sourceGroups.length === 1) query = query.eq("source_group", f.sourceGroups[0]);
    if (f.sourceGroups.length > 1) query = query.in("source_group", f.sourceGroups);
    if (f.sources.length === 1) query = query.eq("donate_source", f.sources[0]);
    if (f.sources.length > 1) query = query.in("donate_source", f.sources);
    if (f.productTypes.length === 1) query = query.eq("product_type", f.productTypes[0]);
    if (f.productTypes.length > 1) query = query.in("product_type", f.productTypes);
    if (f.bloodGroups.length === 1) query = query.eq("blood_group", f.bloodGroups[0]);
    if (f.bloodGroups.length > 1) query = query.in("blood_group", f.bloodGroups);
    if (f.rhs.length === 1) query = query.eq("rh", f.rhs[0]);
    if (f.rhs.length > 1) query = query.in("rh", f.rhs);
    return query;
  }

  async function getOutreachFamilyRows(filters = {}, options = {}) {
    if (!isConfigured()) throw new Error("รายงานวิเคราะห์ออกหน่วยต้องใช้ Supabase");
    const client = getClient();
    const f = normalizeOutreachFilters(filters);
    const params = {
      p_date_from: f.dateFrom || null,
      p_date_to: f.dateTo || null,
      p_source_groups: f.sourceGroups.length ? f.sourceGroups : null,
      p_donate_sources: f.sources.length ? f.sources : null,
      p_product_types: f.productTypes.length ? f.productTypes : null,
      p_blood_groups: f.bloodGroups.length ? f.bloodGroups : null,
      p_rhs: f.rhs.length ? f.rhs : null
    };
    const rows = [];
    const chunk = 1000;
    let from = 0;
    while (true) {
      let response = await client
        .rpc("minimum_stock_outreach_family_rows_v2934", params)
        .range(from, from + chunk - 1);
      const { data, error } = response;
      if (error) throw new Error("โหลดสมาชิกถุงต้นทางสำหรับสรุป/ส่งออกไม่สำเร็จ: " + error.message);
      const part = (data || []).map(fromOutreachDbRow);
      rows.push(...part);
      emitOutreachProgress(options, "outreach-family-export", rows.length, 0, `กำลังเตรียมสมาชิกถุงต้นทาง ${rows.length.toLocaleString()} รายการ`);
      if (part.length < chunk) break;
      from += chunk;
    }
    return { rows, count: rows.length };
  }

  // v2.9.139: freshness and data are returned in a single read-only RPC snapshot.
  async function getKpiRefreshStatus(year, fiscal = true) {
    if(!isConfigured())throw new Error("ยังไม่ได้เชื่อมต่อ Supabase");
    const y=Number(year);
    if(!Number.isInteger(y)||y<2001||y>2099)throw new Error("ปี KPI นอกช่วงที่รองรับ (2001–2099)");
    const {data,error}=await getClient().rpc("minimum_stock_kpi_status_v29139",{p_year:y,p_fiscal:Boolean(fiscal)});
    if(error)throw new Error("ตรวจสถานะ KPI ไม่สำเร็จ: "+error.message);
    return data;
  }
  async function getWastageMonthlySummary(year, fiscal = true) {
    if (!isConfigured()) throw new Error("รายงาน Wastage ต้องเชื่อมต่อ Supabase");
    const y=Number(year);
    if(!Number.isInteger(y)||y<2001||y>2099)throw new Error("ปี KPI นอกช่วงที่รองรับ (2001–2099)");
    const {data,error}=await getClient().rpc("minimum_stock_kpi_read_v29139",{p_year:y,p_fiscal:Boolean(fiscal)});
    if(error) {
      if(/PGRST202|42883|Could not find the function|schema cache/i.test(String(error.code||'')+' '+String(error.message||'')))
        throw new Error("กรุณาให้ Admin ติดตั้ง SQL v2.9.139 ระบบคำนวณ KPI อัตโนมัติ");
      throw new Error("อ่าน KPI ไม่สำเร็จ: "+error.message);
    }
    if(data?.status!=="ready" || !Array.isArray(data.rows) || data.rows.length!==48) {
      const messages={pending:"กำลังรอคำนวณ KPI จาก LIS ล่าสุด · ระบบจะคำนวณตามคิวอัตโนมัติ",retry:"คำนวณ KPI ยังไม่สำเร็จ · ระบบจะลองใหม่อัตโนมัติ กรุณาแจ้ง Admin หากยังค้าง",no_data:"ยังไม่มีข้อมูล LIS ในช่วงปีที่เลือก",invalid:"ผลสรุป KPI ไม่ครบหรือไม่มีสิทธิ์อ่านข้อมูล กรุณาแจ้ง Admin"};
      const err=new Error(messages[data?.status]||"ผลสรุป KPI ไม่สมบูรณ์ กรุณาแจ้ง Admin");
      err.kpiStatus=data?.status||"invalid"; throw err;
    }
    return data.rows.map(r=>({...r,kpi_revision:String(data.revision)}));
  }

  // A separately recorded actual count is necessary for an honest discrepancy.
  // The report works even before the optional v2.9.108 table has been installed.
  async function getWastageActualStock(year, fiscal = true) {
    if (!isConfigured()) return {schemaReady:false,rows:[]};
    const y=Number(year);
    if(!Number.isInteger(y)||y<2000||y>2100)throw new Error("ปีไม่ถูกต้อง");
    const start=fiscal?`${y-1}-10-01`:`${y}-01-01`;
    const end=fiscal?`${y}-09-01`:`${y}-12-01`;
    const {data,error}=await getClient().from("minimum_stock_monthly_inventory_checks")
      .select("month_start,product_family,actual_ending,updated_at")
      .gte("month_start",start).lte("month_start",end);
    if(error) {
      if(/42P01|PGRST205|Could not find the table|does not exist|schema cache/i.test(String(error.code||'')+' '+String(error.message||'')))
        return {schemaReady:false,rows:[]};
      throw new Error("อ่านผลตรวจนับจริงไม่สำเร็จ: "+error.message);
    }
    return {schemaReady:true,rows:(data||[]).map(row=>({
      monthStart:row.month_start, productFamily:row.product_family,
      actualEnding:row.actual_ending, updatedAt:row.updated_at
    }))};
  }

  async function saveWastageActualStock(monthStart, productFamily, actualEnding) {
    const access = await getCurrentUserAccess();
    if (!access?.active || access?.role !== 'admin') throw new Error("เฉพาะ Admin สามารถบันทึกยอดตรวจนับจริง");
    if (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(String(monthStart||''))) throw new Error("เดือนที่เลือกไม่ถูกต้อง");
    if (!['RBC','PLASMA','PLATELET','CRYO'].includes(productFamily)) throw new Error("ชนิดผลิตภัณฑ์ไม่ถูกต้อง");
    if (!Number.isSafeInteger(actualEnding) || actualEnding < 0 || actualEnding > 99999999) throw new Error("จำนวนยูนิตไม่ถูกต้อง");
    const {data:{user},error:userError}=await getClient().auth.getUser();
    if(userError||!user) throw new Error("กรุณาเข้าสู่ระบบอีกครั้ง");
    const {error}=await getClient().from('minimum_stock_monthly_inventory_checks').upsert({
      month_start:monthStart, product_family:productFamily, actual_ending:actualEnding,
      updated_by:user.id, updated_at:new Date().toISOString()
    },{onConflict:'month_start,product_family'});
    if(error) throw new Error("บันทึกผลตรวจนับไม่สำเร็จ: "+error.message);
    try { await logAudit('monthly_inventory_count_save',{monthStart,productFamily,actualEnding}); } catch(e) {console.warn('monthly count audit:',e.message);}
    return {ok:true};
  }

  async function getOutreachRows(options = {}) {
    if (!isConfigured()) throw new Error("รายงานวิเคราะห์ออกหน่วยต้องใช้ Supabase");
    const client = getClient();
    const selectFields = "component_key,bag_number,product_type,blood_group,rh,donate_source,source_group,collect_date,cohort_date,date_stock_in,date_stock_out,status,destroy_reason,outcome_code,aggregate_eligible,needs_review,duplicate_count";
    const perPage = Math.max(1, Math.min(1000, Number(options.perPage || 100)));
    const page = Math.max(1, Number(options.page || 1));
    const extraFilters = { ...(options.filters || {}) };
    if (options.sourceGroup) extraFilters.sourceGroups = [options.sourceGroup];
    if (options.source) extraFilters.sources = [options.source];

    const buildQuery = (withCount = false) => {
      let query = client
        .from("minimum_stock_outreach_master")
        .select(selectFields, withCount ? { count: "exact" } : undefined);
      if (!options.includeIneligible) query = query.eq("aggregate_eligible", true);
      query = applyOutreachRowQueryFilters(query, extraFilters);
      return query.order("cohort_date", { ascending: false, nullsFirst: false })
        .order("donate_source", { ascending: true })
        .order("bag_number", { ascending: true });
    };

    if (!options.all) {
      const from = (page - 1) * perPage;
      const to = from + perPage - 1;
      const { data, error, count } = await buildQuery(true).range(from, to);
      if (error) throw new Error("โหลดรายละเอียดรายถุงไม่สำเร็จ: " + error.message);
      return { rows: (data || []).map(fromOutreachDbRow), count: Number(count || 0), page, perPage };
    }

    const rows = [];
    const chunk = 1000;
    let from = 0;
    while (true) {
      const { data, error } = await buildQuery(false).range(from, from + chunk - 1);
      if (error) throw new Error("โหลดข้อมูลสำหรับส่งออกไม่สำเร็จ: " + error.message);
      const part = (data || []).map(fromOutreachDbRow);
      rows.push(...part);
      emitOutreachProgress(options, "outreach-export", rows.length, 0, `กำลังเตรียมข้อมูลส่งออก ${rows.length.toLocaleString()} รายการ`);
      if (part.length < chunk) break;
      from += chunk;
    }
    return { rows, count: rows.length, page: 1, perPage: rows.length };
  }

  async function mergeOutreachBatchToMaster(batchId, parsed, coverage) {
    const client = getClient();
    const analysis = parsed.outreachAnalysis || {};
    const params = {
      p_batch_id: batchId,
      p_file_name: parsed.fileName || "",
      p_upload_mode: coverage?.mode || "rolling_2y",
      p_source_start_date: coverage?.startDate || null,
      p_source_end_date: coverage?.endDate || null,
      p_raw_row_count: Number(analysis.rawRowCount || parsed.totalRows || 0),
      p_component_row_count: Number(analysis.componentRowCount || 0),
      p_unique_bag_count: Number(analysis.totalUniqueBags || 0),
      p_excluded_component_count: Number(analysis.excludedComponentCount || 0),
      p_validation: analysis.validation || {}
    };
    let { data, error } = await client.rpc("minimum_stock_outreach_merge_batch_to_master_v2968", params);
    if (error && /Could not find the function|PGRST202|does not exist|schema cache/i.test(String(error.message || error.code || ""))) {
      const previous = await client.rpc("minimum_stock_outreach_merge_batch_to_master_v2930", params);
      data = previous.data;
      error = previous.error;
    }
    if (error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""))) {
      const previous = await client.rpc("minimum_stock_outreach_merge_batch_to_master_v2919", params);
      data = previous.data;
      error = previous.error;
    }
    if (error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""))) {
      const previous = await client.rpc("minimum_stock_outreach_merge_batch_to_master_v2916", params);
      data = previous.data;
      error = previous.error;
    }
    if (error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""))) {
      const previous = await client.rpc("minimum_stock_outreach_merge_batch_to_master_v2915", params);
      data = previous.data;
      error = previous.error;
    }
    if (error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""))) {
      const legacy = await client.rpc("minimum_stock_outreach_merge_batch_to_master", params);
      data = legacy.data;
      error = legacy.error;
    }
    if (error) {
      const message = String(error.message || error.code || error || "");
      if (/statement timeout|canceling statement|cancelling statement/i.test(message)) {
        throw new Error("อัปเดตฐานประวัติ LIS ใช้เวลานานเกินกำหนด | กรุณาตรวจสอบว่าได้รัน SQL-v2.9.68-LIS-UPLOAD-TIMEOUT-FIX.sql แล้ว จากนั้นลองอัปโหลดไฟล์เดิมอีกครั้ง");
      }
      throw new Error("อัปเดตฐานประวัติ LIS ไม่สำเร็จ: " + message);
    }
    return data || { ok: true };
  }

  async function clearAllOutreachBatches() {
    if (!isConfigured()) return { ok: true };
    const client = getClient();
    const { data, error } = await client.rpc("minimum_stock_outreach_clear_all_v270");
    if (error) throw new Error("ล้างฐานประวัติ LIS ไม่สำเร็จ: " + error.message);
    cachedOutreachSnapshot = null;
    return data || { ok: true };
  }

  async function uploadExcel(file, options = {}) {
    if (!isConfigured()) return fallbackUploadExcel(file, options.gasWebAppUrl);

    // v2.9.68: ตรวจ patch ก่อนเริ่ม staging เพื่อไม่ให้ผู้ใช้รออัปโหลดหลายหมื่นแถวแล้วค่อยเจอ statement timeout
    await ensureLisUploadPerformancePatchV2968();

    // v2.7.1:
    // - ฐานย้อนหลังเดิมอยู่ใน minimum_stock_outreach_master
    // - ไฟล์ประจำวันต้องย้อนหลังอย่างน้อย 2 ปี และจะ UPSERT เฉพาะ component ที่อยู่ในไฟล์
    // - ประวัติเก่ากว่า 2 ปีไม่ถูกลบ
    const parsed = await parseExcelFile(file);
    const state = await getLisDataState();
    const coverage = validateLisUploadCoverage(parsed.sourceReportRange, state);
    if (!coverage.ok) throw new Error(coverage.message);

    let batchId = "";
    let merged = false;
    let snapshot = null;

    try {
      emitOutreachProgress(options, "outreach-batch", 0, parsed.outreachAnalysis?.componentRowCount || 0, "กำลังเตรียมข้อมูลอัปเดต LIS");
      batchId = await createOutreachBatch(parsed);
      await stageOutreachRows(batchId, parsed.outreachAnalysis, options);

      emitOutreachProgress(options, "outreach-merge", 0, parsed.outreachAnalysis?.componentRowCount || 0, "กำลังอัปเดตสถานะถุงในฐานย้อนหลัง");
      const mergeResult = await mergeOutreachBatchToMaster(batchId, parsed, coverage);
      merged = true;
      batchId = ""; // RPC ลบ staging batch แล้ว

      emitOutreachProgress(options, "snapshot", 0, 1, "กำลังอัปเดต Minimum Stock / ใกล้หมดอายุ / แผนออกหน่วย");
      snapshot = await saveSnapshot(parsed, { outreachBatchId: mergeResult.upload_id || "" });
      emitOutreachProgress(options, "snapshot", 1, 1, "อัปเดตข้อมูลล่าสุดสำเร็จ");

      try {
        await cleanupOldSnapshots(snapshot.id);
      } catch (cleanupErr) {
        console.warn("cleanup old snapshots failed", cleanupErr);
      }
      clearCachedSnapshotState();
      return toDashboard(snapshot);
    } catch (err) {
      if (batchId && !merged) await discardOutreachBatch(batchId);
      throw err;
    }
  }



  /* ---------------- Authentication / access control (v2.8.1) ---------------- */
  function normalizeAuthUsername(value) {
    let username = String(value || "").trim().toLowerCase();
    username = username.replace(/@mahidol\.ac\.th$/i, "");
    username = username.replace(/@auth\.cnmiblood\.com$/i, "");
    username = username.replace(/^minimum\./i, "");
    return username;
  }

  function usernameToMahidolEmail(value) {
    const username = normalizeAuthUsername(value);
    return username ? `${username}@mahidol.ac.th` : "";
  }

  function usernameToMinimumAuthEmail(value) {
    const username = normalizeAuthUsername(value);
    return username ? `minimum.${username}@auth.cnmiblood.com` : "";
  }

  async function authGetSession() {
    const client = getClient();
    if (!client) return { session: null };
    const { data, error } = await client.auth.getSession();
    if (error) throw new Error("ตรวจสอบ Login ไม่สำเร็จ: " + error.message);
    return data || { session: null };
  }

  async function authSignIn(username, password) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const email = usernameToMinimumAuthEmail(username);
    if (!email) throw new Error("กรุณากรอก Username");
    const { data, error } = await client.auth.signInWithPassword({
      email,
      password: String(password || "")
    });
    if (error) throw new Error("เข้าสู่ระบบไม่สำเร็จ: " + error.message);
    return data || {};
  }

  async function authRegistrationStatus(username) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const normalized = normalizeAuthUsername(username);
    if (!normalized) throw new Error("กรุณากรอก Username");
    const { data, error } = await client.rpc("minimum_stock_can_bootstrap_user", {
      p_username: normalized
    });
    if (error) throw new Error("ตรวจสอบบัญชีไม่สำเร็จ: " + error.message + " | กรุณารัน SQL v2.9.11");
    return data || { allowed: false, username: normalized, hasAccount: false };
  }

  async function authStartAdminFirstLogin(username) {
    const normalized = normalizeAuthUsername(username);
    const authEmail = usernameToMinimumAuthEmail(normalized);
    throw new Error(`Admin คนแรกต้องสร้างบัญชี Minimum Stock ใน Supabase Authentication 1 ครั้งก่อน: ${authEmail}`);
  }

  async function authVerifyInitialPassword(username, password) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const normalized = normalizeAuthUsername(username);
    if (!normalized) throw new Error("กรุณากรอก Username");
    const { data, error } = await client.rpc("minimum_stock_verify_initial_password", {
      p_username: normalized,
      p_password: String(password || "")
    });
    if (error) throw new Error("ตรวจรหัสเริ่มต้นไม่สำเร็จ: " + error.message + " | กรุณารัน SQL v2.9.11");
    return data || { allowed: false, matched: false, hasAccount: false, passwordConfigured: false };
  }

  async function authBootstrapWithInitialPassword(username, password) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const normalized = normalizeAuthUsername(username);
    const pwd = String(password || "");
    if (!normalized) throw new Error("กรุณากรอก Username");
    if (pwd.length < 8) throw new Error("รหัสเริ่มต้นต้องมีอย่างน้อย 8 ตัวอักษร");

    const info = await authVerifyInitialPassword(normalized, pwd);
    if (!info.allowed) throw new Error("Username นี้ไม่มีสิทธิ์ Blood Stock หรือถูกปิดใช้งาน");
    if (info.hasAccount) throw new Error("บัญชีนี้มี Supabase Account อยู่แล้ว กรุณาใช้รหัสเดิมหรือกดลืมรหัสผ่าน");
    if (!info.passwordConfigured) throw new Error("Admin ยังไม่ได้กำหนดรหัสเริ่มต้นให้บัญชีนี้");
    if (!info.matched) throw new Error("รหัสเริ่มต้นไม่ถูกต้อง กรุณาตรวจสอบรหัสที่ได้รับจาก Admin");

    const email = usernameToMinimumAuthEmail(normalized);
    const { data, error } = await client.auth.signUp({
      email,
      password: pwd,
      options: {
        data: {
          display_name: info.displayName || normalized,
          nickname: info.nickname || "",
          username: normalized,
          app: "minimum_stock",
          mahidol_email: usernameToMahidolEmail(normalized),
          minimum_stock_force_change_password: true
        },
        emailRedirectTo: window.location.origin + window.location.pathname
      }
    });
    if (error) throw new Error("เปิดบัญชีอัตโนมัติไม่สำเร็จ: " + error.message);
    return data || {};
  }

  async function authRegisterAllowlistedUser(username, password) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const normalized = normalizeAuthUsername(username);
    const pwd = String(password || "");
    if (!normalized) throw new Error("กรุณากรอก Username");
    if (pwd.length < 8) throw new Error("รหัสผ่านต้องมีอย่างน้อย 8 ตัวอักษร");

    const info = await authRegistrationStatus(normalized);
    if (!info.allowed) throw new Error("Username นี้ไม่ได้รับสิทธิ์ Blood Stock หรือถูก Admin ปิดใช้งาน");
    if (info.hasAccount) throw new Error("Username นี้มีบัญชี Supabase อยู่แล้ว กรุณา Login ด้วยรหัสเดิมหรือใช้ลืมรหัสผ่าน");

    const email = usernameToMinimumAuthEmail(normalized);
    const { data, error } = await client.auth.signUp({
      email,
      password: pwd,
      options: {
        data: {
          display_name: info.displayName || normalized,
          nickname: info.nickname || "",
          username: normalized,
          app: "minimum_stock",
          mahidol_email: usernameToMahidolEmail(normalized)
        },
        emailRedirectTo: window.location.origin + window.location.pathname
      }
    });
    if (error) throw new Error("เปิดบัญชีครั้งแรกไม่สำเร็จ: " + error.message);
    return data || {};
  }

  async function authSendPasswordReset(username) {
    const normalized = normalizeAuthUsername(username);
    if (!normalized) throw new Error("กรุณากรอก Username");
    const info = await authRegistrationStatus(normalized);
    if (!info?.allowed) throw new Error("Username นี้ไม่มีสิทธิ์ Minimum Stock หรือถูกปิดใช้งาน");
    if (!info?.hasAccount) throw new Error("บัญชี Minimum Stock นี้ยังไม่ถูกสร้าง กรุณาติดต่อ Admin");
    throw new Error("Minimum Stock ใช้บัญชีแยกจากแอปอื่น กรุณาติดต่อ Admin ให้รีเซ็ตรหัสจากเมนู “จัดการผู้ใช้งาน”");
  }

  async function authUpdatePassword(newPassword) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const password = String(newPassword || "");
    if (password.length < 8) throw new Error("รหัสผ่านใหม่ต้องมีอย่างน้อย 8 ตัวอักษร");
    const { data, error } = await client.auth.updateUser({ password });
    if (error) throw new Error("เปลี่ยนรหัสผ่านไม่สำเร็จ: " + error.message);
    return data || {};
  }

  async function markPasswordChanged() {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const { data, error } = await client.rpc("minimum_stock_mark_password_changed");
    if (error) throw new Error("บันทึกสถานะรหัสผ่านไม่สำเร็จ: " + error.message);
    return data || { ok: true };
  }

  async function authSignOut() {
    const client = getClient();
    if (!client) return { ok: true };
    const { error } = await client.auth.signOut({ scope: "local" });
    if (error) throw new Error("ออกจากระบบไม่สำเร็จ: " + error.message);
    clearCachedSnapshotState();
    return { ok: true };
  }

  function onAuthStateChange(callback) {
    const client = getClient();
    if (!client || !client.auth) return { data: { subscription: null } };
    return client.auth.onAuthStateChange((event, session) => {
      if (typeof callback === "function") callback(event, session);
    });
  }

  async function getCurrentUserAccess() {
    const client = getClient();
    if (!client) return { authenticated: false, active: false, role: "", mustChangePassword: false };
    const { data: sessionData, error: sessionError } = await client.auth.getSession();
    if (sessionError) throw new Error("ตรวจสอบ Login ไม่สำเร็จ: " + sessionError.message);
    if (!sessionData?.session) return { authenticated: false, active: false, role: "", mustChangePassword: false };

    const { data, error } = await client.rpc("minimum_stock_current_user_access");
    if (error) {
      throw new Error("ระบบสิทธิ์ผู้ใช้งานยังไม่พร้อม: " + error.message + " | กรุณารัน SQL v2.9.11");
    }
    return data || { authenticated: true, active: false, role: "", mustChangePassword: false };
  }

  async function logAudit(action, detail = {}) {
    const client = getClient();
    if (!client) return { ok: false };
    const { data, error } = await client.rpc("minimum_stock_log_audit", {
      p_action: String(action || ""),
      p_detail: detail || {}
    });
    if (error) throw new Error("บันทึก Audit Log ไม่สำเร็จ: " + error.message);
    return data || { ok: true };
  }

  async function adminListUsers() {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    let { data, error } = await client.rpc("minimum_stock_admin_list_users_v2916");
    if (error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""))) {
      const legacy = await client.rpc("minimum_stock_admin_list_users");
      data = legacy.data;
      error = legacy.error;
    }
    if (error) throw new Error("โหลดรายชื่อผู้ใช้งานไม่สำเร็จ: " + error.message + " | กรุณารัน SQL v2.9.16");
    return data || [];
  }

  async function adminSetUserActive(email, isActive) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const params = {
      p_email: String(email || "").trim().toLowerCase(),
      p_is_active: Boolean(isActive)
    };
    let { data, error } = await client.rpc("minimum_stock_admin_set_user_active_v2916", params);
    if (error && /Could not find the function|PGRST202|does not exist/i.test(String(error.message || error.code || ""))) {
      const legacy = await client.rpc("minimum_stock_admin_set_user_active", params);
      data = legacy.data;
      error = legacy.error;
    }
    if (error) throw new Error("เปลี่ยนสถานะผู้ใช้งานไม่สำเร็จ: " + error.message + " | กรุณารัน SQL v2.9.16");
    return data || { ok: true };
  }

  async function adminSetInitialPassword(email, password) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const pwd = String(password || "");
    if (pwd.length < 8) throw new Error("รหัสชั่วคราวต้องมีอย่างน้อย 8 ตัวอักษร");
    const username = normalizeAuthUsername(email);
    if (!username) throw new Error("ไม่พบ Username");

    const { data, error } = await client.functions.invoke("minimum-stock-auth-admin", {
      body: { action: "set_password", username, password: pwd }
    });
    if (error) {
      throw new Error("ตั้ง/รีเซ็ตรหัส Minimum Stock ไม่สำเร็จ: " + (error.message || error) + " | ตรวจว่า Deploy Edge Function minimum-stock-auth-admin แล้ว");
    }
    if (!data?.ok) throw new Error(data?.message || "ตั้ง/รีเซ็ตรหัส Minimum Stock ไม่สำเร็จ");
    return data;
  }

  async function adminCreateUser(payload = {}) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const username = normalizeAuthUsername(payload.username);
    if (!username) throw new Error("กรุณากรอก Username");
    const { data, error } = await client.rpc("minimum_stock_admin_create_user_v2916", {
      p_username: username,
      p_display_name: String(payload.displayName || "").trim(),
      p_nickname: String(payload.nickname || "").trim(),
      p_position: String(payload.position || "").trim(),
      p_is_active: payload.isActive !== false
    });
    if (error) {
      const message = String(error.message || error);
      if (/username_exists/i.test(message)) throw new Error("Username นี้มีอยู่ใน Minimum Stock แล้ว");
      throw new Error("เพิ่มผู้ใช้งานไม่สำเร็จ: " + message + " | กรุณารัน SQL v2.9.16");
    }
    return data || { ok: true, username };
  }

  async function adminUpdateUser(payload = {}) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const username = normalizeAuthUsername(payload.username);
    if (!username) throw new Error("ไม่พบ Username");
    const { data, error } = await client.rpc("minimum_stock_admin_update_user_v2916", {
      p_username: username,
      p_display_name: String(payload.displayName || "").trim(),
      p_nickname: String(payload.nickname || "").trim(),
      p_position: String(payload.position || "").trim()
    });
    if (error) throw new Error("แก้ไขข้อมูลผู้ใช้งานไม่สำเร็จ: " + String(error.message || error) + " | กรุณารัน SQL v2.9.16");
    return data || { ok: true, username };
  }

  function auditBangkokMidnight(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ""))) throw new Error("กรุณาเลือกวันที่ให้ถูกต้อง");
    const midnight = new Date(`${day}T00:00:00+07:00`);
    if (Number.isNaN(midnight.getTime()) ||
        new Date(midnight.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10) !== day) {
      throw new Error("วันที่ที่เลือกไม่ถูกต้อง");
    }
    return midnight;
  }

  async function getAuditLogs(options = {}) {
    const client = getClient();
    if (!client) throw new Error("ยังไม่ได้ตั้งค่า Supabase");
    const from = auditBangkokMidnight(options.dateFrom);
    const to = auditBangkokMidnight(options.dateTo);
    if (from > to) throw new Error("วันที่เริ่มต้นต้องไม่เกินวันที่สิ้นสุด");
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(options.limit) || 100)));
    const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
    const endExclusive = new Date(to.getTime() + 24 * 60 * 60 * 1000);
    const category = String(options.category || "all");
    const query = String(options.query || "").trim();
    if (endExclusive.getTime()-from.getTime()>366*86400000) throw new Error("เลือกช่วงวันที่ไม่เกิน 366 วันต่อครั้ง");
    const {data,error} = await client.rpc("minimum_stock_audit_unified_v29137", {
      p_from:from.toISOString(),p_to:endExclusive.toISOString(),p_category:category,p_query:query,p_limit:safeLimit,p_offset:offset
    });
    if (error) throw new Error(error.message + " | ตรวจสอบ SQL v2.9.137");
    if (!Array.isArray(data?.rows) || !Number.isSafeInteger(data.count) || data.count<0) throw new Error("ผล Audit Log ไม่ครบ");
    return data;
  }


  window.MinimumStockBackend = {
    authGetSession,
    authSignIn,
    authRegistrationStatus,
    authStartAdminFirstLogin,
    authVerifyInitialPassword,
    authBootstrapWithInitialPassword,
    authRegisterAllowlistedUser,
    authSendPasswordReset,
    authUpdatePassword,
    markPasswordChanged,
    authSignOut,
    onAuthStateChange,
    getCurrentUserAccess,
    logAudit,
    adminListUsers,
    adminSetUserActive,
    adminSetInitialPassword,
    adminCreateUser,
    adminUpdateUser,
    getAuditLogs,
    uploadExcel,
    getDashboard,
    getDonationPlanning,
    getMobilePlanning,
    getOutreachAnalysis,
    getOutreachFilterBootstrap,
    getOutreachMonthlyTrend,
    getBloodKpiRedCellDependency,
    getHistoricalMinimumDay,
    getTrcMinimumReview,
    getTrcClassification,
    getTrcReasonRules,
    saveTrcReasonRule,
    saveTrcClassification,
    getTrcRareRegistry,
    saveTrcRareTag,
    removeTrcRareTag,
    getOutreachFamilyRows,
    getCqiOutings,
    getCqiPlans,
    registerCqiPlan,
    updateCqiPlan,
    archiveCqiPlan,
    uploadCqiEvidence,
    attachCqiEvidence,
    discardCqiEvidenceUpload,
    getCqiEvidenceUrl,
    saveCqiOuting,
    confirmCqiOuting,
    getOutreachRows,
    getLatestLisUpload,
    getWastageMonthlySummary,
    getKpiRefreshStatus,
    getWastageActualStock,
    saveWastageActualStock,
    adminClearAllData,
    clearAllOutreachBatches,
    ensureOutreachSchema,
    getLisDataState,
    preflightOutreachFile,
    clearAllSnapshots,
    _internal: {
      parseExcelFile,
      calculateMinimumStock,
      reconcileDashboardCurrentStock,
      buildDonationPlanning,
      buildLatestStockDetail,
      buildLatestUsageHistory,
      buildLatestInHistory,
      buildMobilePlanningData,
      isConfigured,
      clearAllSnapshots,
      matchProductGroup,
      collectUniqueCurrentStockRows,
      normalizeBagKey,
      normalizeCurrentStockLocation,
      isSplitSubunitBagNumber,
      classifyOutreachSource,
      classifyOutreachRowSource,
      getOutreachCohortDate,
      isExcludedOutreachLocation,
      isExcludedExternalTransferSource,
      isExcludedTrainingBag,
      isHardExcludedOutreachBag,
      isExcludedCalculationRow,
      classifyOutreachOutcome,
      buildOutreachAnalysis,
      buildOutreachValidation,
      analyzeOutreachData,
      parseCsvTextToRows,
      compactOutreachAnalysis,
      expandOutreachAnalysis,
      normalizeAnyDateStrict,
      validateLisUploadCoverage,
      extractLisReportRange
    }
  };
})();
