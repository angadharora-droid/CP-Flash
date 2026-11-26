import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'module';
import { buildSeedData } from './excel.js';
import { ensureHotelUnitRows, fixedCostDefaults, settlementModes } from './schema.js';
import { readDaily, writeDaily } from './dailyStore.js';

// CP Amravati (Centre Point Amravati, 62 rooms) moved to a new PMS in late Oct
// 2026. From Nov 2026 the hotel mails its night-audit reports from
// info.amravati@cpgh.in ("CENTRE POINT AMRAVATI"), one mail per report, each with a
// single PDF named after the report ("Detail-of-Night-Audit-Report.pdf"), sent
// the morning after the business day (25 Nov's set came at 11:13 AM on the 26th):
//
//   Summary of Revenue Report  (the PDF is titled "Summary of MIS Budget Report")
//       → Room Revenue & Occupancy (occupancy %, rooms sold, room revenue, ARR,
//         RevPAR, PAX, house use, complimentary — day and MTD), F&B (Bougainvillea),
//         Banquets revenue and the unit's P&L revenue. THE primary report.
//   Detail of Night Audit Report
//       → the same revenue lines, plus collections by payment mode → settlement.
//   History And Forecast Report
//       → Room Activity: check-ins, check-outs, FIT vs group rooms, cancellations,
//         no-shows. Mailed for the business day only (From = To), so it carries no
//         forward forecast rows; the Forecast section stays hidden for this unit.
//   Summary of Night Audit Report, Revenue Analysis Report (room-type split),
//   Guest Status Report (guest list)
//       → totals kept in the import notes; the PDFs are saved for preview.
//
// Until Nov 2026 the unit was fed by StayLink's "Report E-Mail Service" mail
// (foodpos@staylink.in, "Room Revenue_CENTRE POINT AMRAVATI_*.pdf"). That PMS was
// no longer used once the hotel switched — its audits showed 0 rooms sold with
// guests in house — so its handler was retired. Days it filed keep their values.
//
// Every report prints its business date ("Date: 25-Nov-2026", "From Date: …");
// that date wins over the mail's sent date − 1 if the two disagree (a late resend).
//
// Layout: the PDFs are ruled tables. pdf-parse's flat text runs the numbers
// together ("0.000.00333076.19…"), so rows are rebuilt from positioned text
// items: grouped by baseline, label text on the left, every numeric cell in order.

const require = createRequire(import.meta.url);
const pdfParse = require('pdf-parse');

export const UNIT = 'CP Amravati';
export const CP_AMRAVATI_IMPORT_VERSION = 3;

// importSource keys follow the fetcher's convention: `${prefix}ImportedAt`,
// `${prefix}File`, `${prefix}Version`, `${prefix}Notes`, `${prefix}Values`.
export const AMRAVATI_REPORTS = {
  mis: { prefix: 'cpAmravati', label: 'Summary of Revenue Report', pattern: /summary of (revenue|mis)/ },
  audit: { prefix: 'cpAmravatiAudit', label: 'Detail of Night Audit Report', pattern: /detail of night audit/ },
  history: { prefix: 'cpAmravatiHistory', label: 'History And Forecast Report', pattern: /history and forecast/ },
  auditSummary: { prefix: 'cpAmravatiAuditSummary', label: 'Summary of Night Audit Report', pattern: /summary of night audit/ },
  revenueAnalysis: { prefix: 'cpAmravatiRevenueAnalysis', label: 'Revenue Analysis Report', pattern: /revenue analysis/ },
  guestStatus: { prefix: 'cpAmravatiGuestStatus', label: 'Guest Status Report', pattern: /guest status/ }
};

/** Which Amravati report a subject or file name names ("Detail-of-Night-Audit-Report.pdf" → 'audit'). */
export function amravatiReportKind(text) {
  const normal = String(text ?? '').toLowerCase().replace(/[-_.]+/g, ' ').replace(/\s+/g, ' ');
  return Object.keys(AMRAVATI_REPORTS).find((kind) => AMRAVATI_REPORTS[kind].pattern.test(normal)) ?? null;
}

const ROOM_SECTION = 'Room Revenue & Occupancy';
const ACTIVITY_SECTION = 'Room Activity';
const FNB_SECTION = 'F&B Outlets';
const BANQUET_SECTION = 'Banquets';

