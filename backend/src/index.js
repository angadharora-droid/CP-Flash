import 'dotenv/config';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import cors from 'cors';
import express from 'express';
import { MongoClient } from 'mongodb';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { readAttachmentPreview } from './attachmentPreview.js';
import { buildSeedData } from './excel.js';
import { collectFlags } from './flags.js';
import { createDailyFlashPdf } from './reportPdf.js';
import { buildSourceStatus, mailboxBySource } from './sources.js';
import { canonicalizeOccupancyMix, canonicalMixName, canonicalUnit, mergeSeedKpiRows, normalizeFnbKpiRows, normalizeHotelKpiRows, normalizeRabbitCategoryBreakdown, settlementModes, UNITS } from './schema.js';
import { encryptJson, decryptJson, isEncryptionEnabled } from './crypto.js';
import { readDailyJson, writeDailyJson, readGenericJson, writeGenericJson } from './dailyStore.js';
import { readAopTargets, writeAopTargets, applyDailyTargetOverrides, collectKpiCatalog } from './aopTargets.js';
import { readFixedCosts, writeFixedCosts, applyFixedCostOverrides, effectiveFixedCosts } from './fixedCosts.js';
import { verifySsoToken, directoryGuard } from './ssoClient.js';
import { loadPinVerifier } from './accessPin.js';

const app = express();
const port = process.env.PORT || 4000;
const dataDir = path.resolve(process.cwd(), 'data');
const attachmentsDir = path.resolve(__dirname, '..', 'data', 'attachments');
const tokenSecret = process.env.JWT_SECRET || process.env.DAILYFLASH_PIN || 'change-me';
const isProd = process.env.NODE_ENV === 'production';
if (isProd) {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'change-me' || process.env.JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET must be set to a strong random value (>= 32 chars) in production.');
  }
  if (!process.env.ENCRYPTION_KEY) {
    throw new Error('ENCRYPTION_KEY must be set in production. Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"');
  }
}
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const emailImportScript = path.join(__dirname, 'fetchEmailReport.js');
const backendDir = path.resolve(__dirname, '..');
const LOGIN_LOCKOUT_FILE = path.join(dataDir, 'auth-lockout.json');
const MAX_FAILED_LOGIN_ATTEMPTS = 3;
const LOGIN_LOCKOUT_MS = 5 * 60 * 60 * 1000;
let loginLockoutState = null;
let emailImportJob = {
  running: false,
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  error: '',
  output: '',
  force: false
};

// MongoDB — used when MONGODB_URI is set; falls back to local JSON files otherwise.
// _mongoConnecting deduplicates concurrent connection attempts so only one
// MongoClient is ever created. _mongoFailed caches permanent failure so
// subsequent calls return null immediately without re-attempting.
let _mongoDb = null;
let _mongoFailed = false;
let _mongoConnecting = null;
let _mongoIndexesReady = null;
async function getDb() {
  if (!process.env.MONGODB_URI) return null;
  if (_mongoDb) return _mongoDb;
  if (_mongoFailed) return null;
  if (_mongoConnecting) return _mongoConnecting;
  _mongoConnecting = (async () => {
    try {
      const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
      await client.connect();
      _mongoDb = client.db('dailyflash');
      _mongoIndexesReady ??= _mongoDb.collection('reports')
        .createIndex({ date: 1 }, { background: true })
        .catch((err) => console.error('[mongo] Unable to ensure reports.date index:', err.message));
      return _mongoDb;
    } catch (err) {
      console.error('MongoDB connection failed, falling back to JSON files:', err.message);
      _mongoFailed = true;
      return null;
    } finally {
      _mongoConnecting = null;
    }
  })();
  return _mongoConnecting;
}

// Wrap async route handlers so Express 4 catches thrown errors.
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Allow the PDF to be embedded in an iframe on the frontend — skip X-Frame-Options for that route.
  if (req.path !== '/api/report.pdf') {
    res.setHeader('X-Frame-Options', 'DENY');
  }
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  if (isProd) {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  }
  next();
});

// The dashboard is also served by this service (single Docker deploy), so a request
// from the API's own host is always allowed; ALLOWED_ORIGINS covers separately hosted
// frontends such as the old Vercel one.
function isSameHost(req, origin) {
  try {
    const host = new URL(origin).host;
    return host === req.get('host') || host === req.get('x-forwarded-host');
  } catch {
    return false;
  }
}

app.use(cors((req, callback) => {
  const origin = req.get('origin');
  const allowed = !origin
    || isSameHost(req, origin)
    || (!isProd && !allowedOrigins.length)
    || allowedOrigins.includes(origin);
  if (!allowed) return callback(new Error(`Origin ${origin} not allowed by CORS`));
  return callback(null, { origin: true, credentials: false });
}));
app.use(express.json({ limit: '10mb' }));

const loginAttemptsByIp = new Map();
const LOGIN_IP_WINDOW_MS = 60_000;
const LOGIN_IP_MAX = 10;
function loginIpRateLimit(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  // Drop expired windows so the map can't grow without bound.
  if (loginAttemptsByIp.size > 1000) {
    for (const [key, value] of loginAttemptsByIp) {
      if (now > value.resetAt) loginAttemptsByIp.delete(key);
    }
  }
  const entry = loginAttemptsByIp.get(ip) ?? { count: 0, resetAt: now + LOGIN_IP_WINDOW_MS };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + LOGIN_IP_WINDOW_MS;
  }
  entry.count += 1;
  loginAttemptsByIp.set(ip, entry);
  if (entry.count > LOGIN_IP_MAX) {
    res.status(429).json({ error: 'Too many requests from this IP. Try again in a minute.' });
    return;
  }
  next();
}

function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function auditLog(event, details) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), audit: event, ...details }));
}

app.set('trust proxy', 1);

// Stateless signed tokens — survive server restarts.
function createSession() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + 12 * 60 * 60 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', tokenSecret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function isValidSession(token) {
  if (!token || typeof token !== 'string') return false;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', tokenSecret).update(payload).digest('base64url');
  if (sig !== expected) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return Date.now() < exp;
  } catch {
    return false;
  }
}

function authToken(req) {
  const header = req.get('authorization') || '';
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  return String(req.query.token ?? '');
}

// Env for an import run this server spawns. The run pushes its results back through the
// API so this server's cache sees them: to CLOUD_API_URL when set (on a PC that is the
// cloud service), otherwise to this same server over loopback — so the hosted service
// needs no public URL of its own. The session token spares it a PIN login.
function importRunEnv(extra = {}) {
  return {
    ...process.env,
    CLOUD_API_URL: String(process.env.CLOUD_API_URL || '').replace(/\/+$/, '') || `http://127.0.0.1:${port}`,
    DAILYFLASH_SYNC_TOKEN: createSession(),
    ...extra
  };
}

function appendEmailImportOutput(chunk) {
  const text = String(chunk ?? '');
  emailImportJob.output = `${emailImportJob.output}${text}`.slice(-12000);
}

// Every import run — the Refresh button's and the scheduler's — starts here, one at a
// time. They used to be tracked apart, so a click during a scheduled run opened a
// second mail-server login (which the server resets) and raced on the same daily files.
// A run past the limit is stopped so a hung mail connection can't hold "Fetching…" forever.
const IMPORT_TIME_LIMIT_MS = 10 * 60 * 1000;

function lastErrorLine(output) {
  const line = output.split('\n').reverse().find((text) => /ERROR|FATAL/.test(text)) ?? '';
  return line.replace(/^\[[^\]]*\]\s*/, '').trim();
}

