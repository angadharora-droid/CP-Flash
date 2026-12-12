/**
 * Runs at 8 AM daily via Windows Task Scheduler.
 * Logs into report@cpgh.in, routes each overnight email to the right importer.
 *
 * Email → Handler mapping:
 *   "Night Audit Report of HCP Nagpur"           → importHotelReport       (XLS attachment)
 *   "Occupency Analysis report of HCP Nagpur"     → importOccupancyReport   (XLS attachment)
 *   "HCP REPORT" (HCP_OCC.xlsx attachment)        → importOccupancyMix      (XLS attachment)
 *   "Report Notification: PABLO …"               → importPetpoojaReport    (HTML body, no attachment)
 *   "Report Notification: DALI …"                → importPetpoojaReport    (HTML body, no attachment)
 *   "Payment Wise Summary : PABLO …"             → importPetpoojaPaymentSummary (XLS attachment)
 *   "Payment Wise Summary : DALI …"              → importPetpoojaPaymentSummary (XLS attachment)
 *   "Hotel Centre Point … Vijan Motors …"        → importCpNmManagerFlash  (Manager_Flash_Report_* XLS)
 *     (same email, bundled)                      → importCpNmHistForecast  (History_and_Forecast_* XLS)
 *   "Market Segment Report" (account.navimumbai@cpgh.in) → importCpNmMarketSegment (Market Analysis Comparison XLSX)
 *   "Summary of Revenue Report", "Detail of Night Audit Report", "History And Forecast Report",
 *   "Summary of Night Audit Report", "Revenue Analysis Report", "Guest Status Report"
 *     (info.amravati@cpgh.in, one PDF per mail; CP NM's from Dec 2026, all six in one
 *     mail — the hotel printed in each PDF decides whose) → importPmsReport
 *   "Micky’s Day End Report — DD Mon YYYY" (sales@mickys.in) → importMickysDayEndReport (HTML body, no attachment)
 *
 * After email processing, fetches bank positions from Google Sheets.
 */
import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { readDaily, writeDaily, readDailyJson, writeDailyJson, closeDailyStore, withDateLock } from './dailyStore.js';
import { receivedAtKey } from './sources.js';
import { importHotelReport } from './importHotelReport.js';
import { importOccupancyReport } from './importOccupancyReport.js';
import { importOccupancyMix, readOccupancyMixNett } from './importOccupancyMix.js';
import { importPosSales, readPosSalesRevenue } from './importPosSales.js';
import { importForecast, FORECAST_IMPORT_VERSION } from './importForecast.js';
import { importEvents, EVENTS_IMPORT_VERSION } from './importEvents.js';
import { importPetpoojaReport } from './importPetpoojaReport.js';
import { importPetpoojaPaymentSummary } from './importPetpoojaPaymentSummary.js';
import { importPetpoojaTimeSalesReport } from './importPetpoojaTimeSalesReport.js';
import { importBankPosition } from './importBankPosition.js';
import { importDaliCostHistory } from './importDaliCostHistory.js';
import { importPabloCostHistory } from './importPabloCostHistory.js';
import { importPurosoulSalesReport, importMickysSalesReport } from './importDailySalesReport.js';
import { importPurosoulFlashReport } from './importPurosoulFlashReport.js';
import { importMickysDayEndReport } from './importMickysDayEndReport.js';
import { importCiferonReport } from './importCiferonReport.js';
import { attachReportPreviews } from './attachmentPreview.js';
import { importCpNmManagerFlash, importCpNmHistForecast, importCpNmPayType, importCpNmMarketSegment } from './importCpNmReport.js';
import { importPmsReport, pmsReportKind, pmsPrintedHeader, pmsReportPrefix, PMS_REPORTS, PMS_SITES } from './importCpAmravatiReport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ATTACH_DIR = path.resolve(__dirname, '..', 'data', 'attachments');

// When a cloud backend is configured, importers write to fast local JSON files
// and syncToCloud pushes the result once per date via the REST API. Without
// this, every handler's read-modify-write hits remote MongoDB directly (many
// seconds each), which made scheduled imports far slower than the manual
// "Refresh Sources" button (which already stripped MONGODB_URI when spawning).
if (process.env.CLOUD_API_URL && (process.env.DAILYFLASH_PIN || process.env.DAILYFLASH_SYNC_TOKEN) && process.env.MONGODB_URI) {
  process.env.MONGODB_URI = '';
  console.log(`[${new Date().toISOString()}] Cloud sync configured — using fast local-JSON mode (skipping direct MongoDB writes).`);
}
// "https://host/" would build "https://host//api/…", which the server answers with the
// dashboard page rather than the API — so drop trailing slashes once, here.
const CLOUD_API_URL = String(process.env.CLOUD_API_URL || '').replace(/\/+$/, '');
const SHEET_REFRESH_MINUTES = Number(process.env.SHEET_REFRESH_MINUTES) || 30;
const SHEET_REFRESH_MS = SHEET_REFRESH_MINUTES * 60 * 1000;
const TIME_SALES_IMPORT_VERSION = 3;