// ─── Positioned extraction ───────────────────────────────────────────────────
async function extractPositionedPages(buffer) {
  const pages = [];
  await pdfParse(buffer, {
    pagerender: async (pageData) => {
      const content = await pageData.getTextContent({ normalizeWhitespace: true, disableCombineTextItems: false });
      const items = (content.items ?? [])
        .map((item) => ({
          x: Number(item.transform?.[4]) || 0,
          y: Number(item.transform?.[5]) || 0,
          text: String(item.str ?? '').trim()
        }))
        .filter((item) => item.text);
      pages.push({ items });
      return '';
    }
  });
  return pages;
}

function groupRows(items, tolerance = 3) {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  for (const item of sorted) {
    const row = rows.at(-1);
    if (row && Math.abs(row.y - item.y) <= tolerance) row.items.push(item);
    else rows.push({ y: item.y, items: [item] });
  }
  for (const row of rows) row.items.sort((a, b) => a.x - b.x);
  return rows;
}

// "333076.190", "-1.01", "0", "98.39 %", "0.00%"
const NUMBER_CELL = /^-?(?:\d[\d,]*)?\.?\d+\s*%?$/;
// A wrapped label's next line ("Modified American" / "Plan") sits ~9pt below;
// rows and section headings are ≥ 20pt apart.
const WRAP_GAP = 12;
// Section headings ("Rate", "Food And Beverage", "Collections") are a lone text
// item in the label column; column headers have several items per line.
const LABEL_COLUMN_MAX_X = 80;