function startEmailImport({ force, trigger }) {
  if (emailImportJob.running) return false;
  const job = {
    running: true,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    error: '',
    output: '',
    force
  };
  emailImportJob = job;
  console.log(`[${job.startedAt}] Running ${trigger} import…`);

  const child = spawn(process.execPath, [emailImportScript], {
    cwd: backendDir,
    env: importRunEnv({
      ...(force ? { FORCE_IMPORT: 'true' } : {}),
      // Strip MONGODB_URI so importers write to fast local JSON files instead of doing
      // high-latency remote MongoDB round-trips per handler (~25s each). syncToCloud at
      // the end merges cloud data with local and pushes via the REST API.
      MONGODB_URI: ''
    }),
    windowsHide: true
  });

  // Also echo to the server log, so a button run shows up there like a scheduled one.
  const onOutput = (chunk) => {
    appendEmailImportOutput(chunk);
    process.stdout.write(chunk);
  };
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);

  const timer = setTimeout(() => {
    job.error = `Stopped after ${IMPORT_TIME_LIMIT_MS / 60000} minutes without finishing.`;
    child.kill();
  }, IMPORT_TIME_LIMIT_MS);

  const finish = (code) => {
    if (!job.running) return;
    clearTimeout(timer);
    job.running = false;
    job.finishedAt = new Date().toISOString();
    job.exitCode = code;
    if (code !== 0 && !job.error) job.error = lastErrorLine(job.output) || `Import failed (exit ${code}).`;
    invalidateReportCaches();
    console.log(`[${job.finishedAt}] Import finished (exit ${code})${job.error ? ` — ${job.error}` : ''}`);
  };
  child.on('error', (err) => {
    job.error = err.message;
    appendEmailImportOutput(`\n${err.message}\n`);
    finish(1);
  });
  child.on('exit', (code) => finish(code ?? 1));
  return true;
}

function emailImportStatus() {
  return {
    running: emailImportJob.running,
    startedAt: emailImportJob.startedAt,
    finishedAt: emailImportJob.finishedAt,
    exitCode: emailImportJob.exitCode,
    error: emailImportJob.error,
    output: emailImportJob.output,
    force: Boolean(emailImportJob.force)
  };
}

async function ensureDataDir() {
  await fs.mkdir(dataDir, { recursive: true });
}

async function readLoginLockoutState() {
  if (loginLockoutState) return loginLockoutState;
  const fallback = { failedAttempts: 0, lockedUntil: null };
  const db = await getDb();
  if (db) {
    const doc = await db.collection('authLockouts').findOne({ _id: 'pin' });
    const decoded = doc?.payloadEnc ? decryptJson(doc.payloadEnc) : doc;
    loginLockoutState = {
      failedAttempts: Number(decoded?.failedAttempts ?? 0),
      lockedUntil: decoded?.lockedUntil ?? null
    };
    return loginLockoutState;
  }
  await ensureDataDir();
  const saved = await readGenericJson(LOGIN_LOCKOUT_FILE, null);
  if (saved) {
    loginLockoutState = {
      failedAttempts: Number(saved.failedAttempts ?? 0),
      lockedUntil: saved.lockedUntil ?? null
    };
  } else {
    loginLockoutState = fallback;
  }
  return loginLockoutState;
}

async function writeLoginLockoutState(state) {
  loginLockoutState = {
    failedAttempts: Number(state.failedAttempts ?? 0),
    lockedUntil: state.lockedUntil ?? null
  };
  const db = await getDb();
  if (db) {
    await db.collection('authLockouts').updateOne(
      { _id: 'pin' },
      { $set: { payloadEnc: encryptJson(loginLockoutState) }, $unset: { failedAttempts: '', lockedUntil: '' } },
      { upsert: true }
    );
    return;
  }
  await ensureDataDir();
  await writeGenericJson(LOGIN_LOCKOUT_FILE, loginLockoutState);
}

function isLoginLocked(state) {
  return state.lockedUntil && Date.now() < new Date(state.lockedUntil).getTime();
}

function sendLoginLockout(res, lockedUntil) {
  res.status(423).json({
    error: 'Too many unsuccessful attempts. Desktop access is blocked for 5 hours.',
    lockedUntil
  });
}

function dateKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function parseIsoDate(date) {
  return new Date(`${date}T00:00:00.000Z`);
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function addDays(date, days) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function weekRangeForDate(date) {
  const parsed = parseIsoDate(date);
  const day = parsed.getUTCDay();
  const mondayOffset = day === 0 ? -6 : 1 - day;
  const start = addDays(parsed, mondayOffset);
  const end = addDays(start, 6);
  return { start: isoDate(start), end: isoDate(end) };
}

function weekRangeFromStart(weekStart) {
  const start = parseIsoDate(weekStart);
  const end = addDays(start, 6);
  return { start: isoDate(start), end: isoDate(end) };
}

function calendarDatesInRange(startDate, endDate) {
  const dates = [];
  let cursor = parseIsoDate(startDate);
  const end = parseIsoDate(endDate);
  while (cursor <= end) {
    dates.push(isoDate(cursor));
    cursor = addDays(cursor, 1);
  }
  return dates;
}

const CUMULATIVE_KPI_PATTERN = /\b(mtd|ytd|month to date|year to date)\b/i;

function isCumulativeKpiName(name) {
  return CUMULATIVE_KPI_PATTERN.test(String(name ?? ''));
}

const PNL_VALUE_KEYS = ['revenueToday', 'purchasesToday', 'mtdNetProfit', 'ytdNetProfit', 'fixedCost'];

function hasEnteredPnlValues(row) {
  return PNL_VALUE_KEYS.some((key) => String(row?.[key] ?? '').trim() !== '');
}

function numberValue(value) {
  const parsed = Number(String(value ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function firstKpiValue(rows = [], unit, names = []) {
  const match = rows.find((row) => canonicalUnit(row.unit) === unit && names.some((name) => row.name === name));
  return match?.actual;
}

function sumKpiValues(rows = [], unit, names = []) {
  const total = rows
    .filter((row) => canonicalUnit(row.unit) === unit && names.some((name) => row.name === name))
    .reduce((sum, row) => sum + numberValue(row.actual), 0);
  return total ? String(Math.round(total * 100) / 100) : '';
}

function derivePnlRows(data) {
  const revenueByUnit = {
    'CP Nagpur': () => sumKpiValues(data.hotels, 'CP Nagpur', ['Room Revenue', 'Meeting Point Revenue', 'Freakk Revenue', 'Bougainvillea Revenue', 'High Steaks Revenue', 'In-Room Dining Revenue', 'Revenue Today']),
    'CP NM': () => sumKpiValues(data.hotels, 'CP NM', ['Room Revenue', 'Meeting Point Revenue', 'Freakk Revenue', 'Bougainvillea Revenue', 'High Steaks Revenue', 'In-Room Dining Revenue', 'Revenue Today']),
    // Rooms + Bougainvillea (the restaurant) + any other F&B line + banquets (the
    // importer writes the night audit's total directly; this is the fallback).
    // Services Revenue is the StayLink-era row, kept for days that PMS filed.
    'CP Amravati': () => sumKpiValues(data.hotels, 'CP Amravati', ['Room Revenue', 'Bougainvillea Revenue', 'Continental Plan Revenue', 'Modified American Plan Revenue', 'Services Revenue', 'Revenue Today']),
    Pablo: () => firstKpiValue(data.fnb?.Pablo, 'Pablo', ['Gross Sales']),
    Dali: () => firstKpiValue(data.fnb?.Dali, 'Dali', ['Gross Sales']),
    Rabbit: () => firstKpiValue(data.rabbits, 'Rabbit', ['Total Revenue']),
    'CP Delivery': () => firstKpiValue(data.cpDelivery, 'CP Delivery', ['Total Revenue']),
    "Micky's": () => firstKpiValue(data.mickys, "Micky's", ['Order Revenue Today']),
    Purosoul: () => firstKpiValue(data.purosoul, 'Purosoul', ['Total Revenue Today'])
  };
  const purchasesByUnit = {
    Pablo: () => firstKpiValue(data.fnb?.Pablo, 'Pablo', ['Total Purchase']),
    Dali: () => firstKpiValue(data.fnb?.Dali, 'Dali', ['Total Purchase']),
    Rabbit: () => firstKpiValue(data.rabbits, 'Rabbit', ['Purchase/RM Cost Today']),
    Purosoul: () => firstKpiValue(data.purosoul, 'Purosoul', ['RM Cost Today'])
  };
  return (data.pnl ?? []).map((row) => {
    const revenueToday = String(row.revenueToday ?? '').trim() || revenueByUnit[row.unit]?.() || '';
    const purchasesToday = String(row.purchasesToday ?? '').trim() || purchasesByUnit[row.unit]?.() || '';
    return { ...row, revenueToday, purchasesToday };
  });
}

function mergePnlRows(seedRows = [], savedRows = []) {
  const savedByUnit = new Map(savedRows.map((row) => [canonicalUnit(row.unit), row]));
  return seedRows.map((seedRow) => {
    const savedRow = savedByUnit.get(seedRow.unit);
    if (!savedRow) return seedRow;
    if (hasEnteredPnlValues(savedRow)) return { ...seedRow, ...savedRow, unit: seedRow.unit };
    return seedRow;
  });
}

function mergeDailyData(seed, saved) {
  if (!saved) return seed;
  const merged = {
    ...seed,
    ...saved,
    // Stored mixes may predate the shared donut vocabulary — normalize on read.
    ...(saved.occupancyMix ? { occupancyMix: canonicalizeOccupancyMix(saved.occupancyMix) } : {}),
    hotels: mergeSeedKpiRows(seed.hotels, normalizeHotelKpiRows(saved.hotels)),
    rabbits: mergeSeedKpiRows(seed.rabbits, saved.rabbits),
    cpDelivery: mergeSeedKpiRows(seed.cpDelivery, saved.cpDelivery),
    fnb: {
      ...(saved.fnb ?? {}),
      Pablo: mergeSeedKpiRows(seed.fnb?.Pablo, normalizeFnbKpiRows(saved.fnb?.Pablo)),
      Dali: mergeSeedKpiRows(seed.fnb?.Dali, normalizeFnbKpiRows(saved.fnb?.Dali))
    },
    pnl: mergePnlRows(seed.pnl, saved.pnl)
  };
  return normalizeRabbitCategoryBreakdown({ ...merged, pnl: derivePnlRows(merged) });
}

let cachedAopTargets = null;
async function getAopTargets() {
  if (cachedAopTargets) return cachedAopTargets;
  cachedAopTargets = await readAopTargets(getDb);
  return cachedAopTargets;
}
function invalidateAopTargetsCache() {
  cachedAopTargets = null;
}

let cachedFixedCosts = null;
async function getFixedCosts() {
  if (cachedFixedCosts) return cachedFixedCosts;
  cachedFixedCosts = await readFixedCosts(getDb);
  return cachedFixedCosts;
}
function invalidateFixedCostsCache() {
  cachedFixedCosts = null;
}

const pnlPeriodCache = new Map();
const pnlPeriodInflight = new Map();
const pnlWeekCache = new Map();
const pnlWeekInflight = new Map();
const dailyDataCache = new Map();
const listDailyDatesCache = new Map();
let reportCacheRevision = 0;
function invalidatePnlPeriodCache(date) {
  reportCacheRevision += 1;
  for (const key of pnlPeriodCache.keys()) {
    if (!date || key === date || key.startsWith(date.slice(0, 7)) || key.startsWith(date.slice(0, 4))) {
      pnlPeriodCache.delete(key);
    }
  }
  if (date) {
    pnlWeekCache.delete(date);
  } else {
    pnlWeekCache.clear();
  }
}

function decodeDailyDoc(doc) {
  if (!doc) return null;
  if (doc.payloadEnc) return decryptJson(doc.payloadEnc);
  return doc.data ?? null;
}

function cacheDailyData(date, data) {
  dailyDataCache.set(date, data ?? null);
  return data ?? null;
}

function invalidateDailyCaches(date) {
  if (date) dailyDataCache.delete(date);
  else dailyDataCache.clear();
  listDailyDatesCache.clear();
}

function invalidateReportCaches(date) {
  invalidateDailyCaches(date);
  if (date) invalidatePnlPeriodCache(date);
  else pnlPeriodCache.clear();
}

async function readDailyData(date = dateKey()) {
  if (dailyDataCache.has(date)) return dailyDataCache.get(date);
  const db = await getDb();
  if (db) {
    const doc = await db.collection('reports').findOne({ date });
    return cacheDailyData(date, decodeDailyDoc(doc));
  }
  return cacheDailyData(date, await readDailyJson(date));
}

async function readDailyDataMany(dates) {
  const uniqueDates = [...new Set(dates)].sort();
  const missingDates = uniqueDates.filter((date) => !dailyDataCache.has(date));

  if (missingDates.length) {
    const db = await getDb();
    if (db) {
      const docs = await db.collection('reports')
        .find({ date: { $in: missingDates } })
        .toArray();
      const docsByDate = new Map(docs.map((doc) => [doc.date, doc]));
      for (const date of missingDates) {
        cacheDailyData(date, decodeDailyDoc(docsByDate.get(date)));
      }
    } else {
      await Promise.all(missingDates.map(async (date) => {
        cacheDailyData(date, await readDailyJson(date));
      }));
    }
  }

  return uniqueDates.map((date) => [date, dailyDataCache.get(date) ?? null]);
}

async function writeDailyData(date, payload) {
  const record = { ...payload, date, savedAt: new Date().toISOString() };
  const db = await getDb();
  if (db) {
    await db.collection('reports').updateOne(
      { date },
      { $set: { date, payloadEnc: encryptJson(record) }, $unset: { data: '' } },
      { upsert: true }
    );
    cacheDailyData(date, record);
    invalidatePnlPeriodCache(date);
    listDailyDatesCache.clear();
    return;
  }
  await writeDailyJson(date, payload);
  cacheDailyData(date, record);
  invalidatePnlPeriodCache(date);
  listDailyDatesCache.clear();
}

async function listDailyDates(prefix) {
  if (listDailyDatesCache.has(prefix)) return listDailyDatesCache.get(prefix);
  const db = await getDb();
  if (db) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const docs = await db.collection('reports')
      .find({ date: { $regex: `^${escaped}` } }, { projection: { date: 1 } })
      .toArray();
    const dates = docs.map((doc) => doc.date).filter(Boolean).sort();
    listDailyDatesCache.set(prefix, dates);
    return dates;
  }
  try {
    const entries = await fs.readdir(dataDir);
    const dates = entries
      .filter((name) => name.endsWith('.json') && name.startsWith(prefix))
      .map((name) => name.slice(0, -5))
      .sort();
    listDailyDatesCache.set(prefix, dates);
    return dates;
  } catch (err) {
    if (err.code === 'ENOENT') {
      listDailyDatesCache.set(prefix, []);
      return [];
    }
    throw err;
  }
}

async function listDailyDatesInRange(startDate, endDate) {
  const prefixes = new Set();
  let cursor = parseIsoDate(startDate);
  const end = parseIsoDate(endDate);
  while (cursor <= end) {
    prefixes.add(isoDate(cursor).slice(0, 7));
    cursor = addDays(cursor, 1);
  }
  const groupedDates = await Promise.all(Array.from(prefixes, (prefix) => listDailyDates(prefix)));
  return groupedDates
    .flat()
    .filter((dailyDate) => dailyDate >= startDate && dailyDate <= endDate)
    .sort();
}

function collectKpiRows(data) {
  return [
    ...(data.hotels ?? []),
    ...(data.fnb?.Pablo ?? []),
    ...(data.fnb?.Dali ?? []),
    ...(data.rabbits ?? []),
    ...(data.cpDelivery ?? []),
    ...(data.mickys ?? []),
    ...(data.purosoul ?? []),
    ...(data.purosoulSku ?? [])
  ];
}

function getKpiAggregationMode(name) {
  const label = String(name ?? '').toLowerCase();
  if (isCumulativeKpiName(label)) return 'latest';
  // Point-in-time balances (Micky's Day End Report) — a week of them must not sum.
  if (label.includes('receivable') || label.includes('closing stock')) return 'latest';
  if (
    label.includes('%')
    || label.includes('avg')
    || label.includes('occupancy')
    || label.includes('arr')
    || label.includes('revpar')
    || label.includes('aov')
    || label.includes('apc')
    || label.includes('rate')
    || label.includes('turnover')
    || label.includes('margin')
    || label.includes('covers/day')
  ) {
    return 'avg';
  }
  return 'sum';
}

function formatKpiAggregate(value) {
  return String(Math.round(value * 100) / 100);
}

// Fills each KPI row's empty `mtd` with the computed month-to-date aggregate
// (sum/avg/latest by KPI name, from aggregatePeriodForDates). A row.mtd already
// set by a mail importer (night audit, CP NM flash, Tally, cost sheets…) is
// authoritative and never overwritten — mirrors the dashboard's client-side
// applyPeriodToData so the PDF shows the same MTD column.
function applyMtdToData(data, period) {
  const mtdSums = period?.kpis?.mtd;
  if (!mtdSums) return data;
  const fillRows = (rows) => {
    if (!Array.isArray(rows)) return rows;
    return rows.map((row) => {
      if (!row?.id || String(row.mtd ?? '').trim() !== '' || mtdSums[row.id] === undefined) return row;
      return { ...row, mtd: formatKpiAggregate(mtdSums[row.id]) };
    });
  };
  return {
    ...data,
    hotels: fillRows(data.hotels),
    rabbits: fillRows(data.rabbits),
    cpDelivery: fillRows(data.cpDelivery),
    mickys: fillRows(data.mickys),
    purosoul: fillRows(data.purosoul),
    purosoulSku: fillRows(data.purosoulSku),
    fnb: {
      ...(data.fnb ?? {}),
      Pablo: fillRows(data.fnb?.Pablo),
      Dali: fillRows(data.fnb?.Dali)
    }
  };
}

// mergeDailyData is deterministic for a given raw record (the seed template is
// static content), so memoize per raw object. The WeakMap keys on the exact
// object held in dailyDataCache — when a date is re-written or invalidated a new
// raw object replaces it and the memo naturally misses. This avoids re-running
// the full seed merge for every date on every week/MTD/YTD aggregation pass.
const mergedDailyDataCache = new WeakMap();
function mergeDailyDataCached(seedTemplate, raw) {
  if (!raw || typeof raw !== 'object') return mergeDailyData(seedTemplate, raw);
  let merged = mergedDailyDataCache.get(raw);
  if (!merged) {
    merged = mergeDailyData(seedTemplate, raw);
    mergedDailyDataCache.set(raw, merged);
  }
  return merged;
}

async function getRawByDate(dates, rawByDate = null) {
  if (!rawByDate) return readDailyDataMany(dates);
  const rawMap = rawByDate instanceof Map ? rawByDate : new Map(rawByDate);
  return [...new Set(dates)].sort().map((date) => [date, rawMap.get(date) ?? null]);
}

async function aggregatePeriodForDates(dates, rawByDate = null) {
  const seedTemplate = buildSeedData();
  const fcOverrides = await getFixedCosts();
  // Effective fixed cost = global override when set, else the built-in default.
  const fixedCostByUnit = effectiveFixedCosts(fcOverrides);
  const pnlByUnit = Object.fromEntries(
    UNITS.map((unit) => [unit, {
      revenue: 0,
      purchases: 0,
      gp: 0,
      netProfit: 0,
      days: 0,
      fixedCost: fixedCostByUnit[unit] ?? 0
    }])
  );
  const kpiTotals = Object.create(null);
  const kpiModes = Object.create(null);

  const sortedDates = [...dates].sort();
  const periodRawByDate = await getRawByDate(sortedDates, rawByDate);
  for (const [date, raw] of periodRawByDate) {
    if (!raw) continue;
    const merged = mergeDailyDataCached(seedTemplate, raw);

    for (const row of derivePnlRows(merged)) {
      const entry = pnlByUnit[row.unit];
      if (!entry) continue;
      const revenue = numberValue(row.revenueToday);
      const purchases = numberValue(row.purchasesToday);
      // Global override is authoritative; otherwise fall back to the per-date
      // saved value, then the default carried on entry.fixedCost.
      const fixed = fcOverrides[row.unit] != null
        ? fcOverrides[row.unit]
        : (numberValue(row.fixedCost) || entry.fixedCost);
      entry.revenue += revenue;
      entry.purchases += purchases;
      entry.gp += revenue - purchases;
      entry.netProfit += revenue - purchases - fixed;
      entry.days += 1;
    }

    for (const kpi of collectKpiRows(merged)) {
      if (!kpi?.id) continue;
      const actual = String(kpi.actual ?? '').trim();
      if (actual === '') continue;
      const aggregate = kpiTotals[kpi.id] ??= {
        mode: getKpiAggregationMode(kpi.name),
        sum: 0,
        count: 0,
        latest: 0,
        latestDate: ''
      };
      kpiModes[kpi.id] = aggregate.mode;
      const value = numberValue(actual);
      if (aggregate.mode === 'latest') {
        if (date >= aggregate.latestDate) {
          aggregate.latest = value;
          aggregate.latestDate = date;
        }
      } else {
        aggregate.sum += value;
        aggregate.count += 1;
      }
    }
  }

  const kpiSums = Object.fromEntries(
    Object.entries(kpiTotals).map(([id, aggregate]) => {
      if (aggregate.mode === 'latest') return [id, aggregate.latest];
      if (aggregate.mode === 'avg') return [id, aggregate.count ? aggregate.sum / aggregate.count : 0];
      return [id, aggregate.sum];
    })
  );

  return { pnl: pnlByUnit, kpis: kpiSums, kpiModes };
}

async function aggregateYtdFromMonthlyMtd(dates, rawByDate = null) {
  const datesByMonth = new Map();
  for (const date of dates) {
    const month = date.slice(0, 7);
    datesByMonth.set(month, [...(datesByMonth.get(month) ?? []), date]);
  }
  const monthlyAggregates = await Promise.all(
    Array.from(datesByMonth.values(), (monthDates) => aggregatePeriodForDates(monthDates, rawByDate))
  );

  const fixedCostByUnit = effectiveFixedCosts(await getFixedCosts());
  const pnlByUnit = Object.fromEntries(
    UNITS.map((unit) => [unit, {
      revenue: 0,
      purchases: 0,
      gp: 0,
      netProfit: 0,
      days: 0,
      fixedCost: fixedCostByUnit[unit] ?? 0
    }])
  );
  const kpiTotals = Object.create(null);

  for (const monthAggregate of monthlyAggregates) {
    for (const [unit, monthPnl] of Object.entries(monthAggregate.pnl)) {
      const entry = pnlByUnit[unit];
      if (!entry) continue;
      entry.revenue += monthPnl.revenue;
      entry.purchases += monthPnl.purchases;
      entry.gp += monthPnl.gp;
      entry.netProfit += monthPnl.netProfit;
      entry.days += monthPnl.days;
    }

    for (const [id, value] of Object.entries(monthAggregate.kpis)) {
      const mode = monthAggregate.kpiModes[id] ?? 'sum';
      const aggregate = kpiTotals[id] ??= { mode, sum: 0, count: 0 };
      aggregate.sum += numberValue(value);
      aggregate.count += 1;
    }
  }

  const kpis = Object.fromEntries(
    Object.entries(kpiTotals).map(([id, aggregate]) => [
      id,
      aggregate.mode === 'avg' && aggregate.count
        ? aggregate.sum / aggregate.count
        : aggregate.sum
    ])
  );

  return { pnl: pnlByUnit, kpis };
}

async function aggregateOccupancyMixForDates(dates, rawByDate = null) {
  const periodRawByDate = await getRawByDate(dates, rawByDate);
  const byUnit = {};

  // Fallback for days with a Manager Flash import but no real Market Segment
  // Report: a rough segment-only estimate from the Flash's in-house counters.
  // CP NM has no Source of Business breakdown at all (see importCpNmMarketSegment),
  // so this never fabricates an sbo — only Market Segment, and only as an estimate
  // until the real report's numbers are available for that day.
  function mixEntryFromNotes(raw) {
    const notes = raw?.importSource?.cpNmNotes;
    if (!notes) return null;
    const get = (key) => {
      const match = new RegExp(`${key}=([^,]+)`).exec(notes);
      return match ? numberValue(match[1]) : 0;
    };
    const roomRevenue = get('roomRev');
    const segments = {
      corporate: get('corp'),
      fit: get('fit'),
      ota: get('ota'),
      group: get('grp')
    };
    const totalRooms = get('rooms') || segments.corporate + segments.fit + segments.ota + segments.group;
    if (!Object.values(segments).some(Boolean)) return null;
    // Same apportionment as importCpNmMarketSegment: the breakdown is a complete
    // view of the day's room revenue, apportioned by its own room total so the
    // entries sum to Math.round(roomRevenue), matching the Room Revenue KPI.
    const buckets = [
      ['Corporate', segments.corporate],
      ['FIT/Leisure', segments.fit],
      ['OTA (MMT/Booking.com)', segments.ota],
      ['Group Bookings', segments.group]
    ].filter(([, rooms]) => rooms > 0).map(([name, rooms]) => ({ name, rooms, pax: rooms }));
    const bucketRooms = buckets.reduce((sum, item) => sum + item.rooms, 0);
    if (!bucketRooms) return null;
    for (const item of buckets) item.revenue = Math.round((roomRevenue * item.rooms) / bucketRooms);
    buckets.sort((a, b) => b.rooms - a.rooms || b.revenue - a.revenue);
    buckets[0].revenue += Math.round(roomRevenue) - buckets.reduce((sum, item) => sum + item.revenue, 0);
    return {
      unit: 'CP NM',
      totalRooms,
      totalPax: totalRooms,
      totalRevenue: Math.round(roomRevenue),
      sbo: [],
      segment: buckets
    };
  }

  function addMix(mix) {
    if (!mix) return;
    const unit = mix.unit || 'CP Nagpur';
    const entry = byUnit[unit] ??= {
      totalRooms: 0,
      totalPax: 0,
      totalRevenue: 0,
      days: 0,
      sbo: new Map(),
      segment: new Map()
    };
    entry.totalRooms += numberValue(mix.totalRooms);
    entry.totalPax += numberValue(mix.totalPax);
    entry.totalRevenue += numberValue(mix.totalRevenue);
    entry.days += 1;

    for (const key of ['sbo', 'segment']) {
      const items = mix[key] ?? [];
      // Each breakdown is a complete view of the day's room revenue, so it must sum
      // to totalRevenue. CP NM days saved before the apportionment fix divided by a
      // cross-dimension room total and sum to only a fraction — rescale those here
      // so stored history aggregates correctly too (no-op for well-formed days).
      const dimTotal = items.reduce((sum, item) => sum + numberValue(item.revenue), 0);
      const target = numberValue(mix.totalRevenue);
      const scale = dimTotal && target ? target / dimTotal : 1;
      for (const item of items) {
        // Canonical vocabulary — merges stored history (raw IDS codes, legacy
        // CP NM labels) into the same buckets as freshly imported days.
        const name = canonicalMixName(key, item.name) || 'Unspecified';
        const bucket = entry[key].get(name) ?? { name, rooms: 0, pax: 0, revenue: 0 };
        bucket.rooms += numberValue(item.rooms);
        bucket.pax += numberValue(item.pax);
        bucket.revenue += numberValue(item.revenue) * scale;
        entry[key].set(name, bucket);
      }
    }
  }

  for (const [, raw] of periodRawByDate) {
    if (!raw) continue;
    for (const mix of Object.values(raw.occupancyMixByUnit ?? {})) {
      addMix(mix);
    }
    // Guard the same unit against double counting if it ever lands in both stores.
    if (raw.occupancyMix && !raw.occupancyMixByUnit?.[raw.occupancyMix.unit || 'CP Nagpur']) addMix(raw.occupancyMix);
    if (!raw.occupancyMixByUnit?.['CP NM']) addMix(mixEntryFromNotes(raw));
  }

  return Object.fromEntries(Object.entries(byUnit).map(([unit, entry]) => [
    unit,
    {
      totalRooms: entry.totalRooms,
      totalPax: entry.totalPax,
      totalRevenue: Math.round(entry.totalRevenue),
      days: entry.days,
      sbo: [...entry.sbo.values()].map((item) => ({ ...item, revenue: Math.round(item.revenue) })).sort((a, b) => b.rooms - a.rooms || b.revenue - a.revenue),
      segment: [...entry.segment.values()].map((item) => ({ ...item, revenue: Math.round(item.revenue) })).sort((a, b) => b.rooms - a.rooms || b.revenue - a.revenue)
    }
  ]));
}

async function aggregateSettlementForDates(dates, rawByDate = null) {
  const seedTemplate = buildSeedData();
  const periodRawByDate = await getRawByDate(dates, rawByDate);
  const matrix = Object.fromEntries(settlementModes.map((mode) => [mode, {}]));

  for (const [, raw] of periodRawByDate) {
    if (!raw) continue;
    const merged = mergeDailyDataCached(seedTemplate, raw);
    for (const mode of settlementModes) {
      const sourceRow = merged.settlement?.[mode] ?? {};
      for (const unit of UNITS) {
        const value = unit === 'Rabbit'
          ? numberValue(sourceRow.Rabbit ?? sourceRow['Rabbit' + 's'])
          : numberValue(sourceRow[unit]);
        if (!value) continue;
        matrix[mode][unit] = String(numberValue(matrix[mode][unit]) + value);
      }
    }
  }

  return matrix;
}

async function aggregatePurosoulSkuForDates(dates, rawByDate = null) {
  const periodRawByDate = await getRawByDate(dates, rawByDate);
  const bySku = new Map();

  for (const [date, raw] of periodRawByDate) {
    if (!raw) continue;
    for (const row of raw.purosoulSku ?? []) {
      const sku = String(row.sku ?? '').trim();
      if (!sku) continue;
      const entry = bySku.get(sku) ?? {
        sku,
        produced: 0,
        dispatched: 0,
        clStock: '',
        mtd: '',
        ytd: '',
        latestDate: ''
      };
      entry.produced += numberValue(row.produced);
      entry.dispatched += numberValue(row.dispatched);
      if (date >= entry.latestDate) {
        entry.clStock = row.clStock ?? '';
        entry.mtd = row.mtd ?? '';
        entry.ytd = row.ytd ?? '';
        entry.latestDate = date;
      }
      bySku.set(sku, entry);
    }
  }

  return [...bySku.values()].map(({ latestDate, ...row }) => ({
    ...row,
    produced: String(row.produced),
    dispatched: String(row.dispatched)
  }));
}

function formatAggregate(value) {
  return String(Math.round(numberValue(value) * 100) / 100);
}

function applyKpiAggregatesToActuals(data, aggregate, options = {}) {
  const weekSums = aggregate?.kpis ?? {};
  const kpiModes = aggregate?.kpiModes ?? {};
  const periodDays = Math.max(1, options.periodDays ?? 7);
  const blankMissing = options.blankMissing !== false;
  const stripCumulative = options.stripCumulative !== false;
  const weeklyOverrides = options.weeklyTargets ?? {};
  const mergeRows = (rows) => {
    if (!Array.isArray(rows)) return rows;
    const filtered = stripCumulative
      ? rows.filter((row) => !isCumulativeKpiName(row?.name))
      : rows;
    return filtered.map((row) => {
      if (!row?.id) return row;
      const hasAggregate = weekSums[row.id] !== undefined;
      const target = numberValue(row.target);
      const mode = kpiModes[row.id];
      const overrideTarget = weeklyOverrides[row.id];
      const scaledTarget = overrideTarget !== undefined
        ? String(overrideTarget)
        : target && mode === 'sum'
          ? formatAggregate(target * periodDays)
          : row.target;
      if (!hasAggregate) {
        return { ...row, actual: blankMissing ? '' : row.actual, target: scaledTarget };
      }
      return {
        ...row,
        actual: formatAggregate(weekSums[row.id]),
        target: scaledTarget
      };
    });
  };
  return {
    ...data,
    hotels: mergeRows(data.hotels).filter((row) => row.section !== 'Forecast'),
    rabbits: mergeRows(data.rabbits),
    cpDelivery: mergeRows(data.cpDelivery),
    mickys: mergeRows(data.mickys),
    purosoul: mergeRows(data.purosoul),
    purosoulSku: mergeRows(data.purosoulSku),
    fnb: {
      ...(data.fnb ?? {}),
      Pablo: mergeRows(data.fnb?.Pablo),
      Dali: mergeRows(data.fnb?.Dali)
    }
  };
}

function applyPnlAggregatesToWeeklyData(data, aggregate, options = {}) {
  const pnlByUnit = aggregate?.pnl ?? {};
  const periodDays = Math.max(1, options.periodDays ?? 7);
  return {
    ...data,
    pnl: (data.pnl ?? []).map((row) => {
      const weekRow = pnlByUnit[row.unit];
      const dailyFixed = numberValue(row.fixedCost) || (weekRow ? weekRow.fixedCost : 0);
      const weeklyFixed = dailyFixed * periodDays;
      const revenue = weekRow ? weekRow.revenue : 0;
      const purchases = weekRow ? weekRow.purchases : 0;
      return {
        ...row,
        revenueToday: formatAggregate(revenue),
        purchasesToday: formatAggregate(purchases),
        fixedCost: formatAggregate(weeklyFixed),
        mtdNetProfit: '',
        ytdNetProfit: ''
      };
    })
  };
}

async function buildWeeklyReportData(data, date, options = {}) {
  const range = options.weekStart
    ? weekRangeFromStart(options.weekStart)
    : weekRangeForDate(date);
  const { start, end } = range;
  const calendarWeekDates = calendarDatesInRange(start, end);
  const weekRawByDate = await readDailyDataMany(calendarWeekDates);
  const weekDates = weekRawByDate
    .filter(([, raw]) => raw)
    .map(([dailyDate]) => dailyDate);
  const [weeklyAggregate, weeklySettlement, weeklyPurosoulSku, weeklyOccupancyMix] = await Promise.all([
    aggregatePeriodForDates(weekDates, weekRawByDate),
    aggregateSettlementForDates(weekDates, weekRawByDate),
    aggregatePurosoulSkuForDates(weekDates, weekRawByDate),
    aggregateOccupancyMixForDates(weekDates, weekRawByDate)
  ]);
  const overrides = await getAopTargets();
  const withoutForecast = {
    ...data,
    bankPosition: [],
    hotels: (data.hotels ?? []).filter((row) => row.section !== 'Forecast')
  };
  const aggregateOptions = { periodDays: 7, weeklyTargets: overrides.weekly };
  const withKpis = applyKpiAggregatesToActuals(withoutForecast, weeklyAggregate, aggregateOptions);
  const withPnl = applyPnlAggregatesToWeeklyData(withKpis, weeklyAggregate, aggregateOptions);
  const withDashboardWeekData = {
    ...withPnl,
    settlement: weeklySettlement,
    purosoulSku: weeklyPurosoulSku.length ? weeklyPurosoulSku : withPnl.purosoulSku
  };
  return { data: withDashboardWeekData, week: { start, end, dates: weekDates, occupancyMix: weeklyOccupancyMix } };
}

async function buildPnlWeekPayload(date) {
  const weekRange = weekRangeForDate(date);
  const calendarWeekDates = calendarDatesInRange(weekRange.start, weekRange.end)
    .filter((dailyDate) => dailyDate <= date);
  const rawByDate = await readDailyDataMany(calendarWeekDates);
  const weekDates = rawByDate
    .filter(([, raw]) => raw)
    .map(([dailyDate]) => dailyDate);

  const [weekAgg, occupancyMix, settlement, purosoulSku] = await Promise.all([
    aggregatePeriodForDates(weekDates, rawByDate),
    aggregateOccupancyMixForDates(weekDates, rawByDate),
    aggregateSettlementForDates(weekDates, rawByDate),
    aggregatePurosoulSkuForDates(weekDates, rawByDate)
  ]);

  return {
    date,
    weekStart: weekRange.start,
    weekEnd: weekRange.end,
    weekDates,
    week: weekAgg.pnl,
    settlement,
    purosoulSku,
    occupancyMix,
    kpis: { week: weekAgg.kpis },
    kpiModes: { week: weekAgg.kpiModes }
  };
}

app.get('/health', (_req, res) => res.json({ ok: true }));

app.post('/api/login', loginIpRateLimit, wrap(async (req, res) => {
  const verifyPin = await loadPinVerifier(getDb);
  if (!verifyPin) {
    res.status(500).json({ error: 'No access PIN is set on the backend. Run "npm run set-pin" in backend/.' });
    return;
  }

  const lockout = await readLoginLockoutState();
  if (isLoginLocked(lockout)) {
    auditLog('login.blocked.lockout', { ip: clientIp(req) });
    sendLoginLockout(res, lockout.lockedUntil);
    return;
  }
  if (lockout.lockedUntil) {
    await writeLoginLockoutState({ failedAttempts: 0, lockedUntil: null });
    lockout.failedAttempts = 0;
    lockout.lockedUntil = null;
  }

  const pin = String(req.body.pin ?? '').trim();
  if (!pin || !(await verifyPin(pin))) {
    const failedAttempts = lockout.failedAttempts + 1;
    const lockedUntil = failedAttempts >= MAX_FAILED_LOGIN_ATTEMPTS
      ? new Date(Date.now() + LOGIN_LOCKOUT_MS).toISOString()
      : null;
    await writeLoginLockoutState({ failedAttempts, lockedUntil });
    auditLog('login.fail', { ip: clientIp(req), failedAttempts, lockedUntil });

    if (lockedUntil) {
      sendLoginLockout(res, lockedUntil);
      return;
    }

    res.status(401).json({
      error: `Invalid PIN. ${MAX_FAILED_LOGIN_ATTEMPTS - failedAttempts} attempt${MAX_FAILED_LOGIN_ATTEMPTS - failedAttempts === 1 ? '' : 's'} remaining before a 5-hour block.`
    });
    return;
  }
  await writeLoginLockoutState({ failedAttempts: 0, lockedUntil: null });
  auditLog('login.ok', { ip: clientIp(req) });
  res.json({ ok: true, token: createSession() });
}));

// Central sign-on from the CPG portal. The browser brings a hand-off token; when the auth
// service confirms it is valid for this app and linked to someone, open the same shared
// session a correct PIN would (there are no per-user accounts here). Registered ahead of
// the session guard below so it stays reachable without a token. Always 401 while
// AUTH_SERVICE_URL is not set; the PIN login above is untouched.
app.post('/api/sso', loginIpRateLimit, wrap(async (req, res) => {
  const verified = await verifySsoToken(String(req.body?.token ?? ''));
  if (!verified) {
    auditLog('sso.fail', { ip: clientIp(req) });
    res.status(401).json({ error: 'SSO sign-in failed' });
    return;
  }
  if (!verified.localUserId) {
    res.status(404).json({ error: 'No account linked' });
    return;
  }
  auditLog('sso.ok', { ip: clientIp(req), user: String(verified.localUserId) });
  res.json({ ok: true, token: createSession() });
}));

// User directory for the portal's admin screen: DailyFlash has one shared PIN and no user
// table, so there is nothing to list and the admin types link IDs by hand.
app.get('/api/sso/users', directoryGuard, (_req, res) => {
  res.json([]);
});

app.use('/api', (req, res, next) => {
  if (req.path === '/login') return next();
  if (!isValidSession(authToken(req))) {
    res.status(401).json({ error: 'PIN required' });
    return;
  }
  next();
});

// Lets the email fetcher confirm a handed-over session works here before it falls back
// to a PIN login (see getCloudToken in fetchEmailReport.js).
app.get('/api/session', (_req, res) => res.json({ ok: true }));

app.get('/api/seed', wrap(async (req, res) => {
  const date = req.query.date || dateKey();
  const seed = buildSeedData();
  const rawSaved = await readDailyData(date);
  const overrides = await getAopTargets();
  const fixedCosts = await getFixedCosts();
  const seedWithOverrides = applyFixedCostOverrides(applyDailyTargetOverrides(seed, overrides.daily), fixedCosts);
  const saved = rawSaved
    ? applyFixedCostOverrides(applyDailyTargetOverrides(mergeDailyData(seed, rawSaved), overrides.daily), fixedCosts)
    : null;
  res.json({ seed: seedWithOverrides, saved, date });
}));

for (const route of ['bank-position', 'pnl', 'hotels', 'fnb', 'rabbits', 'cp-delivery', 'mickys', 'purosoul', 'settlement']) {
  app.get(`/api/${route}`, wrap(async (req, res) => {
    const key = route.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    const seed = buildSeedData();
    const saved = await readDailyData(req.query.date || dateKey());
    const overrides = await getAopTargets();
    const fixedCosts = await getFixedCosts();
    const data = applyFixedCostOverrides(applyDailyTargetOverrides(mergeDailyData(seed, saved), overrides.daily), fixedCosts);
    res.json(data[key] ?? null);
  }));
}

app.post('/api/data', wrap(async (req, res) => {
  const date = req.body.date || dateKey();
  await writeDailyData(date, req.body.data ?? req.body);
  invalidatePnlPeriodCache(date);
  res.json({ ok: true, date });
}));

app.get('/api/flags', wrap(async (req, res) => {
  const seed = buildSeedData();
  const saved = await readDailyData(req.query.date || dateKey());
  const overrides = await getAopTargets();
  res.json(collectFlags(applyDailyTargetOverrides(mergeDailyData(seed, saved), overrides.daily)));
}));

app.get('/api/aop-targets', wrap(async (_req, res) => {
  const seed = buildSeedData();
  const overrides = await getAopTargets();
  const kpis = collectKpiCatalog(seed);
  res.json({ kpis, daily: overrides.daily, weekly: overrides.weekly });
}));

app.post('/api/aop-targets', wrap(async (req, res) => {
  const saved = await writeAopTargets(req.body ?? {}, getDb);
  invalidateAopTargetsCache();
  res.json({ ok: true, daily: saved.daily, weekly: saved.weekly });
}));

app.get('/api/fixed-costs', wrap(async (_req, res) => {
  const overrides = await getFixedCosts();
  res.json({ units: effectiveFixedCosts(overrides), overrides });
}));

app.post('/api/fixed-costs', wrap(async (req, res) => {
  const saved = await writeFixedCosts(req.body ?? {}, getDb);
  invalidateFixedCostsCache();
  // Fixed costs feed net-profit math, so MTD/YTD/week aggregates must recompute.
  invalidatePnlPeriodCache();
  res.json({ ok: true, units: effectiveFixedCosts(saved), overrides: saved });
}));

app.get('/api/source-status', wrap(async (req, res) => {
  const date = req.query.date || dateKey();
  const seed = buildSeedData();
  const [saved, previous] = await Promise.all([
    readDailyData(date),
    readDailyData(isoDate(addDays(parseIsoDate(date), -1)))
  ]);
  res.json(buildSourceStatus({ ...mergeDailyData(seed, saved), date }, previous));
}));

// Report Arrivals asks whether each report is sitting in the mailbox. The fetcher's
// --scan-mailbox mode answers from headers and attachment names alone (read-only);
// answers are cached briefly so opening the card doesn't log in to IMAP every time.
const MAILBOX_SCAN_TTL_MS = 5 * 60 * 1000;
const MAILBOX_SCAN_TIMEOUT_MS = 90 * 1000;
// The card's "Re-check" skips the cache, but never more than once per this interval.
const MAILBOX_RECHECK_MIN_MS = 30 * 1000;
const mailboxScans = new Map();

function runMailboxScan(date) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [emailImportScript, `--scan-mailbox=${date}`], {
      cwd: backendDir,
      env: { ...process.env, MONGODB_URI: '' },
      windowsHide: true
    });
    let output = '';
    const timer = setTimeout(() => child.kill(), MAILBOX_SCAN_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      const line = output.split('\n').find((l) => l.startsWith('MAILBOX_SCAN '));
      if (line) {
        resolve(JSON.parse(line.slice('MAILBOX_SCAN '.length)));
        return;
      }
      const lastLine = output.trim().split('\n').at(-1)?.replace(/^\[[^\]]+\]\s*(FATAL:\s*)?/, '');
      reject(new Error(lastLine || `scan exited with code ${code}`));
    });
  });
}