const IMAP_HOST = process.env.REPORT_IMAP_HOST || 'imap.rediffmailpro.com';
const IMAP_PORT = Number(process.env.REPORT_IMAP_PORT) || 993;
const EMAIL_USER = process.env.REPORT_EMAIL || 'report@cpgh.in';
const EMAIL_PASS = process.env.REPORT_EMAIL_PASSWORD;
const IMAP_SECURE = IMAP_PORT === 993;
// How far back the INBOX search reaches. Machine-generated reports land the morning
// after their business day, but the hand-sent ones (CP NM Market Segment, the HCP
// bundle, the Tally sales reports) arrive days late or as a backlog.
const MAIL_LOOKBACK_DAYS = Number(process.env.MAIL_LOOKBACK_DAYS) || 7;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function istIso(offsetDays = 0) {
  // Render runs UTC; shift to IST (+5:30) so date boundaries match the frontend.
  const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
  const d = new Date(Date.now() + IST_OFFSET_MS + offsetDays * 86_400_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function yesterday() {
  return istIso(-1);
}

// IST calendar date the email was received (from its Date header).
function emailIstDate(parsed) {
  const d = parsed.date instanceof Date ? parsed.date : null;
  if (!d || !Number.isFinite(d.getTime())) return null;
  const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// The Micky's/Purosoul Tally report for business date D is mailed the next
// morning (D+1), so an email received on date R covers business date R-1.
// Filing every email under the run date wrote a false "Mail received — no
// sale" marker for dates whose mail hadn't arrived yet. An older email keeps
// its own business date (R-1): its invoice rows are content-dated anyway, and
// a genuine no-sale day is marked on the date that email actually covers.
function salesBusinessDate(parsed, date) {
  const receivedDate = emailIstDate(parsed);
  if (!receivedDate) return date;
  const covers = addDaysIso(receivedDate, -1);
  return covers > date ? date : covers;
}

// ── Per-email business-date detection ────────────────────────────────────────
// Source timing model (confirmed with operations):
//   AUTOMATED, always on schedule → night audit, occupancy analysis, Petpooja,
//     CP NM. These keep strict run-date filing; CP NM additionally reads the
//     exact date embedded in its PDF filename (authoritative, not a heuristic).
//   MANUAL, may arrive late/backdated → the "HCP REPORT" bundle and the
//     Micky's/Purosoul Tally reports. The HCP bundle anchors on its subject date
//     ("hcp report DD.MM.YY" = business day D, proven against the night audit),
//     falling back to the email's sent date − 1 since the subject dropped its date
//     (Aug 2026). Unanchored forecasts still self-date. Tally rows are invoice-dated.

function addDaysIso(iso, days) {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Reject garbage parses: calendar-valid, not in the future, not absurdly old.
function clampBusinessDate(candidate, runDate) {
  if (!candidate || !/^\d{4}-\d{2}-\d{2}$/.test(candidate)) return null;
  // Hand-typed subjects produce calendar-invalid dates ("31.06.26" → 2026-06-31);
  // round-trip through Date so they fall back instead of keying phantom records.
  const ms = Date.parse(`${candidate}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== candidate) return null;
  if (candidate > istIso(0)) return null;
  if (candidate < addDaysIso(runDate, -45)) return null;
  return candidate;
}

// The manual "HCP REPORT" bundle's subject used to carry the business date it covers
// ("hcp report 12.07.26", often behind mail-filter prefixes like "[SUSPICIOUS:]").
// Proven against the night audit's outlet revenue (2026-07-13): the subject date
// IS the closed business day D. Anchoring the whole bundle on it keeps multiple
// late-sent bundles (e.g. Saturday's + Sunday's both mailed on Monday) filing
// under their own days regardless of arrival order or the events-file layout.
// Since 2026-08-08 the subject is just "HCP REPORT" with no date, but the bundle
// is still mailed the morning after its business day closes (proven against the
// events files' D..D+2 window on the 2026-08-10 and 2026-08-12 bundles), so the
// fallback anchor is the email's own sent date − 1 in IST — never the run date,
// which misfiles older bundles when a catch-up run processes several at once.
// The subject also turns up yearless as "hcp report 21.08" (DD.MM). That still pins
// the business day exactly, so infer the year from the send date instead of dropping
// to the fallback — the fallback misfiles the bundle whenever the sender is a day or
// more late, which this hand-sent bundle regularly is.
// The word itself is hand-typed too ("HCP REPPORT - 17.10", "hcp rep" seen
// 2026-10-19), so match any "rep…" spelling rather than exactly "report".
function subjectYearIso(day, month, parsed) {
  const sentIso = emailIstDate(parsed) ?? istIso(0);
  const iso = (y) => `${y}-${month}-${day}`;
  const year = Number(sentIso.slice(0, 4));
  // A bundle for late December mailed in early January belongs to the previous year.
  return iso(year) > sentIso ? iso(year - 1) : iso(year);
}

function hcpExplicitSubjectDate(parsed, runDate) {
  const m = /hcp[\s_-]*rep[a-z]*[^\d]{0,10}(\d{1,2})\s*[.\-/]\s*(\d{1,2})(?:\s*[.\-/]\s*(\d{2,4}))?/i.exec(parsed.subject ?? '');
  if (!m) return null;
  const day = m[1].padStart(2, '0');
  const month = m[2].padStart(2, '0');
  const iso = m[3]
    ? `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${month}-${day}`
    : subjectYearIso(day, month, parsed);
  return clampBusinessDate(iso, runDate);
}

function hcpSubjectDate(parsed, runDate) {
  return hcpExplicitSubjectDate(parsed, runDate) ?? sentDateMinusOne(parsed, runDate);
}

// Undated HCP mails — resends especially — are dated by content the night audit can
// confirm, and that date applies to every file in the mail. On 2026-10-19 the sender
// mailed seven plain "HCP REPORT"/"hcp rep" resends carrying the 14th's to 18th's
// files, and the sent − 1 fallback filed every one under the 18th:
//   HCP_OCC — grand-total Nett equals that day's night-audit Room Revenue to the paisa.
//   HCP_POS_SALE — food+liquor per outlet tracks the night audit's outlet revenue: the
//     true day had ≥1 outlet within ₹1 and ≤1.4% total drift, every other day ≥3.3%
//     drift with no exact outlet (and part-day exports match no day at all).
// A mail with neither (e.g. an EVENT-only resend) keeps the sent − 1 fallback.
const HCP_CONTENT_LOOKBACK_DAYS = 14;
const POS_MATCH_MAX_DRIFT = 0.02;
const NIGHT_AUDIT_OUTLET_ROWS = {
  'MEETING POINT': 'Meeting Point Revenue',
  'HIGH STEAK': 'High Steaks Revenue',
  FREAKK: 'Freakk Revenue'
};

const nightAuditReads = new Map();
async function nightAuditValue(date, name) {
  if (!nightAuditReads.has(date)) nightAuditReads.set(date, readDaily(date));
  const data = await nightAuditReads.get(date);
  const row = (data?.hotels ?? []).find((r) => r.unit === 'CP Nagpur' && r.name === name);
  const value = Number(String(row?.actual ?? '').replace(/,/g, ''));
  return Number.isFinite(value) && value > 0 ? value : null;
}

function hcpContentChecks(parsed) {
  const checks = [];
  const occ = findAttachmentByName(parsed, /HCP[\s_-]?OCC/i);
  let nett = null;
  try { nett = occ ? readOccupancyMixNett(occ.content) : null; } catch { /* not the guest-level report */ }
  if (nett) {
    checks.push(['HCP_OCC', async (date) => {
      const roomRevenue = await nightAuditValue(date, 'Room Revenue');
      return roomRevenue != null && Math.abs(roomRevenue - nett) < 1;
    }]);
  }
  const pos = findAttachmentByName(parsed, /HCP[\s_-]?(POS|SALE)/i);
  let revenue = null;
  try { revenue = pos ? readPosSalesRevenue(pos.content) : null; } catch { /* not the bill register */ }
  if (revenue) {
    checks.push(['HCP_POS_SALE', async (date) => {
      let exact = 0;
      let drift = 0;
      let total = 0;
      for (const [outlet, rowName] of Object.entries(NIGHT_AUDIT_OUTLET_ROWS)) {
        const audited = (await nightAuditValue(date, rowName)) ?? 0;
        const diff = Math.abs((revenue[outlet] ?? 0) - audited);
        if (audited && diff < 1) exact += 1;
        drift += diff;
        total += audited;
      }
      return total > 0 && exact > 0 && drift / total <= POS_MATCH_MAX_DRIFT;
    }]);
  }
  return checks;
}

async function resolveHcpMailDate(parsed, runDate) {
  const explicit = hcpExplicitSubjectDate(parsed, runDate);
  if (explicit) return explicit;
  const fallback = sentDateMinusOne(parsed, runDate);
  const checks = fallback ? hcpContentChecks(parsed) : [];
  for (let back = 0; back <= HCP_CONTENT_LOOKBACK_DAYS && checks.length; back += 1) {
    const candidate = addDaysIso(fallback, -back);
    for (const [label, matches] of checks) {
      if (await matches(candidate)) {
        if (candidate !== fallback) log(`  Undated HCP mail: ${label} matches the ${candidate} night audit — filing the mail under ${candidate}.`);
        return candidate;
      }
    }
  }
  return fallback;
}

// Every HCP handler in one mail asks for its date — resolve (and log) it once.
const hcpMailDates = new WeakMap();
function hcpMailDate(parsed, runDate) {
  if (!hcpMailDates.has(parsed)) hcpMailDates.set(parsed, resolveHcpMailDate(parsed, runDate));
  return hcpMailDates.get(parsed);
}

// Default anchor for handlers with no date rule of their own (Petpooja, night audit,
// occupancy analysis). Mail that arrived on schedule keeps the run date, exactly as
// before. The widened lookback also surfaces older mail, and filing a five-day-old
// report under the run date would overwrite a good day with a stale one — so anchor
// anything sent before the run date on its own send date instead.
// "On schedule" means sent the morning AFTER the run date: a mail sent ON the run date
// covers the day before. With >= here, when a day's Occupancy Analysis never came
// (25 Oct 2026), the run filed the 24th's mail — the 23rd's report — under the 24th.
function runDateOrSentAnchor(parsed, runDate) {
  const sentIst = emailIstDate(parsed);
  if (!sentIst || sentIst > runDate) return runDate;
  return sentDateMinusOne(parsed, runDate) ?? runDate;
}

// Morning-after fallback anchor: the email's own sent date − 1 in IST. Used by
// daily report mails whose subject carries no parseable business date.
function sentDateMinusOne(parsed, runDate) {
  const sentMs = parsed.date instanceof Date ? parsed.date.getTime() : Date.parse(parsed.date ?? '');
  if (!Number.isFinite(sentMs)) return null;
  const sentIstDay = new Date(sentMs + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return clampBusinessDate(addDaysIso(sentIstDay, -1), runDate);
}

// "Micky’s Day End Report — 06 Oct 2026" → the covered business date.
function mickysSubjectDate(parsed, runDate) {
  const m = /(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{4})/i.exec(parsed.subject ?? '');
  if (m) {
    const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2].toLowerCase()) + 1;
    const iso = `${m[3]}-${String(month).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    const clamped = clampBusinessDate(iso, runDate);
    if (clamped) return clamped;
  }
  return sentDateMinusOne(parsed, runDate);
}

// Ciferon mails "Summary for Hotel Centre Point : Wednesday, August 12, 2026"
// the next morning; the subject's own "<Month> <D>, <YYYY>" is the business day
// it covers (the body repeats the same date). Fall back to sent date − 1.
function ciferonSubjectDate(parsed, runDate) {
  const m = /(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})/i.exec(parsed.subject ?? '');
  if (m) {
    const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[1].toLowerCase()) + 1;
    const iso = `${m[3]}-${String(month).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    const clamped = clampBusinessDate(iso, runDate);
    if (clamped) return clamped;
  }
  return sentDateMinusOne(parsed, runDate);
}

// The Market Segment Report email's attachment embeds the exact business date in its
// filename: "Market Analysis Comparison Report Between Aug 17, 2026 and Aug 17, 2026.xlsx"
// (a daily report — the "Between X and Y" range is always the same single day).
function marketSegmentFileDate(parsed, runDate) {
  const att = findAttachmentByName(parsed, /Market Analysis Comparison/i);
  const m = /Between\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})/i.exec(att?.filename ?? '');
  if (m) {
    const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[1].toLowerCase()) + 1;
    const iso = `${m[3]}-${String(month).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    const clamped = clampBusinessDate(iso, runDate);
    if (clamped) return clamped;
  }
  return sentDateMinusOne(parsed, runDate);
}

// CP NM PDFs embed exact dates in the attachment filename
// (e.g. "Manager_Flash_Report_For_2026-05-31_2097_20260531183719.pdf").
function attachmentNameDate(parsed, filePattern, datePattern, runDate) {
  const att = parsed.attachments?.find((a) => filePattern.test(a.filename ?? ''));
  const m = datePattern.exec(att?.filename ?? '');
  if (!m) return runDate;
  const raw = m[1].length === 8 ? `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}` : m[1];
  return clampBusinessDate(raw, runDate) ?? runDate;
}

function subjectContains(subject, ...keywords) {
  const lower = subject.toLowerCase();
  return keywords.every((kw) => lower.includes(kw.toLowerCase()));
}

function messageText(parsed) {
  const attachments = parsed.attachments ?? [];
  return [
    parsed.subject,
    parsed.from?.text,
    parsed.from?.value?.map((addr) => addr.address).join(' '),
    attachments.map((att) => att.filename).join(' ')
  ].filter(Boolean).join(' ').toLowerCase();
}

function shouldRefreshSheetSource(importSource, key) {
  if (process.env.FORCE_IMPORT === 'true') return true;
  const importedAt = importSource?.[key];
  if (!importedAt) return true;
  const importedTime = new Date(importedAt).getTime();
  if (!Number.isFinite(importedTime)) return true;
  return Date.now() - importedTime >= SHEET_REFRESH_MS;
}

const MANUAL_SALES_SOURCES = {
  mickys: {
    kpiBucket: 'mickys',
    kpiNames: ['Order Revenue Today'],
    pnlUnit: "Micky's"
  },
  purosoul: {
    kpiBucket: 'purosoul',
    kpiNames: ['Total Revenue Today', 'Revenue MTD'],
    pnlUnit: 'Purosoul'
  }
};

function logSheetSkip(label, importedAt) {
  const nextAt = new Date(new Date(importedAt).getTime() + SHEET_REFRESH_MS);
  log(`${label} refreshed recently — skipping until ${nextAt.toLocaleString('en-IN')}.`);
}

/** Accepts spreadsheet attachments */
function findSpreadsheet(parsed) {
  return parsed.attachments?.find((a) => /\.(xlsx|xls|csv)$/i.test(a.filename ?? ''));
}

/** Picks a specific attachment by filename — the "HCP REPORT" email bundles several. */
function findAttachmentByName(parsed, pattern) {
  return parsed.attachments?.find((a) => pattern.test(a.filename ?? ''));
}

// The night-audit PMS that CP Amravati moved to in Nov 2026 and CP NM in Dec 2026
// names each PDF after its report ("Detail-of-Night-Audit-Report.pdf"). CP NM's retired
// Hotelogix bundle had a History and Forecast PDF of its own, named
// "History_and_Forecast_Report_Between_…_<timestamp>.pdf" and read by its handler above.
function pmsReportPdfKind(att) {
  const name = att?.filename ?? '';
  return /\.pdf$/i.test(name) && !/_report_/i.test(name) ? pmsReportKind(name) : null;
}

// The hotels a mail names in its sender, subject or file names. Amravati's name is
// matched loosely: on 2026-12-05 all six of its PDFs came in one mail from a Nagpur
// address, subject "Centre point amrvati", and nothing matched it.
function pmsSitesNamed(parsed) {
  const text = messageText(parsed);
  return PMS_SITES.filter((site) => site.name.test(text)).map((site) => site.unit);
}

// A mail from one of the PMS hotels — kept away from CP Nagpur's IDS handlers, whose
// "night audit" / "centre point" subject rules its report mails would also meet.
function isPmsMail(parsed) {
  return pmsSitesNamed(parsed).length > 0 || (parsed.attachments ?? []).some((att) => pmsReportPdfKind(att));
}

// Every report prints its hotel in its title row, and that decides whose it is once
// the mail is downloaded: CP NM's first set (12 Dec 2026, "Navi Mumbai report
// 11-12-26") had the same six file names as Amravati's, and before this check a mail
// carrying two or more of them was taken as Amravati's whatever it said. Reads each
// report PDF once, before any handler runs; the printed business date comes with it.
async function tagPmsReports(parsed) {
  const pdfs = (parsed.attachments ?? []).filter((att) => /\.pdf$/i.test(att.filename ?? '') && att.content);
  for (const att of pdfs) {
    const lone = pdfs.length === 1 && pmsReportKind(parsed.subject);
    if (!pmsReportPdfKind(att) && !lone) continue;
    try {
      const printed = await pmsPrintedHeader(att.content);
      att.pmsSite = printed.unit;
      att.pmsDate = printed.date;
    } catch {
      att.pmsSite = null; // Unreadable PDF — the import itself reports the error.
    }
  }
}

// The PDF of one report (`kind` of PMS_REPORTS) for hotel `unit`: named by the file or,
// for a lone PDF whose name says nothing, by the subject. The hotel printed in the PDF
// decides (tagPmsReports); before the mail is downloaded, or when no hotel can be read,
// the hotel the mail names does. A mail naming none is fetched for every hotel when it
// carries two or more of the reports, and with its PDFs unreadable stays Amravati's,
// as it was before CP NM joined the PMS.
function pmsAttachment(parsed, unit, kind) {
  const pdfs = (parsed.attachments ?? []).filter((att) => /\.pdf$/i.test(att.filename ?? ''));
  const named = pdfs.filter((att) => pmsReportPdfKind(att) === kind);
  const lone = !named.length && pdfs.length === 1 && !pmsReportKind(pdfs[0].filename) && pmsReportKind(parsed.subject) === kind;
  const candidates = lone ? pdfs : named;
  const printed = candidates.find((att) => att.pmsSite);
  if (printed) return candidates.find((att) => att.pmsSite === unit) ?? null;
  const att = candidates[0];
  if (!att) return null;
  const sites = pmsSitesNamed(parsed);
  if (sites.length) return sites.includes(unit) ? att : null;
  const bundle = new Set(pdfs.map(pmsReportPdfKind).filter(Boolean)).size >= 2;
  if (!bundle) return null;
  return !att.content || unit === 'CP Amravati' ? att : null;
}

// The business date a report mail covers: the date printed in its PDF once the mail
// is downloaded, else (headers only) the sent date − 1. Backfills of earlier days are
// mailed on a later day, so the sent date alone misfiles them — and dedupes them away
// against the day already imported.
async function pmsMailDate(parsed, runDate, unit, kind) {
  const att = pmsAttachment(parsed, unit, kind);
  if (att?.content) {
    try {
      const printed = clampBusinessDate(att.pmsDate !== undefined ? att.pmsDate : (await pmsPrintedHeader(att.content)).date, runDate);
      if (printed) return printed;
    } catch {
      // Unreadable PDF — the import itself reports the error.
    }
  }
  return sentDateMinusOne(parsed, runDate) ?? runDate;
}

function logAttachments(parsed) {
  const all = parsed.attachments ?? [];
  if (!all.length) {
    log('  (no attachments — data may be in HTML body)');
    return;
  }
  log(`  Attachments: ${all.map((a) => `"${a.filename}" (${a.contentType}, ${a.size}B)`).join(', ')}`);
}

async function saveAttachment(attachment, label, date) {
  await fs.mkdir(ATTACH_DIR, { recursive: true });
  const safeName = (attachment.filename || `${label}-${date}.xls`).replace(/[/\\:*?"<>|]/g, '_');
  let filePath = path.join(ATTACH_DIR, safeName);
  try {
    await fs.access(filePath);
    const parsed = path.parse(safeName);
    filePath = path.join(ATTACH_DIR, `${parsed.name}-${Date.now()}${parsed.ext}`);
  } catch {
    // No existing file with this name.
  }
  await fs.writeFile(filePath, attachment.content);
  return filePath;
}

function isDetailedSalesReport(subject, parsed, outletPattern) {
  const text = messageText(parsed);
  return outletPattern.test(text)
    && !subjectContains(subject, 'payment wise')
    && !subjectContains(subject, 'daily sales report')
    && /(bill|order|sales).*(wise|detail|summary|register|report)|day\s*end|broader|border/i.test(text);
}

/**
 * Handlers — each receives the full mailparser `parsed` object and the date string.
 * Attachment-based handlers call findSpreadsheet(); HTML-body handlers use parsed.text.
 */
const HANDLERS = [
  {
    name: 'Night Audit (CP Nagpur)',
    importSourceKey: 'importedAt',
    // Automated by IDS, always on schedule — file under the run date.
    // "Centre Point" also matches the Amravati and Navi Mumbai hotels' own "Detail of /
    // Summary of Night Audit Report" mails, which have handlers below (isPmsMail).
    matches: (s, parsed) => subjectContains(s, 'night audit') && /nagpur|centre point|hcp/i.test(messageText(parsed))
      && !isPmsMail(parsed),
    run: async (parsed, date) => {
      const att = findSpreadsheet(parsed);
      if (!att) { logAttachments(parsed); throw new Error('No spreadsheet attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'night-audit-nagpur', date);
      return importHotelReport(filePath, date);
    }
  },
  {
    name: 'Occupancy Analysis (CP Nagpur)',
    importSourceKey: 'occupancyImportedAt',
    // Automated by IDS, always on schedule — file under the run date.
    // actual subject has typo: "Occupency"
    matches: (s, parsed) => (subjectContains(s, 'occupancy analysis') || subjectContains(s, 'occupency analysis'))
      && /nagpur|centre point|hcp/i.test(messageText(parsed)) && !isPmsMail(parsed),
    run: async (parsed, date) => {
      const att = findSpreadsheet(parsed);
      if (!att) { logAttachments(parsed); throw new Error('No spreadsheet attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'occupancy-nagpur', date);
      return importOccupancyReport(filePath, date, 'CP Nagpur');
    }
  },
  {
    // HCP_OCC is the guest-level in-house report (Mar.Seg + S.O.B) bundled in the
    // "HCP REPORT" email alongside HCP_EVENT/HCP_FORE/HCP_POS_SALE. Matched by filename
    // so it's independent of the subject line. `bundled: true` lets the sibling HCP_*
    // handlers (e.g. HCP_POS_SALE below) also run on the same email — see processMessage.
    name: 'HCP Occupancy Mix (CP Nagpur)',
    importSourceKey: 'occupancyMixImportedAt',
    bundled: true,
    hcpBundle: true,
    businessDate: hcpMailDate,
    matches: (s, parsed) => !!findAttachmentByName(parsed, /HCP[\s_-]?OCC/i),
    run: async (parsed, date) => {
      const att = findAttachmentByName(parsed, /HCP[\s_-]?OCC/i);
      if (!att) { logAttachments(parsed); throw new Error('No HCP_OCC attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'hcp-occ-nagpur', date);
      return importOccupancyMix(filePath, date, 'CP Nagpur');
    }
  },
  {
    // HCP_POS_SALE is the outlet-wise bill register bundled in the same "HCP REPORT"
    // email. Since Aug 2026 the bundle names its files with spaces and this one plain
    // "HCP SALE.xlsx" (no POS) — hence the SALE alternative in the pattern.
    // It feeds deduped daily covers for Meeting Point / Freakk / High Steak
    // into the hotels "F&B Outlets" table. `bundled: true` so it runs alongside
    // HCP Occupancy Mix above (both match the one email by attachment name).
    name: 'HCP POS Sales / Covers (CP Nagpur)',
    importSourceKey: 'posSalesImportedAt',
    bundled: true,
    hcpBundle: true,
    businessDate: hcpMailDate,
    matches: (s, parsed) => !!findAttachmentByName(parsed, /HCP[\s_-]?(POS|SALE)/i),
    run: async (parsed, date) => {
      const att = findAttachmentByName(parsed, /HCP[\s_-]?(POS|SALE)/i);
      if (!att) { logAttachments(parsed); throw new Error('No HCP_POS_SALE attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'hcp-pos-nagpur', date);
      return importPosSales(filePath, date, 'CP Nagpur');
    }
  },
  {
    // HCP_FORE — next-day occupancy forecast, bundled in the same "HCP REPORT" email.
    // Feeds the hotels "Forecast" KPIs (Tomorrow Occupancy %, Arrivals, Departures);
    // the forecast row is dated `date + 1` and lands in the report-date JSON.
    name: 'HCP Forecast (CP Nagpur)',
    importSourceKey: 'forecastImportedAt',
    importVersion: FORECAST_IMPORT_VERSION,
    bundled: true,
    hcpBundle: true,
    validatesDate: true,
    businessDate: hcpMailDate,
    matches: (s, parsed) => !!findAttachmentByName(parsed, /HCP[\s_-]?FORE/i),
    run: async (parsed, date) => {
      const att = findAttachmentByName(parsed, /HCP[\s_-]?FORE/i);
      if (!att) { logAttachments(parsed); throw new Error('No HCP_FORE attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'hcp-fore-nagpur', date);
      // An anchored date (subject or sent-date − 1) wins over the file's own
      // forecast-row self-dating, whose offset from D has drifted (D+1 vs D+2).
      return importForecast(filePath, date, 'CP Nagpur', { anchored: hcpSubjectDate(parsed, date) != null });
    }
  },
  {
    // HCP_EVENT — confirmed banquet bookings for the report day + next day, bundled in
    // the same "HCP REPORT" email. Feeds banquetToday / banquetTomorrow function lists.
    name: 'HCP Banquet Events (CP Nagpur)',
    importSourceKey: 'eventsImportedAt',
    importVersion: EVENTS_IMPORT_VERSION,
    bundled: true,
    hcpBundle: true,
    validatesDate: true,
    businessDate: hcpMailDate,
    matches: (s, parsed) => !!findAttachmentByName(parsed, /HCP[\s_-]?EVENT/i),
    run: async (parsed, date) => {
      const att = findAttachmentByName(parsed, /HCP[\s_-]?EVENT/i);
      if (!att) { logAttachments(parsed); throw new Error('No HCP_EVENT attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'hcp-event-nagpur', date);
      // A parsed subject date is authoritative — importEvents must keep it even
      // when the (sparse) events file carries no section for that day.
      return importEvents(filePath, date, 'CP Nagpur', { anchored: hcpSubjectDate(parsed, date) != null });
    }
  },
  {
    name: 'Petpooja Billing – Pablo',
    importSourceKey: 'pabloPetpoojaImportedAt',
    matches: (s, parsed) => !findSpreadsheet(parsed) && subjectContains(s, 'report notification') && subjectContains(s, 'pablo') && !subjectContains(s, 'payment wise'),
    run: async (parsed, date) => importPetpoojaReport(parsed.html || '', 'Pablo', date)
  },
  {
    name: 'Petpooja Billing – Dali',
    importSourceKey: 'daliPetpoojaImportedAt',
    matches: (s, parsed) => !findSpreadsheet(parsed) && subjectContains(s, 'report notification') && subjectContains(s, 'dali') && !subjectContains(s, 'payment wise'),
    run: async (parsed, date) => importPetpoojaReport(parsed.html || '', 'Dali', date)
  },
  {
    name: 'Petpooja Payment Summary – Pablo',
    importSourceKey: 'pabloPaymentImportedAt',
    matches: (s) => subjectContains(s, 'payment wise summary') && subjectContains(s, 'pablo'),
    run: async (parsed, date) => {
      const att = findSpreadsheet(parsed);
      if (!att) { logAttachments(parsed); throw new Error('No spreadsheet attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'petpooja-pablo-payment', date);
      return importPetpoojaPaymentSummary(filePath, 'Pablo', date);
    }
  },
  {
    name: 'Petpooja Payment Summary – Dali',
    importSourceKey: 'daliPaymentImportedAt',
    matches: (s) => subjectContains(s, 'payment wise summary') && subjectContains(s, 'dali'),
    run: async (parsed, date) => {
      const att = findSpreadsheet(parsed);
      if (!att) { logAttachments(parsed); throw new Error('No spreadsheet attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'petpooja-dali-payment', date);
      return importPetpoojaPaymentSummary(filePath, 'Dali', date);
    }
  },
  {
    name: 'Petpooja Time Sales - Pablo',
    importSourceKey: 'pabloTimeSalesImportedAt',
    matches: (s, parsed) => isDetailedSalesReport(s, parsed, /pablo/i),
    currentFile: (file) => /item.*bill|item_bill/i.test(file),
    importVersion: TIME_SALES_IMPORT_VERSION,
    run: async (parsed, date) => {
      const att = findSpreadsheet(parsed);
      if (!att) { logAttachments(parsed); throw new Error('No spreadsheet attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'petpooja-pablo-time-sales', date);
      return importPetpoojaTimeSalesReport(filePath, 'Pablo', date);
    }
  },
  {
    name: 'Petpooja Time Sales - Dali',
    importSourceKey: 'daliTimeSalesImportedAt',
    matches: (s, parsed) => isDetailedSalesReport(s, parsed, /dali/i),
    currentFile: (file) => /item.*bill|item_bill/i.test(file),
    importVersion: TIME_SALES_IMPORT_VERSION,
    run: async (parsed, date) => {
      const att = findSpreadsheet(parsed);
      if (!att) { logAttachments(parsed); throw new Error('No spreadsheet attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'petpooja-dali-time-sales', date);
      return importPetpoojaTimeSalesReport(filePath, 'Dali', date);
    }
  },
  {
    name: 'Petpooja Billing - Rabbit',
    importSourceKey: 'rabbitsPetpoojaImportedAt',
    matches: (s, parsed) => !findSpreadsheet(parsed) && subjectContains(s, 'report notification') && subjectContains(s, 'rabbit') && !subjectContains(s, 'payment wise'),
    run: async (parsed, date) => importPetpoojaReport(parsed.html || '', 'Rabbit', date)
  },
  {
    name: 'Petpooja Payment Summary - Rabbit',
    importSourceKey: 'rabbitsPaymentImportedAt',
    matches: (s) => subjectContains(s, 'payment wise summary') && subjectContains(s, 'rabbit'),
    run: async (parsed, date) => {
      const att = findSpreadsheet(parsed);
      if (!att) { logAttachments(parsed); throw new Error('No spreadsheet attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'petpooja-rabbits-payment', date);
      return importPetpoojaPaymentSummary(filePath, 'Rabbit', date);
    }
  },
  {
    name: 'Petpooja Time Sales - Rabbit',
    importSourceKey: 'rabbitsTimeSalesImportedAt',
    matches: (s, parsed) => isDetailedSalesReport(s, parsed, /rabbit/i),
    currentFile: (file) => /item.*bill|item_bill/i.test(file),
    importVersion: TIME_SALES_IMPORT_VERSION,
    run: async (parsed, date) => {
      const att = findSpreadsheet(parsed);
      if (!att) { logAttachments(parsed); throw new Error('No spreadsheet attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'petpooja-rabbits-time-sales', date);
      return importPetpoojaTimeSalesReport(filePath, 'Rabbit', date);
    }
  },
  {
    // Ciferon POS daily transaction summary (alerts@ciferon.com, HTML body, no
    // attachment) — Centre Point's home-delivery channel, filed as CP Delivery.
    // Distinct from the CP NM "Hotel Centre Point … Vijan Motors" bundle, which
    // always carries PDF attachments and never this subject.
    name: 'Ciferon Delivery Summary (CP Delivery)',
    importSourceKey: 'cpDeliveryImportedAt',
    businessDate: ciferonSubjectDate,
    matches: (s, parsed) => subjectContains(s, 'summary for hotel centre point')
      || (/@ciferon\.com/i.test(messageText(parsed)) && subjectContains(s, 'summary')),
    run: async (parsed, date) => importCiferonReport(parsed.html || '', date)
  },
  // ── CP NM (Centre Point, Vashi — Unit of Vijan Motors) ──────────────────────
  // All 6 attachments in the IDS Next email are PDFs (not XLS).  Three handlers
  // run bundled from the same email (navimumbaicentrepoint@gmail.com).
  {
    // Manager Flash Report (PDF) → Occupancy %, Rooms Sold, Room Revenue, ARR, RevPAR,
    //                              F&B Revenue, Tomorrow Arrivals/Departures, P&L total.
    name: 'CP NM Manager Flash Report',
    importSourceKey: 'cpNmImportedAt',
    bundled: true,
    // Exact business date is in the filename: Manager_Flash_Report_For_YYYY-MM-DD_…
    businessDate: (parsed, runDate) => attachmentNameDate(parsed, /Manager_Flash_Report/i, /For_(\d{4}-\d{2}-\d{2})/i, runDate),
    matches: (s, parsed) => {
      const isCpNm = /navimumbaicentrepoint@gmail\.com/i.test(messageText(parsed))
        || (subjectContains(s, 'hotel centre point') && subjectContains(s, 'vijan motors'));
      return isCpNm && !!findAttachmentByName(parsed, /Manager_Flash_Report/i);
    },
    run: async (parsed, date) => {
      const att = findAttachmentByName(parsed, /Manager_Flash_Report/i);
      if (!att) { logAttachments(parsed); throw new Error('No Manager Flash Report attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'cpnm-manager-flash', date);
      return importCpNmManagerFlash(filePath, date);
    }
  },
  {
    // History & Forecast Report (PDF) → Tomorrow Occupancy Forecast %.
    name: 'CP NM History & Forecast Report',
    importSourceKey: 'cpNmForecastImportedAt',
    bundled: true,
    // The H&F filename carries only a month range plus a generation timestamp
    // (…_2098_YYYYMMDDhhmmss.pdf), and the hotel sometimes generates it after
    // midnight — the timestamp date is then business date + 1 (e.g.
    // …_20260713005825.pdf belongs to the 12th's audit). The sibling PDFs in the
    // same email embed the exact business date; prefer those, keep the timestamp
    // date only as a last resort.
    businessDate: (parsed, runDate) => {
      const siblings = [
        [/Manager_Flash_Report/i, /For_(\d{4}-\d{2}-\d{2})/i],
        [/Pay_Type_Report/i, /Between_(\d{4}-\d{2}-\d{2})/i]
      ];
      for (const [filePattern, datePattern] of siblings) {
        const att = parsed.attachments?.find((a) => filePattern.test(a.filename ?? ''));
        const date = clampBusinessDate(datePattern.exec(att?.filename ?? '')?.[1] ?? null, runDate);
        if (date) return date;
      }
      return attachmentNameDate(parsed, /History_and_Forecast_Report/i, /_(\d{8})\d{6}\.pdf$/i, runDate);
    },
    matches: (s, parsed) => {
      const isCpNm = /navimumbaicentrepoint@gmail\.com/i.test(messageText(parsed))
        || (subjectContains(s, 'hotel centre point') && subjectContains(s, 'vijan motors'));
      return isCpNm && !!findAttachmentByName(parsed, /History_and_Forecast_Report/i);
    },
    run: async (parsed, date) => {
      const att = findAttachmentByName(parsed, /History_and_Forecast_Report/i);
      if (!att) { logAttachments(parsed); throw new Error('No History & Forecast Report attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'cpnm-hist-forecast', date);
      return importCpNmHistForecast(filePath, date);
    }
  },
  {
    // Pay Type Report (PDF) → Cash / Credit Card / UPI / City Ledger settlement.
    name: 'CP NM Pay Type Report',
    importSourceKey: 'cpNmPayTypeImportedAt',
    bundled: true,
    // Exact business date is in the filename: Pay_Type_Report_Between_YYYY-MM-DD_and_…
    businessDate: (parsed, runDate) => attachmentNameDate(parsed, /Pay_Type_Report/i, /Between_(\d{4}-\d{2}-\d{2})/i, runDate),
    matches: (s, parsed) => {
      const isCpNm = /navimumbaicentrepoint@gmail\.com/i.test(messageText(parsed))
        || (subjectContains(s, 'hotel centre point') && subjectContains(s, 'vijan motors'));
      return isCpNm && !!findAttachmentByName(parsed, /Pay_Type_Report/i);
    },
    run: async (parsed, date) => {
      const att = findAttachmentByName(parsed, /Pay_Type_Report/i);
      if (!att) { logAttachments(parsed); throw new Error('No Pay Type Report attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'cpnm-pay-type', date);
      return importCpNmPayType(filePath, date);
    }
  },
  {
    // Market Segment Report (separate email, account.navimumbai@cpgh.in) → real
    // segment-wise nights/pax/revenue for the CP NM occupancy-mix donut. CP NM has
    // no Source of Business breakdown, so this feeds Market Segment only.
    name: 'CP NM Market Segment Report',
    importSourceKey: 'cpNmMarketSegmentImportedAt',
    // Sent by hand, so it sometimes rides along with the CP NM PDF bundle instead of
    // arriving alone. Without this the earlier Manager Flash handler wins the match
    // and the attached Market Analysis file is silently never read.
    bundled: true,
    businessDate: marketSegmentFileDate,
    matches: (s, parsed) => subjectContains(s, 'market segment report') || !!findAttachmentByName(parsed, /Market Analysis Comparison/i),
    run: async (parsed, date) => {
      const att = findAttachmentByName(parsed, /Market Analysis Comparison/i);
      if (!att) { logAttachments(parsed); throw new Error('No Market Analysis Comparison attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      const filePath = await saveAttachment(att, 'cpnm-market-segment', date);
      return importCpNmMarketSegment(filePath, date);
    }
  },
  // ── CP Amravati (from Nov 2026) and CP NM (from Dec 2026): the hotels' PMS ──
  // info.amravati@cpgh.in ("CENTRE POINT AMRAVATI") mails each night-audit report
  // on its own, subject = report name, one PDF named after it, the morning after
  // the business day; CP NM's first set (11 Dec 2026) came as one mail with all six.
  // The hotel printed in each PDF routes it (pmsAttachment), and once downloaded a
  // mail is dated by the date printed in its PDF (pmsMailDate), so reports a hotel
  // resends for earlier days file under their own day; from headers alone it is the
  // sent date − 1. `bundled` lets a mail carrying several of the PDFs feed every
  // matching handler. Amravati's replaced the StayLink "Report E-Mail Service" mail
  // (foodpos@staylink.in), CP NM's its Hotelogix bundle (handlers above).
  ...PMS_SITES.flatMap((site) => Object.entries(PMS_REPORTS).map(([kind, report]) => ({
    name: `${site.unit} ${report.label}`,
    importSourceKey: `${pmsReportPrefix(site.unit, kind)}ImportedAt`,
    importVersion: site.version,
    bundled: true,
    newestWins: true,
    businessDate: (parsed, runDate) => pmsMailDate(parsed, runDate, site.unit, kind),
    matches: (s, parsed) => !!pmsAttachment(parsed, site.unit, kind),
    run: async (parsed, date) => {
      const att = pmsAttachment(parsed, site.unit, kind);
      if (!att) { logAttachments(parsed); throw new Error(`No ${report.label} attachment`); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      // Every day's file has the same name, so date it — Source Control and the
      // report previews tell the days apart by file name.
      const filePath = await saveAttachment({ ...att, filename: `${site.unit} ${date} ${att.filename}` }, `${site.prefix.toLowerCase()}-${kind}`, date);
      return importPmsReport(filePath, date, { unit: site.unit, kind });
    }
  }))),
  {
    name: 'Purosoul Daily Sales Report',
    importSourceKey: 'purosoulSalesImportedAt',
    // The report mailed on day R covers business date R-1.
    businessDate: salesBusinessDate,
    matches: (s, parsed) => (/(daily\s+sales|sales report)/i.test(s) || !!findAttachmentByName(parsed, /AFVPL|purosoul/i)) && /amarjit fiscal|afvpl|purosoul/i.test(messageText(parsed)),
    currentFile: (file) => /AFVPL|purosoul/i.test(file),
    run: async (parsed, date) => {
      const att = findSpreadsheet(parsed);
      if (!att) { logAttachments(parsed); throw new Error('No spreadsheet attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      await saveAttachment(att, 'purosoul-sales', att.filename);
      return importPurosoulSalesReport(att.content, att.filename, date);
    }
  },
  {
    name: "Micky's Daily Sales Report",
    importSourceKey: 'mickysSalesImportedAt',
    // The report mailed on day R covers business date R-1.
    businessDate: salesBusinessDate,
    matches: (s, parsed) => (subjectContains(s, 'daily sales report') || !!findAttachmentByName(parsed, /CP[_\s-]?FOODS/i)) && /cp[\s_-]?foods/i.test(messageText(parsed)),
    currentFile: (file) => /CP[_\s-]?FOODS/i.test(file),
    run: async (parsed, date) => {
      const att = findSpreadsheet(parsed);
      if (!att) { logAttachments(parsed); throw new Error('No spreadsheet attachment'); }
      log(`  File: "${att.filename}" (${att.size}B)`);
      await saveAttachment(att, 'mickys-sales', att.filename);
      return importMickysSalesReport(att.content, att.filename, date);
    }
  },
  {
    // Automated "Micky’s Day End Report — DD Mon YYYY" HTML mail (sales@mickys.in,
    // no attachment, ~1 PM the day after): sales/collections/receivables, sales-
    // executive KPIs, due customers, production, production cost and closing stock.
    // Replaced the "Micky's CRM Daily Report" leads mail in Oct 2026.
    name: "Micky's Day End Report",
    importSourceKey: 'mickysDayEndImportedAt',
    businessDate: mickysSubjectDate,
    matches: (s) => subjectContains(s, 'day end report') && /micky/i.test(s),
    run: async (parsed, date) => importMickysDayEndReport(parsed.html || '', date)
  }
];

async function processMessage(parsed, date, existingData, touchedDates, reprocess = false) {
  const subject = parsed.subject || '';
  log(`Processing: "${subject}"`);
  await tagPmsReports(parsed);

  const primary = HANDLERS.find((h) => h.matches(subject, parsed));
  if (!primary) {
    log('  No handler — skipping.');
    return;
  }

  // The "HCP REPORT" email bundles several attachments, each for a different importer.
  // Beyond the first match, also run any handlers flagged `bundled` that match the same
  // email so sibling attachments (HCP_OCC, HCP_POS_SALE, …) are all processed.
  const handlers = [primary, ...HANDLERS.filter((h) => h !== primary && h.bundled && h.matches(subject, parsed))];
  // Run date-detecting handlers (forecast/events) first — they derive the true business
  // date from file content. Subsequent bundled handlers (occ-mix / pos-sales) then receive
  // the correct date via effectiveDate rather than always using yesterday's run date.
  handlers.sort((a, b) => (b.validatesDate ? 1 : 0) - (a.validatesDate ? 1 : 0));
  let effectiveDate = date;
  for (const handler of handlers) {
    const result = await runHandler(handler, parsed, effectiveDate, existingData, touchedDates, date, reprocess);
    // If a handler detected a different business date (backdated report), use it for the
    // remaining bundled handlers so occ-mix / pos-sales file under the same correct date.
    if (result?.detectedDate && result.detectedDate !== effectiveDate) {
      log(`  Backdated bundle: effective date updated to ${result.detectedDate} (was ${effectiveDate}).`);
      effectiveDate = result.detectedDate;
    }
  }
}

// The hand-sent HCP bundle is often re-sent with corrected files (2026-10-19: a
// full bundle, then an EVENT-only and three OCC-only resends). Mail is processed
// newest-first, but content-dated handlers (and backdated ones on a reprocess) never
// dedupe, so the OLDEST copy for a date used to overwrite the correction. Within one
// run, the newest HCP mail for a given handler + business date wins. Handlers
// flagged `newestWins` (CP Amravati's per-report mails, which get resent for
// earlier days) follow the same rule.
const filedThisRun = new Set();

// Records when the mail behind an import was sent, next to the handler's *ImportedAt —
// which every forced run re-stamps — so Report Arrivals can show when a report came in.
async function stampReceivedAt(date, importSourceKey, parsed) {
  const key = receivedAtKey(importSourceKey);
  const sentMs = parsed.date instanceof Date ? parsed.date.getTime() : Date.parse(parsed.date ?? '');
  if (!key || !date || !Number.isFinite(sentMs)) return;
  const sentAt = new Date(sentMs).toISOString();
  await withDateLock(date, async () => {
    const data = await readDaily(date);
    if (!data || data.importSource?.[key] === sentAt) return;
    data.importSource = { ...(data.importSource ?? {}), [key]: sentAt };
    await writeDaily(date, data);
  });
}

// `date` is the bundle's effective business date (possibly detected by an
// earlier content-dated handler in the same email); `runDate` is the run's
// default. Handlers with a businessDate rule (CP NM filename dates) override.
async function handlerTargetDate(handler, parsed, date) {
  return handler.businessDate
    ? ((await handler.businessDate(parsed, date)) ?? date)
    : runDateOrSentAnchor(parsed, date);
}

// Why runHandler would skip a handler as already imported for targetDate, or null when
// it would run. Reads only the mail's headers (subject, sender, sent date, attachment
// names), so the download step asks it too before fetching a mail in full.
async function alreadyImportedReason(handler, parsed, targetDate, existingData, runDate, reprocess) {
  // Content-dated handlers (validatesDate: forecast/events) must NOT be
  // pre-skipped off the run-date record: they derive the true business date
  // while running and are idempotent. Pre-skipping them dropped the older of
  // two manually-sent bundles arriving in the same run (e.g. Sunday's and
  // Monday's HCP REPORT both sent on Monday).
  if (!handler.importSourceKey || handler.validatesDate) return null;

  if (targetDate === runDate) {
    if (!existingData?.importSource?.[handler.importSourceKey]) return null;
    const att = findSpreadsheet(parsed);
    const existingFileKey = handler.importSourceKey.replace(/ImportedAt$/, 'File');
    const existingVersionKey = handler.importSourceKey.replace(/ImportedAt$/, 'Version');
    const existingFile = existingData?.importSource?.[existingFileKey] ?? '';
    const existingVersionIsCurrent = !handler.importVersion
      || existingData?.importSource?.[existingVersionKey] === handler.importVersion;
    const importedFileIsCurrent = handler.currentFile
      ? handler.currentFile(String(existingFile)) && (!att?.filename || handler.currentFile(String(att.filename)))
      : true;
    return importedFileIsCurrent && existingVersionIsCurrent ? 'Already imported today — skipping.' : null;
  }

  // Backdated email (e.g. occ-mix/pos-sales following a backdated bundle date):
  // dedupe against the target date's own saved record, not the run-date record
  // (a FORCE_IMPORT of recent mail reprocesses regardless — imports are idempotent).
  if (reprocess) return null;
  const targetData = await readDaily(targetDate);
  // A date carrying only the auto "no sale done" marker must not block a
  // covering email — reprocessing is idempotent and lets real (or corrected)
  // data replace a marker that was written before the date's mail arrived.
  const notesKey = handler.importSourceKey.replace(/ImportedAt$/, 'Notes');
  const noSaleMarked = /no sale done/i.test(String(targetData?.importSource?.[notesKey] ?? ''));
  return targetData?.importSource?.[handler.importSourceKey] && !noSaleMarked
    ? `Already imported for ${targetDate} — skipping.`
    : null;
}

// The day's importedAt when this exact mail (or a newer one for the same report) is
// already filed under targetDate — stampReceivedAt records each import's sent time —
// else null. A corrected resend is sent later, so it still gets through. Without this,
// a "no sale done" day never counts as imported (see alreadyImportedReason) and its mail
// was downloaded again on every run: 3 of the 5 minute-long fetches on 2026-10-28.
async function importedFromThisMail(handler, header, targetDate) {
  const key = receivedAtKey(handler.importSourceKey);
  const sentMs = header.date instanceof Date ? header.date.getTime() : NaN;
  if (!key || !Number.isFinite(sentMs)) return null;
  const source = (await readDaily(targetDate))?.importSource ?? {};
  const versionKey = handler.importSourceKey.replace(/ImportedAt$/, 'Version');
  if (handler.importVersion && source[versionKey] !== handler.importVersion) return null;
  return source[handler.importSourceKey] && Date.parse(source[key] ?? '') >= sentMs
    ? source[handler.importSourceKey]
    : null;
}

// Whether processMessage would run any handler on this mail, decided from its headers.
// HCP mail is always fetched: an undated one takes its business date from the
// attachment contents (resolveHcpMailDate), which headers can't show. So is a recent
// CP Amravati report mail (`newestWins`): it may be a resend of an earlier day, whose
// date only the PDF shows — the scheduler stops at 2 PM, so an afternoon resend is
// first seen the next day. runHandler then dedupes it on the printed date.
const NEWEST_WINS_FETCH_DAYS = 1;
async function needsDownload(header, runDate, existingData, reprocess) {
  const subject = header.subject || '';
  const primary = HANDLERS.find((h) => h.matches(subject, header));
  if (!primary) return false;
  const handlers = [primary, ...HANDLERS.filter((h) => h !== primary && h.bundled && h.matches(subject, header))];
  const seen = {};
  for (const handler of handlers) {
    if (handler.hcpBundle) return true;
    if (handler.newestWins && (emailIstDate(header) ?? '') >= istIso(-NEWEST_WINS_FETCH_DAYS)) return true;
    const targetDate = await handlerTargetDate(handler, header, runDate);
    if (await alreadyImportedReason(handler, header, targetDate, existingData, runDate, reprocess)) continue;
    const importedAt = await importedFromThisMail(handler, header, targetDate);
    if (!importedAt) return true;
    if (targetDate === runDate) seen[handler.importSourceKey] = importedAt;
  }
  // Count the run-date sources this mail already filled as seen, as running it would, so
  // clearManualSalesSourcesNotImported doesn't blank a Tally day it merely didn't re-read.
  existingData.importSource = { ...(existingData.importSource ?? {}), ...seen };
  return false;
}

async function runHandler(handler, parsed, date, existingData, touchedDates, runDate = date, reprocess = false) {
  log(`  → Handler: ${handler.name}`);

  const targetDate = await handlerTargetDate(handler, parsed, date);
  if (targetDate !== runDate) {
    log(`  Business date: ${targetDate} (run date ${runDate}).`);
  }

  const newestWins = Boolean(handler.hcpBundle || handler.newestWins);
  if (newestWins && filedThisRun.has(`${handler.name}|${targetDate}`)) {
    log(`  A newer mail already filed this for ${targetDate} — skipping the older copy.`);
    return;
  }

  // `newestWins` mails dedupe on the mail itself, against the date it covers: skip it
  // only when this mail or a newer one already filed that day. The run-date checks in
  // alreadyImportedReason would drop a resend of an earlier day (it has the same
  // subject as the day's own mail) and never let a later correction through.
  const skipReason = handler.newestWins
    ? ((await importedFromThisMail(handler, parsed, targetDate)) && `Already filed for ${targetDate} from this mail or a newer one — skipping.`)
    : await alreadyImportedReason(handler, parsed, targetDate, existingData, runDate, reprocess);
  if (skipReason) {
    log(`  ${skipReason}`);
    return;
  }
  if (handler.importSourceKey && !handler.validatesDate && !handler.newestWins && targetDate === runDate
    && existingData?.importSource?.[handler.importSourceKey]) {
    const existingFile = existingData.importSource[handler.importSourceKey.replace(/ImportedAt$/, 'File')] ?? '';
    log(`  Re-importing because saved file "${existingFile}" does not match ${handler.name}.`);
  }

  try {
    const result = await handler.run(parsed, targetDate);
    if (result?.pending) {
      log(`  Pending: ${result.reason ?? 'not imported'} — leaving source unset.`);
    } else {
      log(`  Done: ${JSON.stringify(result?.mapped ?? result)}`);
      // Handlers may file under a date other than the run date (content-dated
      // reports use their own date) — track every written date for cloud sync.
      const filedDate = result?.date ?? targetDate;
      touchedDates?.add(targetDate);
      touchedDates?.add(filedDate);
      await stampReceivedAt(filedDate, handler.importSourceKey, parsed);
      if (newestWins) {
        filedThisRun.add(`${handler.name}|${targetDate}`);
        filedThisRun.add(`${handler.name}|${filedDate}`);
      }
      // Multi-day reports (monthly Tally invoices) return every date they wrote;
      // sync those as well, not just the focus date.
      for (const entry of result?.dates ?? []) {
        if (entry?.date) touchedDates?.add(entry.date);
      }
      // Only a run-date import marks the in-run "already imported" tracker —
      // a backdated import must not block the current day's email (or vice versa).
      if (handler.importSourceKey && filedDate === runDate) {
        existingData.importSource = {
          ...(existingData.importSource ?? {}),
          [handler.importSourceKey]: new Date().toISOString()
        };
      }
    }
    return result;
  } catch (err) {
    log(`  ERROR: ${err.message}`);
    return null;
  }
}

// ImapFlow reports any refused command as just "Command failed"; the server's own reason
// (Rediff's "AUTHFAIL: IDPERROR[V]: Verification Required…" on 2026-10-28) is in responseText.
function imapErrorText(err) {
  const detail = err.responseText || err.message;
  return err.authenticationFailed ? `login refused (${detail})` : detail;
}

// The mail server sometimes drops a login outright ("read ECONNRESET" at the 2026-10-27
// 2 PM sweep). A second try a few seconds later usually gets through. A refused login
// does not: retrying it only adds failed attempts to an account the provider has locked.
const IMAP_CONNECT_ATTEMPTS = 3;
async function connectImap() {
  for (let attempt = 1; ; attempt += 1) {
    const client = new ImapFlow({
      host: IMAP_HOST,
      port: IMAP_PORT,
      secure: IMAP_SECURE,
      auth: { user: EMAIL_USER, pass: EMAIL_PASS },
      logger: false
    });
    try {
      await client.connect();
      return client;
    } catch (err) {
      client.close();
      if (err.authenticationFailed || attempt >= IMAP_CONNECT_ATTEMPTS) throw err;
      log(`Mail server connection failed (${imapErrorText(err)}) — retrying in ${attempt * 10}s.`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 10_000));
    }
  }
}

async function run() {
  const date = yesterday();
  // Every daily JSON a handler writes to — synced to the cloud at the end. Seeded with
  // the run date; forward-looking handlers (forecast/events) add their own content date.
  const touchedDates = new Set([date]);
  const forceImport = process.env.FORCE_IMPORT === 'true';

  // One login for the whole run, taken up front: the cloud copy also tells this run
  // what is already imported (see hydrateFromCloud).
  const cloudSyncConfigured = Boolean(process.env.CLOUD_API_URL
    && (process.env.DAILYFLASH_PIN || process.env.DAILYFLASH_SYNC_TOKEN));
  const cloudToken = cloudSyncConfigured ? await getCloudToken() : null;
  await hydrateFromCloud(cloudToken);

  // Load existing data once — used to skip sources already imported this run
  let existingData = (await readDailyJson(date)) ?? { importSource: {} };
  if (process.env.FORCE_IMPORT === 'true') {
    existingData.importSource = {};
    log('FORCE_IMPORT enabled: rebuilding sources for this run.');
  }

  // Whether the inbox was actually read. A run whose mail half failed must not treat
  // "no Tally mail seen" as "no Tally mail sent" (see clearManualSalesSourcesNotImported).
  let mailRead = false;
  if (!EMAIL_PASS) {
    log('Email import skipped: REPORT_EMAIL_PASSWORD is not set in backend/.env.');
  } else {
    log(`Connecting to ${IMAP_HOST}:${IMAP_PORT} as ${EMAIL_USER}`);
    try {
      const client = await connectImap();
      const lock = await client.getMailboxLock('INBOX');

      try {
    // Start of the mailbox window in IST. IMAP SINCE filters on arrival time, so a
    // window of today/yesterday dropped every hand-sent report that ran late — once
    // past the edge it was never searched again. Reach back MAIL_LOOKBACK_DAYS
    // instead; the per-date dedupe in runHandler stops a date re-importing what it
    // already has, so the extra reach costs fetch time rather than duplicate data.
    const sinceDate = process.env.FULL_IMPORT_HISTORY === 'true'
      ? '1970-01-01'
      : istIso(-MAIL_LOOKBACK_DAYS);
    const since = new Date(`${sinceDate}T00:00:00+05:30`);

    const seqs = await client.search({ since });
    log(`Found ${seqs.length} email(s) since ${sinceDate}`);

    if (!seqs.length) {
      log('No emails in the period — nothing to import.');
    } else {
      // Headers first, then the full mail only where a handler will import it. Fetching
      // every message with its attachments up front (231 mails on 2026-10-28) ran past the
      // 10-minute run limit, so runs were stopped before they saved anything.
      const headers = [];
      for await (const msg of client.fetch(seqs, { uid: true, envelope: true, bodyStructure: true })) {
        headers.push({ uid: msg.uid, header: headerOnlyMessage(msg) });
      }
      log(`Read ${headers.length} mail headers.`);
      let fetched = 0;
      // Handlers stay sequential: they share the daily JSON / Mongo doc; parallelising them
      // would race on read-modify-write of the same record.
      for (const { uid, header } of headers.reverse()) {
        // FORCE_IMPORT (the 30-min scheduler and the "Refresh Sources" button) rebuilds
        // a mail from scratch rather than deduping against what its date already holds.
        // Keep that to the window it covered before the lookback widened, so a routine
        // refresh doesn't re-run every handler over a week of mail on each pass. Even
        // then a mail is skipped once that exact mail is filed (importedFromThisMail).
        const reprocess = forceImport && (emailIstDate(header) ?? '') >= istIso(0);
        if (!(await needsDownload(header, date, existingData, reprocess))) continue;
        const fetchStarted = Date.now();
        const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
        if (!msg?.source) continue;
        fetched += 1;
        const fetchSecs = Math.round((Date.now() - fetchStarted) / 1000);
        if (fetchSecs > 10) log(`Slow download: "${header.subject}" (${Math.round(msg.source.length / 1024)} KB) took ${fetchSecs}s.`);
        await processMessage(await simpleParser(msg.source), date, existingData, touchedDates, reprocess);
      }
      log(`Fetched ${fetched} of ${headers.length} email(s) in full — the rest have no handler or are already imported.`);
    }

    log('All emails processed.');
    mailRead = true;
      } finally {
        lock.release();
        await client.logout();
        log('Disconnected.');
      }
    } catch (err) {
      log(`Email import ERROR: could not read the mailbox — ${imapErrorText(err)}`);
      log('Continuing with Google Sheets imports and cloud sync.');
    }
    // The run still refreshes the sheets and syncs, but reports itself failed.
    if (!mailRead) process.exitCode = 1;
  }

  if (forceImport && mailRead) {
    await clearManualSalesSourcesNotImported(date, existingData);
  }

  // All Google Sheet imports are independent — run them in parallel.
  // Each importer uses withDateLock internally so concurrent writes to the same date are serialized.
  await Promise.all([
    (async () => {
      if (!shouldRefreshSheetSource(existingData?.importSource, 'bankPositionImportedAt')) {
        logSheetSkip('Bank positions', existingData.importSource.bankPositionImportedAt);
        return;
      }
      log('Fetching bank positions from Google Sheets…');
      try {
        const bankResult = await importBankPosition(date);
        log(`Bank positions imported: ${bankResult.mapped.map((row) => `${row.unit}/${row.account}: ${Math.round(Number(row.netBalance) || 0)}`).join(', ')}`);
      } catch (err) {
        log(`Bank position ERROR: ${err.message}`);
      }
    })(),
    (async () => {
      if (!shouldRefreshSheetSource(existingData?.importSource, 'daliCostImportedAt')) {
        logSheetSkip('Dali cost', existingData.importSource.daliCostImportedAt);
        return;
      }
      log('Fetching Dali cost sheet from Google Sheets…');
      try {
        const daliResult = await importDaliCostHistory();
        daliResult.written.forEach((d) => touchedDates.add(d));
        log(`Dali cost imported: ${daliResult.rowCount} rows, ${daliResult.written.length} changed → ${daliResult.written.join(', ') || 'none'}`);
      } catch (err) {
        log(`Dali cost ERROR: ${err.message}`);
      }
    })(),
    (async () => {
      if (!shouldRefreshSheetSource(existingData?.importSource, 'pabloCostImportedAt')) {
        logSheetSkip('Pablo cost', existingData.importSource.pabloCostImportedAt);
        return;
      }
      log('Fetching Pablo cost sheet from Google Sheets…');
      try {
        const pabloResult = await importPabloCostHistory();
        pabloResult.written.forEach((d) => touchedDates.add(d));
        log(`Pablo cost imported: ${pabloResult.rowCount} rows, ${pabloResult.written.length} changed → ${pabloResult.written.join(', ') || 'none'}`);
      } catch (err) {
        log(`Pablo cost ERROR: ${err.message}`);
      }
    })(),
    (async () => {
      if (!shouldRefreshSheetSource(existingData?.importSource, 'purosoulFlashImportedAt')) {
        logSheetSkip('Purosoul SKU flash report', existingData.importSource.purosoulFlashImportedAt);
        return;
      }
      log('Fetching Purosoul SKU flash report from Google Sheets…');
      try {
        const purosoulSkuResult = await importPurosoulFlashReport();
        purosoulSkuResult.written.forEach((d) => touchedDates.add(d));
        log(`Purosoul SKU imported: ${purosoulSkuResult.rowCount} rows, ${purosoulSkuResult.written.length} changed → ${purosoulSkuResult.written.join(', ') || 'none'}`);
      } catch (err) {
        log(`Purosoul SKU ERROR: ${err.message}`);
      }
    })()
  ]);

  // Push processed data to cloud backend — one sync per date any importer wrote to
  // (forward-looking reports and multi-day sheets may touch dates other than the
  // run date). Login once, then sync in small batches so a backfill of many dates
  // doesn't open dozens of simultaneous requests against the cloud API.
  if (!cloudSyncConfigured) {
    log('Cloud sync skipped — CLOUD_API_URL not set, or neither DAILYFLASH_PIN nor a backend session is available.');
    return;
  }
  const syncDates = [...touchedDates].sort();
  for (let i = 0; i < syncDates.length; i += SYNC_BATCH) {
    await Promise.all(syncDates.slice(i, i + SYNC_BATCH).map((d) => syncToCloud(d, cloudToken)));
  }
}

async function clearManualSalesSourcesNotImported(date, runData) {
  const data = await readDaily(date);
  if (!data) return;

  let changed = false;
  const importSource = { ...(data.importSource ?? {}) };

  for (const [prefix, config] of Object.entries(MANUAL_SALES_SOURCES)) {
    const importedAtKey = `${prefix}SalesImportedAt`;
    if (runData?.importSource?.[importedAtKey]) continue;

    for (const suffix of ['File', 'Sheet', 'Date', 'ImportedAt', 'Notes']) {
      const key = `${prefix}Sales${suffix}`;
      // Explicit null rather than delete/absent: syncToCloud merges local
      // importSource OVER the cloud copy, so a deleted or missing key would be
      // resurrected from the cloud's stale value, while a null overrides it
      // and the dashboard sees "not uploaded".
      if (importSource[key] !== null) {
        importSource[key] = null;
        changed = true;
      }
    }

    data[config.kpiBucket] = (data[config.kpiBucket] ?? []).map((row) => {
      if (!config.kpiNames.includes(row.name)) return row;
      if (!filled(row.actual) && !filled(row.mtd)) return row;
      changed = true;
      return { ...row, actual: '', mtd: '' };
    });

    data.pnl = (data.pnl ?? []).map((row) => {
      if (row.unit !== config.pnlUnit || !filled(row.revenueToday)) return row;
      changed = true;
      return { ...row, revenueToday: '' };
    });
  }

  if (changed) {
    data.importSource = importSource;
    await writeDaily(date, data);
    log('Cleared manual sales sources not found in this forced refresh.');
  }
}

const SYNC_BATCH = 5;

// A run the hosted backend spawns has no Mongo (index.js strips MONGODB_URI) and, after
// every deploy, an empty data dir — so each run took a week of mail and 45 days of sheet
// rows as new. Copy the dashboard's saved record into each missing local file first, so
// "already imported" checks and the sheet importers' unchanged-row skips see real data.
// 46 days covers the sheet importers' 45-day window and the mail lookback.
const HYDRATE_DAYS = 46;
async function hydrateFromCloud(token) {
  if (!token || process.env.MONGODB_URI) return;
  const dates = Array.from({ length: HYDRATE_DAYS }, (_, i) => istIso(-1 - i));
  let copied = 0;
  let failed = false;
  for (let i = 0; i < dates.length && !failed; i += SYNC_BATCH) {
    await Promise.all(dates.slice(i, i + SYNC_BATCH).map(async (date) => {
      if (await readDailyJson(date)) return;
      try {
        const res = await fetch(`${CLOUD_API_URL}/api/seed?date=${date}`, { headers: { authorization: `Bearer ${token}` } });
        if (!res.ok) throw new Error(`${res.status}`);
        const { saved } = await res.json();
        if (!saved) return;
        await writeDailyJson(date, saved);
        copied += 1;
      } catch (err) {
        // One line, not one per day: the same cause (a wrong CLOUD_API_URL) fails them all.
        if (!failed) log(`Cloud copy ERROR for ${date}: ${err.message} — checking imports against local files only.`);
        failed = true;
      }
    }));
  }
  if (copied) log(`Copied ${copied} saved day(s) from the dashboard to check what is already imported.`);
}

// One login for the whole run — the previous per-date login multiplied round
// trips and burned the login rate limit when many dates needed syncing.
async function getCloudToken() {
  const cloudUrl = CLOUD_API_URL;
  if (!cloudUrl) return null;
  // A backend that spawns this run hands over a session it signed itself. That only
  // works when CLOUD_API_URL is the same backend (the hosted scheduler), so check it
  // before falling back to a PIN login — a stale PIN would count toward the lockout.
  const handedToken = process.env.DAILYFLASH_SYNC_TOKEN;
  if (handedToken) {
    try {
      const probe = await fetch(`${cloudUrl}/api/session`, { headers: { authorization: `Bearer ${handedToken}` } });
      if (probe.ok) return handedToken;
    } catch (err) {
      log(`Cloud session check ERROR: ${err.message}`);
    }
  }
  const pin = process.env.DAILYFLASH_PIN;
  if (!pin) {
    log('Cloud login skipped — the backend session is not valid there and DAILYFLASH_PIN is not set.');
    return null;
  }
  try {
    const loginRes = await fetch(`${cloudUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin })
    });
    if (!loginRes.ok) throw new Error(`Login failed: ${loginRes.status}`);
    const { token } = await loginRes.json();
    return token;
  } catch (err) {
    log(`Cloud login ERROR: ${err.message}`);
    return null;
  }
}

async function syncToCloud(date, token) {
  const cloudUrl = CLOUD_API_URL;
  if (!cloudUrl) {
    log('Cloud sync skipped — CLOUD_API_URL not set.');
    return;
  }
  if (!token) {
    log(`Cloud sync ERROR for ${date} — no auth token (login failed).`);
    process.exitCode = 1;
    return;
  }

  const localData = await readDailyJson(date);
  if (!localData) {
    log(`Cloud sync skipped — no local data file for ${date}.`);
    return;
  }

  log(`Syncing ${date} to ${cloudUrl} …`);
  try {
    const existingRes = await fetch(`${cloudUrl}/api/seed?date=${date}`, {
      headers: { authorization: `Bearer ${token}` }
    });
    // Without the cloud copy to merge into, pushing would replace the real record with
    // this run's (often seed-based) local one — so a failed read stops the sync.
    if (!existingRes.ok) throw new Error(`Reading the cloud copy failed: ${existingRes.status} — not pushing.`);
    if (!/json/i.test(existingRes.headers.get('content-type') ?? '')) {
      throw new Error(`${cloudUrl} answered with a web page, not the API — check CLOUD_API_URL. Not pushing.`);
    }
    const existingJson = await existingRes.json();
    const dataWithPreviews = await attachReportPreviews(localData, ATTACH_DIR, log);
    const dataToPush = mergeReportData(existingJson?.saved, dataWithPreviews);

    const pushRes = await fetch(`${cloudUrl}/api/data`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ date, data: dataToPush })
    });
    if (!pushRes.ok) throw new Error(`Push failed: ${pushRes.status}`);
    log(`Cloud sync done for ${date}.`);
  } catch (err) {
    log(`Cloud sync ERROR: ${err.message}`);
    // The dashboard never saw this run's data, so the run did not work.
    process.exitCode = 1;
  }
}

function filled(value) {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

function mergeKpiRows(existingRows = [], incomingRows = []) {
  const byId = new Map(existingRows.map((row) => [row.id, row]));
  for (const row of incomingRows) {
    const previous = byId.get(row.id) ?? {};
    byId.set(row.id, {
      ...previous,
      ...row,
      actual: filled(row.actual) ? row.actual : previous.actual,
      mtd: filled(row.mtd) ? row.mtd : previous.mtd,
      ytd: filled(row.ytd) ? row.ytd : previous.ytd
    });
  }
  return [...byId.values()];
}

function mergePnlRows(existingRows = [], incomingRows = []) {
  const byUnit = new Map((existingRows ?? []).map((row) => [row.unit, row]));
  for (const row of (incomingRows ?? [])) {
    const previous = byUnit.get(row.unit) ?? {};
    byUnit.set(row.unit, {
      ...previous,
      ...row,
      revenueToday: filled(row.revenueToday) ? row.revenueToday : previous.revenueToday,
      purchasesToday: filled(row.purchasesToday) ? row.purchasesToday : previous.purchasesToday,
      fixedCost: filled(previous.fixedCost) ? previous.fixedCost : row.fixedCost
    });
  }
  return [...byUnit.values()];
}

// True when a value carries real data rather than the seed's blanks ("" / [] / {} and
// row identifiers alone).
const IDENTITY_KEYS = new Set(['unit', 'account', 'sku', 'id', 'name', 'section', 'direction', 'target']);
function hasData(value) {
  if (Array.isArray(value)) return value.some(hasData);
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, nested]) => !IDENTITY_KEYS.has(key) && hasData(nested));
  }
  return filled(value);
}

// Never pushed from a run: global config the server owns.
const SERVER_OWNED_KEYS = ['fixedCosts', 'workbook'];

function mergeReportData(existingData = {}, localData = {}) {
  existingData ??= {};
  localData ??= {};

  const merged = {
    ...existingData,
    ...localData,
    importSource: {
      ...(existingData.importSource ?? {}),
      ...(localData.importSource ?? {})
    },
    settlement: {
      ...(existingData.settlement ?? {}),
      ...(localData.settlement ?? {})
    }
  };

  // A container starts every deploy with an empty disk, so a run's local record for an
  // older date is often the seed plus one sheet's values. Its untouched keys are blank
  // template values (bankPosition rows of "", banquetToday []) and must not replace the
  // real record: a key or settlement entry from the run only wins when it has data.
  // (Before this, the first sync after a deploy blanked ~45 days of bank positions.)
  for (const key of Object.keys(localData)) {
    if (key === 'importSource' || key === 'settlement') continue;
    if (!hasData(localData[key]) && hasData(existingData[key])) merged[key] = existingData[key];
  }
  for (const key of Object.keys(localData.settlement ?? {})) {
    if (!hasData(localData.settlement[key]) && hasData(existingData.settlement?.[key])) {
      merged.settlement[key] = existingData.settlement[key];
    }
  }
  for (const key of SERVER_OWNED_KEYS) {
    if (existingData[key] !== undefined) merged[key] = existingData[key];
  }

  for (const key of ['hotels', 'rabbits', 'cpDelivery', 'mickys', 'purosoul']) {
    merged[key] = mergeKpiRows(existingData[key], localData[key]);
  }

  // Merge FnB KPI rows by id so Pablo/Dali actuals are never overwritten with seed blanks.
  merged.fnb = {};
  for (const outlet of ['Pablo', 'Dali']) {
    merged.fnb[outlet] = mergeKpiRows(existingData.fnb?.[outlet], localData.fnb?.[outlet]);
  }

  // Merge P&L rows by unit so manually-entered revenue/purchases survive a re-import.
  merged.pnl = mergePnlRows(existingData.pnl, localData.pnl);

  return merged;
}

// ── Mailbox scan (Report Arrivals) ──────────────────────────────────────────────
// `node fetchEmailReport.js --scan-mailbox=YYYY-MM-DD` lists the inbox mails each
// handler would file under that business date, plus that day's mails no handler
// recognises. Headers and attachment names only — nothing is downloaded or imported.
// A mail is dated the way the first run to see it would (run date = its IST send
// date − 1) with the handlers' own rules; an undated HCP bundle gets the sent − 1
// fallback, since its content check needs the attachment itself.
const SCAN_WINDOW_DAYS = 8;

function attachmentsFromStructure(node, out = []) {
  if (!node) return out;
  const filename = node.dispositionParameters?.filename || node.parameters?.name;
  if (filename) out.push({ filename, contentType: node.type, size: node.size });
  for (const child of node.childNodes ?? []) attachmentsFromStructure(child, out);
  return out;
}

// Just enough of mailparser's shape for the handlers' matches/businessDate rules.
function headerOnlyMessage(msg) {
  const from = msg.envelope?.from ?? [];
  return {
    subject: msg.envelope?.subject ?? '',
    date: msg.envelope?.date ? new Date(msg.envelope.date) : null,
    from: {
      text: from.map((addr) => (addr.name ? `${addr.name} <${addr.address}>` : addr.address)).join(', '),
      value: from.map((addr) => ({ name: addr.name, address: addr.address }))
    },
    attachments: attachmentsFromStructure(msg.bodyStructure)
  };
}

async function scanMailbox(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) throw new Error(`Bad scan date "${date}"`);
  const result = {
    date,
    checkedAt: new Date().toISOString(),
    handlerKeys: [...new Set(HANDLERS.map((handler) => handler.importSourceKey).filter(Boolean))],
    mails: [],
    unrecognised: []
  };
  if (!EMAIL_PASS) return { ...result, error: 'REPORT_EMAIL_PASSWORD is not set' };

  const client = new ImapFlow({ host: IMAP_HOST, port: IMAP_PORT, secure: IMAP_SECURE, auth: { user: EMAIL_USER, pass: EMAIL_PASS }, logger: false });
  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      const seqs = await client.search({
        since: new Date(`${date}T00:00:00+05:30`),
        before: new Date(`${addDaysIso(date, SCAN_WINDOW_DAYS + 1)}T00:00:00+05:30`)
      });
      if (!seqs.length) return result;
      for await (const msg of client.fetch(seqs, { envelope: true, bodyStructure: true })) {
        const parsed = headerOnlyMessage(msg);
        const sentIst = emailIstDate(parsed);
        if (!sentIst) continue;
        const runDate = addDaysIso(sentIst, -1);
        const summary = {
          subject: parsed.subject,
          from: parsed.from.value[0]?.address ?? '',
          sentAt: parsed.date.toISOString(),
          files: parsed.attachments.map((att) => att.filename)
        };
        const primary = HANDLERS.find((handler) => handler.matches(parsed.subject, parsed));
        if (!primary) {
          if (runDate === date) result.unrecognised.push(summary);
          continue;
        }
        const handlers = [primary, ...HANDLERS.filter((h) => h !== primary && h.bundled && h.matches(parsed.subject, parsed))];
        for (const handler of handlers) {
          const target = handler.businessDate
            ? ((await handler.businessDate(parsed, runDate)) ?? runDate)
            : runDateOrSentAnchor(parsed, runDate);
          if (target === date) result.mails.push({ ...summary, handler: handler.name, importSourceKey: handler.importSourceKey });
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout();
  }
  return result;
}

const scanArg = process.argv.find((arg) => arg.startsWith('--scan-mailbox='));
const main = scanArg
  ? async () => console.log(`MAILBOX_SCAN ${JSON.stringify(await scanMailbox(scanArg.slice('--scan-mailbox='.length)))}`)
  : run;

main()
  .catch((err) => {
    log(`FATAL: ${err.message}`);
    if (err.response) log(`Server: ${err.response}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDailyStore();
  });