function cellNumber(text) {
  const parsed = Number(String(text).replace(/[,\s%]/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

export function labelKey(label) {
  return String(label ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Rebuilds the report's table rows top to bottom across pages:
 * { section, label, key, values, text }. `section` is the key of the nearest
 * heading above ("rate", "foodandbeverage", "collections", …), carried across
 * page breaks; wrapped label lines are joined onto their row.
 */
export function reportRows(pages) {
  const rows = [];
  let section = '';
  for (const page of pages) {
    let previous = null;
    for (const row of groupRows(page.items)) {
      const labelParts = [];
      const values = [];
      for (const item of row.items) {
        if (NUMBER_CELL.test(item.text)) values.push(cellNumber(item.text));
        else if (!values.length) labelParts.push(item.text);
      }
      const label = labelParts.join(' ').replace(/\s+/g, ' ').trim();
      const text = row.items.map((item) => item.text).join(' ');

      if (!values.length && label && previous?.label && previous.y - row.y < WRAP_GAP) {
        previous.label = `${previous.label} ${label}`;
        previous.key = labelKey(previous.label);
        previous.text = `${previous.text} ${text}`;
        if (previous.heading) section = previous.section = previous.key;
        previous.y = row.y;
        continue;
      }

      const heading = !values.length && row.items.length === 1 && row.items[0].x < LABEL_COLUMN_MAX_X;
      if (heading) section = labelKey(label);
      const entry = { y: row.y, section, label, key: labelKey(label), values, text, heading };
      rows.push(entry);
      previous = entry;
    }
  }
  return rows;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// "25-Nov-2026" → "2026-11-25"
export function reportDateIso(text) {
  const m = /(\d{1,2})\s*-\s*([A-Za-z]{3})[a-z]*\s*-\s*(\d{4})/.exec(String(text ?? ''));
  const month = m ? MONTHS.indexOf(m[2].toLowerCase()) + 1 : 0;
  if (!month) return null;
  return `${m[3]}-${String(month).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

const HEADER_DATE = String.raw`(\d{1,2}\s*-\s*[A-Za-z]{3}\s*-\s*\d{4})`;

/**
 * The business date printed in the report header: "Date: 25-Nov-2026",
 * "From: …", or the last day of a "From Date: … To Date : …" range (a History
 * And Forecast report run over several days covers up to its To date).
 */
function headerDate(rows) {
  for (const row of rows) {
    const to = new RegExp(String.raw`\bto\s*date\s*:\s*${HEADER_DATE}`, 'i').exec(row.text);
    const from = new RegExp(String.raw`\b(?:date|from)\s*:\s*${HEADER_DATE}`, 'i').exec(row.text);
    if (to || from) return reportDateIso((to ?? from)[1]);
  }
  return null;
}

/** The business date a report PDF prints in its header ("Date: 25-Nov-2026" → "2026-11-25"), or null. */
export async function amravatiPrintedDate(buffer) {
  return headerDate(reportRows(await extractPositionedPages(buffer)));
}

function istTodayIso() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// The printed business date wins over the mail's sent date − 1 (a late resend);
// anything unreadable or in the future falls back to the fetcher's date.
function businessDate(rows, outDate) {
  const printed = headerDate(rows);
  if (!printed || printed > istTodayIso()) return { date: outDate, printed };
  const ms = Date.parse(`${printed}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== printed) return { date: outDate, printed };
  return { date: printed, printed };
}

function findRow(rows, key, section) {
  return rows.find((row) => row.key === key && row.values.length && (section === undefined || row.section === section));
}

// Day / month / year columns. The amount tables have 9 (Amount | Allowance | Net
// × day/month/year) or 10 (Budget | Last Yr | Cur Yr × 3 + Avg MTD) numbers per
// row — the net / current-year figures sit at 2, 5, 8 in both. The MIS
// occupancy table has 6 (Last Yr | Cur Yr × today/MTD/YTD).
function periods(row) {
  const v = row?.values ?? [];
  if (v.length >= 9) return { day: v[2], mtd: v[5], ytd: v[8] };
  if (v.length === 6) return { day: v[1], mtd: v[3], ytd: v[5] };
  return undefined;
}

function addPeriods(a, b) {
  if (!a) return b;
  if (!b) return a;
  return { day: (a.day ?? 0) + (b.day ?? 0), mtd: (a.mtd ?? 0) + (b.mtd ?? 0), ytd: (a.ytd ?? 0) + (b.ytd ?? 0) };
}

const ZERO = { day: 0, mtd: 0, ytd: 0 };

function fmt(value, decimals = 2) {
  return String(Math.round((Number(value) || 0) * (10 ** decimals)) / (10 ** decimals));
}

// ─── Revenue lines (shared by the MIS summary and the Detail of Night Audit) ─
// Food And Beverage lists the hotel's outlets by name. Banquet lines go to the
// Banquets section, Bougainvillea (the restaurant) to its schema row; any other
// line (Continental Plan, Modified American Plan …) gets its own row once it
// carries money. The MIS summary follows each block's Total with "Variance to
// Prev Year" / "Variance to Budget" rows — not outlets.
function fnbLines(rows, totalKey) {
  const lines = rows.filter((row) => row.section === 'foodandbeverage' && row.values.length >= 9
    && row.key !== totalKey && !row.key.startsWith('variance'));
  let banquet;
  let bougainvillea;
  const others = [];
  for (const row of lines) {
    const p = periods(row);
    if (row.key.startsWith('banquet')) banquet = addPeriods(banquet, p);
    else if (row.key.startsWith('bougainvillea')) bougainvillea = addPeriods(bougainvillea, p);
    else others.push({ name: `${row.label.replace(/\bfood\b/i, '').replace(/\s+/g, ' ').trim()} Revenue`, ...p });
  }
  return { banquet, bougainvillea, others, total: periods(findRow(rows, totalKey, 'foodandbeverage')) };
}

function revenueFromMis(rows) {
  const fnb = fnbLines(rows, 'total');
  return {
    room: periods(findRow(rows, 'total', 'rate')),
    ...fnb,
    tax: periods(findRow(rows, 'total', 'tax')),
    otherSales: periods(findRow(rows, 'total', 'othersales'))
  };
}

function revenueFromAudit(rows) {
  const fnb = fnbLines(rows, 'revenuetotalb');
  return {
    room: periods(findRow(rows, 'revenuetotala')),
    ...fnb,
    tax: periods(findRow(rows, 'total', 'tax')),
    otherSales: periods(findRow(rows, 'revenuetotalc')),
    grandTotal: periods(findRow(rows, 'revenuetotalabc'))
  };
}

function totalRevenue(revenue) {
  if (!revenue.room) return undefined;
  return (revenue.room.day ?? 0) + (revenue.total?.day ?? 0) + (revenue.otherSales?.day ?? 0);
}

// ─── Writing to the daily record ─────────────────────────────────────────────
function rowId(section, name) {
  return `hotels:${UNIT}:${section}:${name}`.replaceAll(/\s+/g, '-').toLowerCase();
}

// Unit-only rows for figures the shared hotel schema has no row for.
function ensureUnitRow(data, section, name, direction = 'min') {
  data.hotels = data.hotels ?? [];
  if (data.hotels.some((r) => r.unit === UNIT && r.section === section && r.name === name)) return;
  data.hotels.push({ id: rowId(section, name), unit: UNIT, section, name, target: '', actual: '', mtd: '', ytd: '', direction });
}

function setKpi(data, section, name, period) {
  if (!period || period.day === undefined || period.day === null) return;
  const row = data.hotels.find((r) => r.unit === UNIT && r.section === section && r.name === name);
  if (!row) return;
  row.actual = fmt(period.day);
  if (period.mtd !== undefined && period.mtd !== null) row.mtd = fmt(period.mtd);
}

function setUnitKpi(data, section, name, period, direction) {
  if (!period || period.day === undefined || period.day === null) return;
  ensureUnitRow(data, section, name, direction);
  setKpi(data, section, name, period);
}

function setPnlRevenue(data, revenue) {
  if (revenue === undefined) return;
  // Saved pnl arrays from before this unit existed have no CP Amravati row.
  const pnlRows = data.pnl ?? [];
  data.pnl = pnlRows.some((row) => row.unit === UNIT)
    ? pnlRows.map((row) => (row.unit === UNIT ? { ...row, revenueToday: fmt(revenue) } : row))
    : [...pnlRows, { unit: UNIT, revenueToday: fmt(revenue), purchasesToday: '', fixedCost: fixedCostDefaults[UNIT] ?? 0, mtdNetProfit: '', ytdNetProfit: '' }];
}

function writeRevenue(data, revenue) {
  setKpi(data, ROOM_SECTION, 'Room Revenue', revenue.room);
  // The restaurant and the banquet line are written even at zero, so they always
  // show in the Amravati section and the F&B Outlet Sales chart.
  setKpi(data, FNB_SECTION, 'Bougainvillea Revenue', revenue.bougainvillea ?? (revenue.room ? ZERO : undefined));
  setKpi(data, BANQUET_SECTION, 'Revenue Today', revenue.banquet ?? (revenue.room ? ZERO : undefined));
  for (const line of revenue.others) {
    if (line.day || line.mtd) setUnitKpi(data, FNB_SECTION, line.name, line);
  }
  // StayLink-era unit-only row, superseded by Bougainvillea Revenue (see schema.js).
  data.hotels = data.hotels.filter((r) => !(r.unit === UNIT && r.name === 'POS Revenue'));
  setPnlRevenue(data, totalRevenue(revenue));
}

async function loadDay(date) {
  const data = (await readDaily(date)) ?? buildSeedData();
  ensureHotelUnitRows(data, UNIT);
  return data;
}

async function saveDay(date, data, kind, file, notes, values) {
  const { prefix } = AMRAVATI_REPORTS[kind];
  data.importSource = {
    ...(data.importSource ?? {}),
    [`${prefix}File`]: path.basename(file),
    [`${prefix}ImportedAt`]: new Date().toISOString(),
    [`${prefix}Version`]: CP_AMRAVATI_IMPORT_VERSION,
    [`${prefix}Notes`]: notes,
    ...(values ? { [`${prefix}Values`]: values } : {})
  };
  await writeDaily(date, data);
}

function notesOf(parts) {
  return parts.filter(Boolean).join(', ');
}

function dateNote({ date, printed }, outDate) {
  return printed && date !== outDate ? `filed under report date ${printed} (mail suggested ${outDate})` : '';
}

// ─── Summary of Revenue Report ("Summary of MIS Budget Report") ──────────────
function occupancyStats(rows) {
  const stat = (key) => periods(findRow(rows, key, 'occupancyreport'));
  return {
    roomsSold: stat('roomssold'),
    pax: stat('pax'),
    complimentary: stat('complimentary'),
    totalRooms: stat('totalrooms'),
    houseUse: stat('houseuse'),
    expectedArrival: stat('expectedarrival'),
    expectedDeparture: stat('expecteddeparture'),
    roomsAvailable: stat('roomsavailable'),
    underRepair: stat('underrepairroom'),
    arr: stat('arr'),
    arp: stat('arp'),
    occupancyPct: stat('occupancypercentage'),
    revpar: stat('revpar')
  };
}

async function importMis(rows, file, outDate) {
  const revenue = revenueFromMis(rows);
  const occ = occupancyStats(rows);
  if (!revenue.room && !occ.roomsSold) {
    throw new Error('Summary of Revenue layout not recognised (no Rate total or Occupancy Report rows)');
  }
  const when = businessDate(rows, outDate);
  const data = await loadDay(when.date);

  setKpi(data, ROOM_SECTION, 'Occupancy %', occ.occupancyPct);
  setKpi(data, ROOM_SECTION, 'Rooms Sold', occ.roomsSold);
  setKpi(data, ROOM_SECTION, 'ARR', occ.arr);
  setKpi(data, ROOM_SECTION, 'RevPAR', occ.revpar);
  setUnitKpi(data, ROOM_SECTION, 'PAX', occ.pax);
  setUnitKpi(data, ROOM_SECTION, 'House Use Rooms', occ.houseUse, 'max');
  setUnitKpi(data, ROOM_SECTION, 'Complimentary Rooms', occ.complimentary, 'max');
  writeRevenue(data, revenue);

  const total = totalRevenue(revenue);
  const notes = notesOf([
    `occ=${fmt(occ.occupancyPct?.day)}%`,
    `rooms=${occ.roomsSold?.day ?? '?'}/${occ.totalRooms?.day ?? '?'}`,
    `pax=${occ.pax?.day ?? '?'}`,
    `houseUse=${occ.houseUse?.day ?? '?'}`,
    `comp=${occ.complimentary?.day ?? '?'}`,
    `arr=${fmt(occ.arr?.day)}`,
    `revpar=${fmt(occ.revpar?.day)}`,
    `roomRev=${fmt(revenue.room?.day)}`,
    `bougainvillea=${fmt(revenue.bougainvillea?.day)}`,
    `banquet=${fmt(revenue.banquet?.day)}`,
    ...revenue.others.filter((line) => line.day).map((line) => `${labelKey(line.name)}=${fmt(line.day)}`),
    `tax=${fmt(revenue.tax?.day)}`,
    `total=${fmt(total)}`,
    `expectedArrivals=${occ.expectedArrival?.day ?? '?'}`,
    `expectedDepartures=${occ.expectedDeparture?.day ?? '?'}`,
    dateNote(when, outDate)
  ]);
  await saveDay(when.date, data, 'mis', file, notes, { printedDate: when.printed, revenue, occupancy: occ, totalRevenue: total });
  return { ok: true, date: when.date, unit: UNIT, mapped: { report: 'mis', occupancy: occ, revenue, totalRevenue: total } };
}

// ─── Detail of Night Audit Report ────────────────────────────────────────────
// Settlement modes are free-text names configured at the property. Bucket them
// onto the shared settlement modes; anything unrecognised is reported in the
// notes rather than silently dropped into a wrong column.
export function settlementModeFor(rawMode) {
  const mode = String(rawMode ?? '').toLowerCase().trim();
  if (!mode) return null;
  if (/\bcash\b/.test(mode)) return 'Cash';
  if (/upi|gpay|g-pay|google pay|phonepe|phone pe|paytm|bhim|wallet|\bqr\b/.test(mode)) return 'UPI';
  if (/card|visa|master|amex|rupay|swipe|pos machine|\bedc\b/.test(mode)) return 'Credit Card';
  if (/zomato|swiggy/.test(mode)) return 'Zomato/Swiggy';
  if (/agoda|make\s*my\s*trip|\bmmt\b|booking\.?com|goibibo|expedia|\boyo\b|cleartrip|ease\s*my\s*trip|yatra|airbnb|trivago|hostelworld|\bota\b|travel agent|online/.test(mode)) return 'OTA Credit (MMT/Booking.com)';
  if (/neft|rtgs|imps|bank|transfer|cheque|check|\bdd\b/.test(mode)) return 'NEFT/Bank Transfer';
  if (/city ledger|company|corporate|bill to|\bbtc\b|ledger|credit/.test(mode)) return 'City Ledger/Credit';
  if (/compl?e?ment|\bcomp\b/.test(mode)) return 'Complementary';
  if (/discount|staff/.test(mode)) return 'Discounts/Staff';
  if (/due|pending|unpaid|balance/.test(mode)) return 'Due Payment';
  return null;
}

// Collections (settlements against bills) and Deposit Collections (advances), by
// mode, day net column. The PMS's PDF can drop mode rows at a page break — on 25
// Nov 2026 the listed modes summed to 77,704 of a 84,168.10 total — so the
// shortfall is reported in the notes instead of being guessed into a column.
function collectionsBySection(rows, section) {
  const lines = rows.filter((row) => row.section === section && row.values.length >= 9 && row.key && row.key !== 'total');
  const total = periods(findRow(rows, 'total', section))?.day;
  return {
    modes: lines.map((row) => ({ mode: row.label, amount: periods(row).day })),
    total
  };
}

async function importAudit(rows, file, outDate) {
  const revenue = revenueFromAudit(rows);
  if (!revenue.room) throw new Error('Detail of Night Audit layout not recognised (no Revenue Total(A) row)');
  const when = businessDate(rows, outDate);
  const data = await loadDay(when.date);
  writeRevenue(data, revenue);

  const collections = collectionsBySection(rows, 'collections');
  const deposits = collectionsBySection(rows, 'depositcollections');
  const settled = {};
  const unmapped = [];
  for (const { mode, amount } of [...collections.modes, ...deposits.modes]) {
    if (!amount) continue;
    const bucket = settlementModeFor(mode);
    if (!bucket) { unmapped.push(`${mode}=${fmt(amount)}`); continue; }
    settled[bucket] = (settled[bucket] ?? 0) + amount;
  }
  // The report is the whole day's collections for this unit, so clear its column
  // first — a re-import must not leave a stale mode behind.
  data.settlement = data.settlement ?? {};
  for (const mode of settlementModes) {
    if (data.settlement[mode] && UNIT in data.settlement[mode]) {
      const { [UNIT]: _dropped, ...rest } = data.settlement[mode];
      data.settlement[mode] = rest;
    }
  }
  for (const [mode, amount] of Object.entries(settled)) {
    if (amount > 0) data.settlement[mode] = { ...(data.settlement[mode] ?? {}), [UNIT]: fmt(amount) };
  }

  const unlisted = (block) => {
    const listed = block.modes.reduce((sum, { amount }) => sum + (amount ?? 0), 0);
    const gap = (block.total ?? listed) - listed;
    return Math.abs(gap) >= 1 ? gap : 0;
  };
  const collectionsGap = unlisted(collections);
  const depositsGap = unlisted(deposits);
  const total = totalRevenue(revenue);
  const notes = notesOf([
    `roomRev=${fmt(revenue.room?.day)}`,
    `bougainvillea=${fmt(revenue.bougainvillea?.day)}`,
    `banquet=${fmt(revenue.banquet?.day)}`,
    `tax=${fmt(revenue.tax?.day)}`,
    `total=${fmt(total)}`,
    `collections=${fmt(collections.total)}`,
    `deposits=${fmt(deposits.total)}`,
    ...Object.entries(settled).map(([mode, amount]) => `${mode}=${fmt(amount)}`),
    collectionsGap ? `collectionsNotItemised=${fmt(collectionsGap)}` : '',
    depositsGap ? `depositsNotItemised=${fmt(depositsGap)}` : '',
    unmapped.length ? `unmappedModes=${unmapped.join('|')}` : '',
    dateNote(when, outDate)
  ]);
  await saveDay(when.date, data, 'audit', file, notes, {
    printedDate: when.printed,
    revenue,
    totalRevenue: total,
    collections,
    deposits,
    settlement: settled,
    unmapped
  });
  return { ok: true, date: when.date, unit: UNIT, mapped: { report: 'audit', revenue, totalRevenue: total, settlement: settled, collections: collections.total, deposits: deposits.total, collectionsNotItemised: collectionsGap, unmapped } };
}

// ─── History And Forecast Report ─────────────────────────────────────────────
// One row per date: Total Rooms | Occupied | Arrival | Complimentary | House Use |
// FIT Count | Group Count | Occupied % | Room Revenue | RevPAR | Average Rate |
// Departure | Day Use | No Show | Cancel | DNR | Pax. The date label wraps over
// four lines ("25-" "Nov-" "2026 /" "Wed"). The daily mail covers one day; run
// over a range (From 23-Nov To 25-Nov) it lists every day under "Histroy" [sic],
// and each past day is filed under its own date — the quickest way to backfill
// the rooms side of earlier days. Rows dated today or later are the PMS's
// forecast, not actuals, and are left alone.
const HISTORY_COLUMNS = ['totalRooms', 'occupied', 'arrivals', 'complimentary', 'houseUse', 'fit', 'group', 'occupancyPct',
  'roomRevenue', 'revpar', 'arr', 'departures', 'dayUse', 'noShow', 'cancelled', 'dnr', 'pax'];

export function historyRows(rows) {
  return rows
    .filter((row) => row.values.length === HISTORY_COLUMNS.length)
    .map((row) => ({
      date: reportDateIso(row.label),
      section: row.section,
      label: row.label,
      ...Object.fromEntries(HISTORY_COLUMNS.map((column, i) => [column, row.values[i]]))
    }))
    .filter((row) => row.date);
}

// A day whose Summary of Revenue (MIS) / Detail of Night Audit came from this PMS
// already has the authoritative room figures (with MTD) / revenue total.
function hasCurrentImport(data, kind) {
  const { prefix } = AMRAVATI_REPORTS[kind];
  return Boolean(data.importSource?.[`${prefix}ImportedAt`]) && Number(data.importSource?.[`${prefix}Version`]) >= CP_AMRAVATI_IMPORT_VERSION;
}

const AMRAVATI_REVENUE_ROWS = ['Room Revenue', 'Bougainvillea Revenue', 'Continental Plan Revenue', 'Modified American Plan Revenue', 'Services Revenue', 'Revenue Today'];

async function fileHistoryDay(day, file, outDate, when) {
  const data = await loadDay(day.date);
  const one = (value) => ({ day: value });
  setUnitKpi(data, ACTIVITY_SECTION, 'Check-in Rooms', one(day.arrivals));
  setUnitKpi(data, ACTIVITY_SECTION, 'Check-out Rooms', one(day.departures));
  setUnitKpi(data, ACTIVITY_SECTION, 'Group Rooms', one(day.group));
  setUnitKpi(data, ACTIVITY_SECTION, 'FIT Rooms', one(day.fit));
  setUnitKpi(data, ACTIVITY_SECTION, 'Cancelled Rooms', one(day.cancelled), 'max');
  setUnitKpi(data, ACTIVITY_SECTION, 'No-show Rooms', one(day.noShow), 'max');

  // Without the MIS summary (a backfilled day) the room figures come from here.
  // This report has no MTD column; the day's MIS summary, once mailed, adds it.
  const roomsFromHistory = !hasCurrentImport(data, 'mis');
  if (roomsFromHistory) {
    for (const [name, value, direction] of [
      ['Occupancy %', day.occupancyPct], ['Rooms Sold', day.occupied], ['Room Revenue', day.roomRevenue],
      ['ARR', day.arr], ['RevPAR', day.revpar], ['PAX', day.pax],
      ['House Use Rooms', day.houseUse, 'max'], ['Complimentary Rooms', day.complimentary, 'max']
    ]) {
      setUnitKpi(data, ROOM_SECTION, name, one(value), direction);
    }
    // Revenue total = the unit's revenue rows as they now stand, until the Detail
    // of Night Audit or MIS summary for the day brings the full total.
    if (!hasCurrentImport(data, 'audit')) {
      const sum = data.hotels
        .filter((r) => r.unit === UNIT && AMRAVATI_REVENUE_ROWS.includes(r.name))
        .reduce((total, r) => total + (Number(String(r.actual ?? '').replace(/,/g, '')) || 0), 0);
      setPnlRevenue(data, sum);
    }
  }

  const notes = notesOf([
    `checkIns=${day.arrivals}`,
    `checkOuts=${day.departures}`,
    `group=${day.group}`,
    `fit=${day.fit}`,
    `cancelled=${day.cancelled}`,
    `noShow=${day.noShow}`,
    `dayUse=${day.dayUse}`,
    `occupied=${day.occupied}/${day.totalRooms}`,
    `occ=${fmt(day.occupancyPct)}%`,
    `roomRev=${fmt(day.roomRevenue)}`,
    `pax=${day.pax}`,
    roomsFromHistory ? 'room figures from this report (no MIS summary for the day)' : '',
    day.date !== when.date ? `from a ${when.printed ?? outDate} range report` : dateNote(when, outDate)
  ]);
  await saveDay(day.date, data, 'history', file, notes, { printedDate: when.printed, day });
}

async function importHistory(rows, file, outDate) {
  const when = businessDate(rows, outDate);
  const all = historyRows(rows);
  const today = istTodayIso();
  const days = all.filter((row) => row.date < today && !row.section.startsWith('forecast'));
  if (!days.length) {
    if (!rows.some((row) => /history\s*and\s*forecast/i.test(row.text))) throw new Error('History And Forecast layout not recognised');
    return { ok: false, pending: true, reason: `no past-day rows (rows: ${all.map((row) => row.date).join(', ') || 'none'})`, date: when.date };
  }
  for (const day of days) await fileHistoryDay(day, file, outDate, when);
  const latest = days.reduce((a, b) => (b.date > a.date ? b : a));
  return {
    ok: true,
    date: latest.date,
    dates: days.map((day) => ({ date: day.date })),
    unit: UNIT,
    mapped: { report: 'history', days: days.length > 1 ? days.map((day) => day.date) : undefined, ...latest }
  };
}

// ─── Reports kept for preview (totals in the notes) ──────────────────────────
async function importAuditSummary(rows, file, outDate) {
  const when = businessDate(rows, outDate);
  const day = (key) => periods(findRow(rows, key))?.day;
  const values = {
    rate: day('rate'),
    foodAndBeverage: day('foodandbeverage'),
    tax: day('tax'),
    otherSales: day('othersales'),
    broughtForward: day('broughtforward'),
    depositCollection: day('depositcollection'),
    collections: day('collections'),
    carryForward: day('carryforward'),
    excessShort: findRow(rows, 'excessshort')?.values?.[0]
  };
  if (values.rate === undefined && values.collections === undefined) throw new Error('Summary of Night Audit layout not recognised');
  const data = await loadDay(when.date);
  const notes = notesOf([
    ...Object.entries(values).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${fmt(value)}`),
    dateNote(when, outDate)
  ]);
  await saveDay(when.date, data, 'auditSummary', file, notes, { printedDate: when.printed, ...values });
  return { ok: true, date: when.date, unit: UNIT, mapped: { report: 'auditSummary', ...values } };
}

// Room-type split (DLS / CLB / EXE / FPR / PRM): Total Rooms | Occupied | PAX |
// Room Revenue | Other Revenue | Total Revenue | Avg Room Revenue | Occ % |
// Avg Revenue per Pax | RevPAR, under "For The Day" / "Month" / "Year".
async function importRevenueAnalysis(rows, file, outDate) {
  const when = businessDate(rows, outDate);
  const dayRows = rows.filter((row) => row.section === 'fortheday' && row.values.length === 10);
  if (!dayRows.length) throw new Error('Revenue Analysis layout not recognised (no "For The Day" rows)');
  const roomTypes = dayRows.map((row) => {
    const [totalRooms, occupied, pax, roomRevenue, otherRevenue, totalRevenue, avgRoomRevenue, occupancyPct, avgPerPax, revpar] = row.values;
    return { type: row.label, totalRooms, occupied, pax, roomRevenue, otherRevenue, totalRevenue, avgRoomRevenue, occupancyPct, avgPerPax, revpar };
  });
  const data = await loadDay(when.date);
  const notes = notesOf([
    ...roomTypes.map((t) => `${t.type}=${t.occupied}/${t.totalRooms} rooms ${fmt(t.roomRevenue)}`),
    dateNote(when, outDate)
  ]);
  await saveDay(when.date, data, 'revenueAnalysis', file, notes, { printedDate: when.printed, roomTypes });
  return { ok: true, date: when.date, unit: UNIT, mapped: { report: 'revenueAnalysis', roomTypes } };
}

async function importGuestStatus(rows, file, outDate) {
  const when = businessDate(rows, outDate);
  const data = await loadDay(when.date);
  await saveDay(when.date, data, 'guestStatus', file, notesOf(['guest list (preview only)', dateNote(when, outDate)]));
  return { ok: true, date: when.date, unit: UNIT, mapped: { report: 'guestStatus' } };
}

const IMPORTERS = {
  mis: importMis,
  audit: importAudit,
  history: importHistory,
  auditSummary: importAuditSummary,
  revenueAnalysis: importRevenueAnalysis,
  guestStatus: importGuestStatus
};

/**
 * Imports one of the hotel's report PDFs for business date `outDate` (the
 * mail's sent date − 1; the report's printed date wins when they differ).
 * `kind` is a key of AMRAVATI_REPORTS; detected from the file name if omitted.
 */
export async function importCpAmravatiReport(file, outDate, kind = amravatiReportKind(path.basename(file))) {
  const importer = IMPORTERS[kind];
  if (!importer) throw new Error(`Not a CP Amravati report: ${path.basename(file)}`);
  const rows = reportRows(await extractPositionedPages(await fs.readFile(file)));
  return importer(rows, file, outDate);
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const [, , file, outDate = new Date().toISOString().slice(0, 10)] = process.argv;
  if (!file) {
    console.error('Usage: node importCpAmravatiReport.js <Amravati report PDF> [YYYY-MM-DD]');
    process.exit(1);
  }
  const { closeDailyStore } = await import('./dailyStore.js');
  importCpAmravatiReport(file, outDate)
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .finally(() => closeDailyStore());
}