app.get('/api/mailbox-status', wrap(async (req, res) => {
  const date = String(req.query.date || dateKey());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    return;
  }
  let scan = mailboxScans.get(date);
  const recheck = req.query.refresh === 'true' && scan && Date.now() - scan.at > MAILBOX_RECHECK_MIN_MS;
  if (!scan || Date.now() - scan.at > MAILBOX_SCAN_TTL_MS || recheck) {
    for (const [key, entry] of mailboxScans) {
      if (Date.now() - entry.at > MAILBOX_SCAN_TTL_MS) mailboxScans.delete(key);
    }
    scan = { at: Date.now(), promise: runMailboxScan(date) };
    mailboxScans.set(date, scan);
    scan.promise.catch(() => mailboxScans.delete(date));
  }
  try {
    res.json(mailboxBySource(await scan.promise));
  } catch (err) {
    res.status(502).json({ error: `Mailbox check failed: ${err.message}` });
  }
}));

async function getPnlPeriod(date) {
  if (pnlPeriodCache.has(date)) return pnlPeriodCache.get(date);

  if (!pnlPeriodInflight.has(date)) {
    pnlPeriodInflight.set(date, (async () => {
      const cacheRevisionAtStart = reportCacheRevision;
      const monthPrefix = date.slice(0, 7);
      const yearPrefix = date.slice(0, 4);
      const weekRange = weekRangeForDate(date);

      const [monthDates, yearDates] = await Promise.all([
        listDailyDates(monthPrefix),
        listDailyDates(yearPrefix)
      ]);
      const weekDates = (await listDailyDatesInRange(weekRange.start, weekRange.end))
        .filter((dailyDate) => dailyDate <= date);
      const mtdDates = monthDates.filter((dailyDate) => dailyDate <= date);
      const ytdDates = yearDates.filter((dailyDate) => dailyDate <= date);
      const allDates = [...new Set([...weekDates, ...mtdDates, ...ytdDates])].sort();
      const rawByDate = await readDailyDataMany(allDates);

      const [weekAgg, mtdAgg, ytdAgg, occupancyMix, settlement, purosoulSku] = await Promise.all([
        aggregatePeriodForDates(weekDates, rawByDate),
        aggregatePeriodForDates(mtdDates, rawByDate),
        aggregateYtdFromMonthlyMtd(ytdDates, rawByDate),
        aggregateOccupancyMixForDates(weekDates, rawByDate),
        aggregateSettlementForDates(weekDates, rawByDate),
        aggregatePurosoulSkuForDates(weekDates, rawByDate)
      ]);

      const payload = {
        date,
        monthPrefix,
        yearPrefix,
        weekStart: weekRange.start,
        weekEnd: weekRange.end,
        weekDates,
        mtdDates,
        ytdDates,
        week: weekAgg.pnl,
        settlement,
        purosoulSku,
        occupancyMix,
        mtd: mtdAgg.pnl,
        ytd: ytdAgg.pnl,
        kpis: { week: weekAgg.kpis, mtd: mtdAgg.kpis, ytd: ytdAgg.kpis },
        kpiModes: { week: weekAgg.kpiModes, mtd: mtdAgg.kpiModes, ytd: ytdAgg.kpiModes }
      };
      if (cacheRevisionAtStart === reportCacheRevision) pnlPeriodCache.set(date, payload);
      return payload;
    })().finally(() => {
      pnlPeriodInflight.delete(date);
    }));
  }

  return pnlPeriodInflight.get(date);
}

app.get('/api/pnl-period', wrap(async (req, res) => {
  const date = String(req.query.date || dateKey());
  res.json(await getPnlPeriod(date));
}));

app.get('/api/pnl-week', wrap(async (req, res) => {
  const date = String(req.query.date || dateKey());

  if (pnlWeekCache.has(date)) {
    res.json(pnlWeekCache.get(date));
    return;
  }

  if (!pnlWeekInflight.has(date)) {
    pnlWeekInflight.set(date, (async () => {
      const cacheRevisionAtStart = reportCacheRevision;
      const payload = await buildPnlWeekPayload(date);
      if (cacheRevisionAtStart === reportCacheRevision) pnlWeekCache.set(date, payload);
      return payload;
    })().finally(() => {
      pnlWeekInflight.delete(date);
    }));
  }

  res.json(await pnlWeekInflight.get(date));
}));

app.get('/api/email-import', (_req, res) => {
  res.json(emailImportStatus());
});

app.post('/api/email-import', (req, res) => {
  const force = req.body?.force === true || req.query.force === 'true';
  // A run already going (often the scheduler's) is joined rather than doubled.
  const started = startEmailImport({ force, trigger: 'manual' });
  res.json({ ok: true, ...(started ? { started: true } : { alreadyRunning: true }), ...emailImportStatus() });
});

app.get('/api/source-report-preview', wrap(async (req, res) => {
  const date = req.query.date || dateKey();
  const sourceId = String(req.query.sourceId ?? '');
  const file = path.basename(String(req.query.file ?? ''));
  const seed = buildSeedData();
  const saved = await readDailyData(date);
  const sourceStatus = buildSourceStatus(mergeDailyData(seed, saved));
  const source = sourceStatus.sources.find((item) => item.id === sourceId);

  if (!source) {
    res.status(404).json({ error: 'Source not found.' });
    return;
  }

  const allowedFiles = new Set((source.reportFiles ?? []).map((name) => path.basename(String(name))));
  if (!allowedFiles.has(file)) {
    res.status(404).json({ error: 'No previewable report found for this source.' });
    return;
  }

  try {
    res.json(await readAttachmentPreview(file, attachmentsDir));
  } catch (err) {
    if (err.code === 'ENOENT') {
      const embeddedPreview = saved?.importSource?.reportPreviews?.[file];
      if (embeddedPreview) {
        res.json(embeddedPreview);
        return;
      }
      res.status(404).json({ error: 'The report preview was not synced yet. Run the email import/push again for this date.' });
      return;
    }
    throw err;
  }
}));

// The PDF's MTD column needs only this month's KPI totals. getPnlPeriod also builds YTD,
// which reads every daily record of the year — minutes from the database once an import
// run has emptied the cache. A full period that is already cached is reused; otherwise
// only the month's records are read.
async function getMtdPeriod(date) {
  if (pnlPeriodCache.has(date)) return pnlPeriodCache.get(date);
  const mtdDates = (await listDailyDates(date.slice(0, 7))).filter((dailyDate) => dailyDate <= date);
  const rawByDate = await readDailyDataMany(mtdDates);
  const { kpis } = await aggregatePeriodForDates(mtdDates, rawByDate);
  return { kpis: { mtd: kpis } };
}

app.get('/api/report.pdf', wrap(async (req, res) => {
  const date = req.query.date || dateKey();
  const reportType = String(req.query.reportType ?? 'daily').toLowerCase() === 'weekly' ? 'weekly' : 'daily';
  const sections = String(req.query.sections ?? '')
    .split(',')
    .map((section) => section.trim())
    .filter(Boolean);
  const weekStartRaw = String(req.query.weekStart ?? '').trim();
  const weekStart = /^\d{4}-\d{2}-\d{2}$/.test(weekStartRaw) ? weekStartRaw : null;
  const seed = buildSeedData();
  const saved = await readDailyData(date);
  const overrides = await getAopTargets();
  const fixedCosts = await getFixedCosts();
  const merged = applyFixedCostOverrides(applyDailyTargetOverrides(mergeDailyData(seed, saved), overrides.daily), fixedCosts);
  // MTD column: mail-imported values win; KPIs the mail doesn't cover get the
  // computed month-to-date aggregate. A period failure only costs the fill.
  const period = await getMtdPeriod(date).catch(() => null);
  const dailyData = applyMtdToData(merged, period);
  const weekly = reportType === 'weekly'
    ? await buildWeeklyReportData(dailyData, date, weekStart ? { weekStart } : {})
    : null;
  const data = weekly?.data ?? dailyData;
  const filename = reportType === 'weekly'
    ? `cp-weekly-flash-${weekly.week.start}-to-${weekly.week.end}.pdf`
    : `cp-daily-flash-${date}.pdf`;

  const disposition = req.query.inline ? 'inline' : 'attachment';
  res.setHeader('content-type', 'application/pdf');
  res.setHeader('content-disposition', `${disposition}; filename="${filename}"`);
  const doc = createDailyFlashPdf(data, date, { sections, reportType, week: weekly?.week });
  doc.pipe(res);
  doc.end();
}));

app.post('/api/ai-notes', wrap(async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) {
    res.status(400).json({ error: 'ANTHROPIC_API_KEY is not configured on the backend.' });
    return;
  }

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-3-5-sonnet-20241022',
      max_tokens: 1200,
      messages: [{ role: 'user', content: req.body.prompt }]
    })
  });

  const json = await response.json();
  if (!response.ok) {
    res.status(response.status).json({ error: json.error?.message || 'Claude API request failed.' });
    return;
  }
  res.json({ text: json.content?.map((part) => part.text).join('\n') ?? '' });
}));

// Single-service deploy: the Docker image builds the dashboard into frontend/dist and
// this API serves it — hashed /assets cached for good, index.html always revalidated,
// and every non-API path falls back to index.html for the client-side router.
const frontendDist = process.env.FRONTEND_DIST || path.resolve(__dirname, '..', '..', 'frontend', 'dist');
const frontendIndex = path.join(frontendDist, 'index.html');
if (fsSync.existsSync(frontendIndex)) {
  const dashboard = express.Router();
  dashboard.use(compression());
  dashboard.use(express.static(frontendDist, {
    index: false,
    setHeaders(res, filePath) {
      res.setHeader('Cache-Control', /[\\/]assets[\\/]/.test(filePath)
        ? 'public, max-age=31536000, immutable'
        : 'no-cache');
    }
  }));
  dashboard.get('*', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(frontendIndex);
  });
  // "//api/…" (a base URL with a trailing slash) is still an API call — never answer it
  // with the dashboard page.
  app.use((req, res, next) => (/^\/+api(\/|$)/.test(req.path) || /^\/+health$/.test(req.path)
    ? next()
    : dashboard(req, res, next)));
  console.log(`Serving the dashboard from ${frontendDist}`);
}

// Global error handler — sends JSON instead of crashing.
app.use((err, req, res, _next) => {
  console.error(err.message);
  res.status(500).json({ error: err.message });
});

app.listen(port, () => {
  console.log(`CP Flash Report API running on http://localhost:${port}`);
  // Pre-warm the seed cache so the first real request doesn't pay the Excel parse cost.
  setImmediate(() => { try { buildSeedData(); } catch { /* non-fatal */ } });

  // Pre-load all YTD daily records into memory so the first /api/pnl-period
  // request doesn't block on a full MongoDB round-trip for every date.
  // Runs 8s after startup to give MongoDB time to finish connecting.
  setTimeout(async () => {
    try {
      const yearPrefix = dateKey().slice(0, 4);
      const yearDates = await listDailyDates(yearPrefix);
      if (yearDates.length) {
        await readDailyDataMany(yearDates);
        console.log(`[cache] Pre-warmed ${yearDates.length} daily records`);
      }
    } catch (err) {
      console.error('[cache] Pre-warm failed:', err.message);
    }
  }, 8000);

  // Keep Render free tier alive — ping self every 14 minutes.
  const selfUrl = String(process.env.CLOUD_API_URL || '').replace(/\/+$/, '');
  if (selfUrl) {
    setInterval(() => {
      fetch(`${selfUrl}/health`).catch(() => {});
    }, 14 * 60 * 1000);
  }

  // Hosted import scheduler — tiered IST cadence matched to when reports arrive:
  // automated mails land overnight/early morning, manual Tally mails late morning.
  //   12:00 AM – 11:00 AM IST  → hourly (at :00)
  //   11:00 AM – 2:00 PM IST   → every 15 minutes (final sweep at 2:00 PM)
  //   after 2:00 PM IST        → no automatic runs (use Refresh Sources manually)
  // Enable by setting ENABLE_CLOUD_IMPORT=true in Render environment variables.
  // Also requires: REPORT_EMAIL_PASSWORD, REPORT_EMAIL, REPORT_IMAP_HOST on Render.
  if (process.env.ENABLE_CLOUD_IMPORT === 'true') {
    // force reprocesses today's received emails and refreshes sheet-backed sources on
    // every run, matching the manual "Refresh Sources" button.
    const runImport = () => {
      if (!startEmailImport({ force: true, trigger: 'scheduled' })) {
        console.log(`[${new Date().toISOString()}] Scheduled import skipped — another import is still running.`);
      }
    };

    // The host runs UTC, so the schedule is computed in IST explicitly.
    const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
    const importDueNow = () => {
      const ist = new Date(Date.now() + IST_OFFSET_MS);
      const h = ist.getUTCHours();
      const m = ist.getUTCMinutes();
      if (h >= 11 && h < 14) return m % 15 === 0; // 11:00–13:45 fast lane
      if (h <= 10 || h === 14) return m === 0;    // hourly overnight; 14:00 is the last sweep
      return false;                               // dark after 2 PM IST
    };

    // First run 90 seconds after startup (let the server fully boot), then a
    // 30-second tick fires runImport on the IST schedule above; the slot key
    // ensures one run per due minute.
    let lastFiredSlot = '';
    setTimeout(runImport, 90_000);
    setInterval(() => {
      if (!importDueNow()) return;
      const slot = new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 16);
      if (slot === lastFiredSlot) return;
      lastFiredSlot = slot;
      runImport();
    }, 30_000);
    console.log('Hosted import scheduler enabled — hourly 12AM–11AM IST, every 15 min 11AM–2PM IST.');
  }
});
