import PDFDocument from 'pdfkit';
import { HOTEL_UNITS, UNITS, settlementModes } from './schema.js';

const SHEET_URLS = {
  bankPosition: 'https://docs.google.com/spreadsheets/d/1X_e5_fMfaaMHnlKkqHpYZyWBSsaXzvHf/',
  pabloCost: 'https://docs.google.com/spreadsheets/d/1SliCSYQIhRekgYy-6YN0nn5nFtlZQooH/',
  daliCost: 'https://docs.google.com/spreadsheets/d/1cgU6utD59v57HwlunQtSBCsVfpiMwX7F/'
};

const UNIT_REVENUE_META = {
  'CP Nagpur': { title: 'Centre Point Nagpur', source: 'IDS (CP Nagpur)' },
  'CP NM': { title: 'Centre Point Navi Mumbai', source: 'Night audit mails (CP Navi Mumbai)' },
  'CP Amravati': { title: 'Centre Point Amravati', source: 'Night audit mails (CP Amravati)' },
  Pablo: { title: 'Pablo', source: 'Petpooja (Pablo)' },
  Dali: { title: 'Dali', source: 'Petpooja (Dali)' },
  Rabbit: { title: 'Rabbit', source: 'Petpooja (Rabbit)' },
  'CP Delivery': { title: 'CP Delivery', source: 'Ciferon (Hotel Centre Point)' },
  "Micky's": { title: "Micky's", source: "Micky's Sales Report" },
  Purosoul: { title: 'Purosoul', source: 'Purosoul Sales Report' }
};

const HIDDEN_PUROSOUL_REVENUE_COST_ROWS = new Set(['RM Cost Today', 'RM Cost %', 'Revenue MTD', 'Purchase MTD']);

// Micky's on the flash (Nov 2026): revenue is the Tally daily sales mail's Order
// Revenue row, and of the Day End Report mail only Sales Executive KPI is shown.
// The mail's sales, collection, receivables and stock figures come from the CRM's
// own Tally sync; by the mail's own note its last push was 9-10 Oct 2026, and it
// has shown zero sales and frozen balances since. They are still imported and
// stay on the Micky's page; widen the pattern (or drop a row name below) to bring
// one back to the flash.
const MICKYS_FLASH_MAIL_SECTIONS = /executive/i;
const MICKYS_DAY_END_MONEY_ROWS = new Set(['Orders Received', 'Orders Dispatched', 'Collection Received', 'Outstanding Receivables', 'Closing Stock Value']);

function mickysFlashRows(rows = []) {
  return rows.filter((row) => !MICKYS_DAY_END_MONEY_ROWS.has(row.name));
}

// CP Amravati: of the shared schema's F&B outlet rows only its own restaurant
// applies, and of the Banquets rows only revenue has a source — both show even on
// a day with no figure.
const AMRAVATI_SECTIONS = ['Room Revenue & Occupancy', 'F&B Outlets', 'Banquets'];
// CP NM's outlet and banquet rows show only when they carry a figure: the shared schema
// lists CP Nagpur's outlets and banquet counts.
const CP_NM_DAILY_SECTIONS = ['Room Revenue & Occupancy', 'Forecast', 'F&B Outlets', 'Banquets'];
const CP_NM_WEEKLY_SECTIONS = ['Room Revenue & Occupancy', 'F&B Outlets', 'Banquets'];
const CP_NM_SECTION_ROWS = { requireValue: ['F&B Outlets', 'Banquets'] };
const AMRAVATI_SECTION_ROWS = { requireValue: ['F&B Outlets', 'Banquets'], keepRows: ['Bougainvillea Revenue', 'Revenue Today'] };

function stripToday(name) {
  return String(name ?? '').replace(/\s*\btoday\b\s*$/i, '').trim();
}

const colors = {
  primary:      '#A3006A',
  primaryDark:  '#7a004e',
  primaryLight: '#f5e6f0',
  primaryMid:   '#d4006e',
  page:         '#ffffff',
  panel:        '#f7f9fa',
  panelAlt:     '#eef2f5',
  panelDeep:    '#e4eaee',
  ink:          '#172026',
  muted:        '#5a6872',
  subtle:       '#94a3b8',
  line:         '#cad3da',
  lineSoft:     '#e4eaee',
  lineDark:     '#7c8993',
  green:        '#0d7c4d',
  greenSoft:    '#dcf5ea',
  amber:        '#b45309',
  amberSoft:    '#fef0d6',
  red:          '#b91c1c',
  redSoft:      '#fde2e2',
  navy:         '#21445b',
  navyTint:     '#e7f0f5',
  white:        '#ffffff'
};

function numberValue(value) {
  const s = String(value ?? '').replace(/^Rs\.?\s*/i, '').replace(/[^0-9.-]/g, '');
  const parsed = Number(s);
  return Number.isFinite(parsed) ? parsed : 0;
}

function money(value) {
  const amount = Math.round(numberValue(value));
  return `Rs. ${amount.toLocaleString('en-IN')}`;
}

function moneyCompact(value) {
  const amount = numberValue(value);
  if (Math.abs(amount) >= 10000000) return `Rs. ${+(amount / 10000000).toFixed(2)} Cr`;
  if (Math.abs(amount) >= 100000) return `Rs. ${+(amount / 100000).toFixed(2)} L`;
  if (Math.abs(amount) >= 1000) return `Rs. ${+(amount / 1000).toFixed(2)} K`;
  return `Rs. ${Math.round(amount).toLocaleString('en-IN')}`;
}

function percent(value) {
  return `${numberValue(value).toFixed(1)}%`;
}

// Ratio KPIs ("Food Cost %", "Combo Sales %", "Core 4 Revenue %", ...) also match
// the money keywords below, so percentage detection must win over money detection.
function isPercentKpi(name) {
  return /%|\bmargin\b/i.test(String(name ?? ''));
}

function isMoneyKpi(name) {
  if (isPercentKpi(name)) return false;
  // APC (average per cover) and AOV (average order value) are rupee amounts too,
  // as is the Ciferon Discount figure on CP Delivery.
  return /revenue|sales|purchase|cost|profit|pipeline|balance|cheque|revpar|bill|discount|\bapc\b|\baov\b/i.test(name);
}

// Strict parse: returns null for anything that isn't a plain number, so text
// values ("N/A", "Pending") are printed as-is instead of becoming "Rs. 0".
function parseNumeric(value) {
  const text = String(value ?? '').replace(/^Rs\.?\s*/i, '').replace(/[,\s%]/g, '');
  if (!/^-?(\d+\.?\d*|\.\d+)$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatValue(value, name = '') {
  if (value === null || value === undefined || String(value).trim() === '') return '-';
  const numeric = parseNumeric(value);
  if (numeric === null) return String(value);
  if (isPercentKpi(name)) return percent(numeric);
  if (isMoneyKpi(name)) return money(numeric);
  return String(value);
}

function calcFlag(actual, target, direction = 'min') {
  if (String(actual ?? '').trim() === '') return { label: 'ON TRACK', ratio: 100 };
  const actualValue = numberValue(actual);
  const targetValue = numberValue(target);
  if (!targetValue && !actualValue) return { label: 'ON TRACK', ratio: 100 };
  if (!targetValue) return { label: 'ON TRACK', ratio: 100 };
  const ratio = direction === 'max' ? (targetValue / Math.max(actualValue, 0.0001)) * 100 : (actualValue / targetValue) * 100;
  return { label: ratio >= 90 ? 'ON TRACK' : 'ACTION', ratio };
}

function aopTargetValue() {
  return 0;
}

function pnlRows(data) {
  return (data.pnl ?? []).map((row) => {
    const revenue = numberValue(row.revenueToday);
    const purchases = numberValue(row.purchasesToday);
    const fixed = numberValue(row.fixedCost);
    const grossProfit = revenue - purchases;
    const netProfit = grossProfit - fixed;
    return {
      ...row,
      grossProfit,
      gpPercent: revenue ? (grossProfit / revenue) * 100 : 0,
      netProfit,
      netMargin: revenue ? (netProfit / revenue) * 100 : 0
    };
  });
}

function settlementTotals(data) {
  const matrix = data.settlement ?? {};
  const rowTotals = Object.fromEntries(settlementModes.map((mode) => [mode, UNITS.reduce((sum, unit) => sum + numberValue(matrix[mode]?.[unit]), 0)]));
  const unitTotals = Object.fromEntries(UNITS.map((unit) => [unit, settlementModes.reduce((sum, mode) => sum + numberValue(matrix[mode]?.[unit]), 0)]));
  const groupTotal = Object.values(rowTotals).reduce((sum, value) => sum + value, 0);
  return { rowTotals, unitTotals, groupTotal };
}

function groupRevenue(data) {
  return pnlRows(data).reduce((sum, row) => sum + numberValue(row.revenueToday), 0);
}

function collectPdfKpis(data) {
  return [
    ...(data.hotels ?? []),
    ...Object.values(data.fnb ?? {}).flat(),
    ...(data.rabbits ?? []),
    ...(data.cpDelivery ?? []),
    ...(data.mickys ?? []),
    ...(data.purosoul ?? [])
  ];
}

function collectPdfFlags(data) {
  return collectPdfKpis(data).map((kpi) => {
    const target = aopTargetValue(kpi);
    const flag = calcFlag(kpi.actual, target, kpi.direction);
    return {
      unit: kpi.unit === 'Rabbit' + 's' ? 'Rabbit' : kpi.unit,
      kpiName: kpi.name,
      aopTarget: target,
      todayActual: kpi.actual,
      percentVsTarget: Math.round(flag.ratio),
      flag: flag.label
    };
  });
}

function niceDate(date) {
  return new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(`${date}T00:00:00`));
}

// " - mix report on N of M days" when the occupancy-mix report was missing on some
// days: the donut then covers less revenue than the week's Room Revenue KPI, and
// the gap should read as under-coverage, not as a mismatch.
function mixCoverageNote(mix, week) {
  const totalDays = week?.dates?.length ?? 0;
  return mix?.days && totalDays && mix.days < totalDays
    ? ` - mix report on ${mix.days} of ${totalDays} days`
    : '';
}

function safeText(value) {
  return String(value ?? '').replace(/\u20b9/g, 'Rs.');
}

export function createDailyFlashPdf(data, date, options = {}) {
  const doc = new PDFDocument({ size: 'A4', margins: { top: 36, right: 36, bottom: 24, left: 36 }, bufferPages: true });
  let pageNo = 0;
  const reportType = options.reportType === 'weekly' ? 'weekly' : 'daily';
  const isWeekly = reportType === 'weekly';
  const week = options.week ?? null;
  const enabledSections = new Set(['bank', 'pnl', 'flags', 'hotels', 'fnb', 'rabbits', 'cpDelivery', 'mickys', 'purosoul', 'settlement']);
  if (isWeekly) enabledSections.delete('bank');
  if (!isWeekly) enabledSections.delete('settlement');

  const FIRST_PAGE_TOP = 128;
  const SUBSEQUENT_PAGE_TOP = 42;
  const contentBottom = 776;
  const width = doc.page.width - 72;

  function decoratePage() {
    pageNo += 1;
    doc.save();
    doc.rect(0, 0, doc.page.width, doc.page.height).fill(colors.page);

    if (pageNo === 1) {
      // Clean single-color brand header
      doc.rect(0, 0, doc.page.width, 104).fill(colors.primary);
      doc.rect(0, 104, doc.page.width, 3).fill(colors.primaryDark);

      // Eyebrow
      doc.fillColor(colors.white).opacity(0.60).font('Helvetica-Bold').fontSize(6.5)
        .text('CENTRE POINT HOSPITALITY', 36, 26, { characterSpacing: 1.6 });
      doc.opacity(1);

      // Title
      doc.fillColor(colors.white).font('Helvetica-Bold').fontSize(24)
        .text(isWeekly ? 'Weekly Flash Report' : 'Daily Flash Report', 36, 40);

      // Subtitle
      doc.fillColor(colors.white).opacity(0.65).font('Helvetica').fontSize(7.5)
        .text('Internal management report · Centre Point Group', 36, 70);
      doc.opacity(1);

      // Date pill — right aligned, white card
      const dateLabel = isWeekly && week ? `${niceDate(week.start)} – ${niceDate(week.end)}` : niceDate(date);
      const pillWidth = Math.max(148, doc.widthOfString(dateLabel, { fontSize: 11 }) + 36);
      const pillX = doc.page.width - 36 - pillWidth;
      doc.roundedRect(pillX, 30, pillWidth, 34, 6).fill(colors.white);
      doc.fillColor(colors.primaryDark).font('Helvetica-Bold').fontSize(6)
        .text(isWeekly ? 'REPORT PERIOD' : 'REPORT DATE', pillX + 14, 36, { characterSpacing: 1.1, lineBreak: false });
      doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(11)
        .text(dateLabel, pillX + 14, 47, { width: pillWidth - 28, lineBreak: false });

      // Generated timestamp (subtle, bottom-right)
      doc.fillColor(colors.white).opacity(0.50).font('Helvetica').fontSize(6.5)
        .text(`Generated ${new Date().toLocaleString('en-IN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })}`, 36, 84, { width: doc.page.width - 72, align: 'right' });
      doc.opacity(1);
    } else {
      doc.rect(0, 0, doc.page.width, 30).fill(colors.primaryLight);
      doc.rect(0, 0, 4, 30).fill(colors.primary);
      doc.strokeColor(colors.primary).lineWidth(0.5).moveTo(0, 30).lineTo(doc.page.width, 30).stroke();
      doc.fillColor(colors.primaryDark).font('Helvetica-Bold').fontSize(8).text(`Centre Point Hospitality  |  ${isWeekly ? 'Weekly' : 'Daily'} Flash Report`, 36, 11);
      const dateLabel = isWeekly && week ? `${niceDate(week.start)} - ${niceDate(week.end)}` : niceDate(date);
      doc.fillColor(colors.muted).font('Helvetica').fontSize(8).text(dateLabel, 36, 11, { width, align: 'right' });
    }

    doc.strokeColor(colors.lineSoft).lineWidth(0.5).moveTo(36, 790).lineTo(559, 790).stroke();
    doc.fillColor(colors.subtle).font('Helvetica').fontSize(6.5).text('Centre Point Hospitality  |  Internal Use Only', 36, 798, { lineBreak: false });
    const pageText = `Page ${pageNo}`;
    const pageW = doc.widthOfString(pageText) + 16;
    const pageX = 36 + width - pageW;
    doc.roundedRect(pageX, 795, pageW, 12, 8).fill(colors.primaryLight);
    doc.fillColor(colors.primary).font('Helvetica-Bold').fontSize(7).text(pageText, pageX, 797, { width: pageW, align: 'center', lineBreak: false });
    doc.restore();
    doc.y = pageNo === 1 ? FIRST_PAGE_TOP : SUBSEQUENT_PAGE_TOP;
  }

  // Clips text to `maxWidth` at the current font/size, ending in "...".
  function fitText(text, maxWidth) {
    let out = String(text ?? '');
    if (doc.widthOfString(out) <= maxWidth) return out;
    while (out.length > 1 && doc.widthOfString(`${out}...`) > maxWidth) out = out.slice(0, -1);
    return `${out.trimEnd()}...`;
  }

  function ensureSpace(height) {
    if (doc.y + height > contentBottom) {
      doc.addPage();
      decoratePage();
    }
  }

  function tablePreviewHeight(rows = [], options = {}) {
    const rowHeight = options.rowHeight ?? 22;
    const headerHeight = options.headerHeight ?? rowHeight;
    return headerHeight + rowHeight * Math.min(rows.length, 1);
  }

  function sectionTitle(title, followingHeight = 0, rightText = '') {
    ensureSpace(28 + followingHeight);
    // Strip any old leading "1. " style labels before rendering.
    const displayTitle = String(title).replace(/^\s*\d+\.\s*/, '');

    const y = doc.y;
    doc.roundedRect(36, y, width, 24, 4).fill(colors.primaryLight);
    doc.rect(36, y, 3, 24).fill(colors.primary);
    doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(10).text(safeText(displayTitle), 48, y + 8, { width: width - 28, lineBreak: false });
    if (rightText) {
      doc.font('Helvetica-Bold').fontSize(9);
      const rightWidth = doc.widthOfString(safeText(rightText));
      doc.fillColor(colors.primaryDark).text(safeText(rightText), 36 + width - 12 - rightWidth, y + 8.5, { lineBreak: false });
    }
    doc.strokeColor(colors.line).lineWidth(0.5).moveTo(36 + width - 1, y + 4).lineTo(36 + width - 1, y + 20).stroke();
    doc.y = y + 28;
  }

  function sourceNotice(text) {
    if (!text) return;
    ensureSpace(18);
    const y = doc.y;
    doc.roundedRect(36, y, width, 18, 3).fill(colors.primaryLight);
    doc.rect(36, y, 3, 18).fill(colors.primary);
    doc.fillColor(colors.primaryDark).font('Helvetica-Bold').fontSize(7).text(safeText(text), 48, y + 6, { width: width - 16, lineBreak: false });
    doc.y = y + 22;
  }

  function manualSalesNote(prefix) {
    const importSource = data.importSource ?? {};
    const note = importSource[`${prefix}SalesNotes`];
    if (note) return note;
    return importSource[`${prefix}SalesImportedAt`] ? '' : 'Report not uploaded.';
  }

  function hero(title, source, value, change = '') {
    ensureSpace(42);
    const y = doc.y;
    doc.roundedRect(36, y, width, 38, 6).fill(colors.panel);
    doc.roundedRect(36, y, width, 38, 6).strokeColor(colors.line).lineWidth(0.5).stroke();
    doc.rect(36, y, 3, 38).fill(colors.primary);
    doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(13).text(safeText(title), 50, y + 8, { width: 220, lineBreak: false });
    doc.fillColor(colors.muted).font('Helvetica').fontSize(7.5).text(safeText(source), 50, y + 24, { width: 290, lineBreak: false });
    doc.fillColor(colors.muted).font('Helvetica-Bold').fontSize(6).text('REVENUE', 420, y + 7, { width: 127, align: 'right', characterSpacing: 1.0 });
    doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(13).text(safeText(value), 420, y + 17, { width: 127, align: 'right', lineBreak: false });
    if (change) {
      doc.fillColor(change.startsWith('-') ? colors.red : colors.green).font('Helvetica-Bold').fontSize(7).text(safeText(change), 420, y + 30, { width: 127, align: 'right', lineBreak: false });
    }
    doc.y = y + 42;
  }

  function unitDivider() {
    ensureSpace(10);
    const y = doc.y;
    doc.strokeColor(colors.primaryLight).lineWidth(0.5).moveTo(36, y + 3).lineTo(559, y + 3).stroke();
    doc.y = y + 8;
  }

  function summaryCards(items) {
    ensureSpace(54);
    const y = doc.y;
    const gap = 8;
    const cardW = (width - gap * (items.length - 1)) / items.length;
    const cardH = 50;
    items.forEach((item, index) => {
      const x = 36 + index * (cardW + gap);
      // Card body
      doc.roundedRect(x, y, cardW, cardH, 6).fill(colors.panel);
      doc.roundedRect(x, y, cardW, cardH, 6).strokeColor(colors.line).lineWidth(0.5).stroke();
      doc.rect(x, y, 3, cardH).fill(item.tone ?? colors.primary);
      // Label
      doc.fillColor(colors.muted).font('Helvetica-Bold').fontSize(6).text(safeText(item.label).toUpperCase(), x + 14, y + 10, { width: cardW - 24, characterSpacing: 1.0, lineBreak: false });
      // Value
      doc.fillColor(item.tone ?? colors.ink).font('Helvetica-Bold').fontSize(13).text(safeText(item.value), x + 14, y + 22, { width: cardW - 24, lineBreak: false });
      // Caption
      if (item.caption) {
        doc.fillColor(colors.subtle).font('Helvetica').fontSize(6.5).text(safeText(item.caption), x + 14, y + 38, { width: cardW - 24, lineBreak: false });
      }
    });
    doc.y = y + cardH + 12;
  }

  function table(columns, rows, options = {}) {
    if (!rows.length) return;
    const rowHeight = options.rowHeight ?? 22;
    const headerHeight = options.headerHeight ?? rowHeight;
    const colWidths = options.widths ?? columns.map(() => width / columns.length);
    const fontSize = options.fontSize ?? 7.5;
    const x = 36;

    ensureSpace(headerHeight + rowHeight * Math.min(rows.length, 1));
    let y = doc.y;

    let tableTop = doc.y;

    function drawHeader() {
      tableTop = y;
      doc.rect(x, y, width, headerHeight).fill(colors.navyTint);
      doc.fillColor(colors.navy).font('Helvetica-Bold').fontSize(6.5);
      let cursor = x;
      columns.forEach((column, index) => {
        const headerAlign = index === 0 || options.leftColumns?.includes(index) ? 'left' : 'right';
        doc.text(safeText(column), cursor + 7, y + 7, { width: colWidths[index] - 12, align: headerAlign, characterSpacing: 0.5 });
        cursor += colWidths[index];
      });
      doc.strokeColor(colors.line).lineWidth(1).moveTo(x, y + headerHeight).lineTo(x + width, y + headerHeight).stroke();
      y += headerHeight;
    }

    drawHeader();
    let firstRowOnPage = true;
    rows.forEach((row, rowIndex) => {
      if (y + rowHeight > contentBottom) {
        doc.roundedRect(x, tableTop, width, y - tableTop, 4).strokeColor(colors.line).lineWidth(0.5).stroke();
        doc.y = y;
        doc.addPage();
        decoratePage();
        y = doc.y;
        drawHeader();
        firstRowOnPage = true;
      }

      // `footerRows` marks totals explicitly for tables whose ordinary rows can
      // contain the word (Micky's "Total Sales" is a line item, not a total).
      const isFooterRow = options.footerRows
        ? options.footerRows.includes(rowIndex)
        : row.some((cell) => typeof cell === 'object' && /group total|total/i.test(String(cell.text ?? '')));
      doc.rect(x, y, width, rowHeight).fill(isFooterRow ? colors.panelDeep : (rowIndex % 2 ? colors.panel : colors.page));
      if (isFooterRow) {
        doc.strokeColor(colors.lineDark).lineWidth(1).moveTo(x, y).lineTo(x + width, y).stroke();
      }
      doc.fillColor(colors.ink).font('Helvetica').fontSize(fontSize);
      let cursor = x;
      row.forEach((cell, index) => {
        const align = index === 0 || options.leftColumns?.includes(index) ? 'left' : 'right';
        const text = typeof cell === 'object' ? cell.text : cell;
        const semanticColumn = /net profit|net available|balance/i.test(String(columns[index] ?? ''));
        const value = numberValue(text);
        let fill = typeof cell === 'object' && cell.color ? cell.color : colors.ink;
        let font = typeof cell === 'object' && cell.bold ? 'Helvetica-Bold' : 'Helvetica';
        if (semanticColumn && Number.isFinite(value) && String(text ?? '').trim() !== '') {
          fill = value > 0 ? colors.green : value < 0 ? colors.red : colors.subtle;
          font = value === 0 ? font : 'Helvetica-Bold';
        }
        if (isFooterRow) font = 'Helvetica-Bold';
        // Two-line cells (`options.subLines`): the figure, then a muted caption
        // under it, both clipped to the column so long captions can't overrun.
        const sub = options.subLines && typeof cell === 'object' ? cell.sub : '';
        const cellWidth = colWidths[index] - 12;
        doc.fillColor(fill).font(font);
        const mainText = options.subLines ? fitText(safeText(text), cellWidth) : safeText(text);
        doc.text(mainText, cursor + 7, y + (options.subLines ? 5 : 7), { width: cellWidth, align, lineBreak: false });
        if (sub) {
          doc.fillColor(cell.subColor ?? colors.muted).font('Helvetica').fontSize(fontSize - 1.4);
          doc.text(fitText(safeText(sub), cellWidth), cursor + 7, y + 15, { width: cellWidth, align, lineBreak: false });
          doc.fontSize(fontSize);
        }
        cursor += colWidths[index];
      });
      if (!firstRowOnPage && !isFooterRow) {
        doc.strokeColor(colors.lineSoft).lineWidth(0.25).moveTo(x, y).lineTo(x + width, y).stroke();
      }
      firstRowOnPage = false;
      y += rowHeight;
    });

    doc.roundedRect(x, tableTop, width, y - tableTop, 4).strokeColor(colors.line).lineWidth(0.5).stroke();
    doc.y = y + 6;
  }

  function barChart(title, subtitle, rows, options = {}) {
    const chartRows = rows.filter((row) => numberValue(row.value) > 0);
    if (!chartRows.length) return;
    const rowHeight = options.rowHeight ?? 18;
    const chartHeight = 44 + rowHeight * chartRows.length;
    ensureSpace(chartHeight);
    const y = doc.y;
    const x = 36;
    doc.roundedRect(x, y, width, chartHeight - 6, 8).fill(colors.page);
    doc.roundedRect(x, y, width, chartHeight - 6, 8).strokeColor(colors.line).lineWidth(0.5).stroke();
    doc.rect(x, y, 3, 34).fill(options.accent ?? colors.primary);
    doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(10).text(safeText(title), x + 14, y + 11, { width: width - 28, lineBreak: false });
    if (subtitle) doc.fillColor(colors.muted).font('Helvetica').fontSize(7).text(safeText(subtitle), x + 14, y + 24, { width: width - 28, lineBreak: false });

    const max = Math.max(...chartRows.map((row) => numberValue(row.value)), 1);
    let cy = y + 44;
    chartRows.forEach((row, index) => {
      const labelW = 104;
      const valueW = 76;
      const barX = x + 18 + labelW;
      const barW = width - 36 - labelW - valueW;
      const filled = Math.max(2, (numberValue(row.value) / max) * barW);
      const color = row.color ?? CHART_PALETTE[index % CHART_PALETTE.length];
      doc.fillColor(colors.muted).font('Helvetica-Bold').fontSize(7).text(safeText(row.name), x + 18, cy + 3, { width: labelW - 8, lineBreak: false });
      doc.roundedRect(barX, cy + 3, barW, 8, 4).fill(colors.panelAlt);
      doc.roundedRect(barX, cy + 3, filled, 8, 4).fill(color);
      doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(7).text(safeText(row.label ?? money(row.value)), barX + barW + 8, cy + 1, { width: valueW - 10, align: 'right', lineBreak: false });
      cy += rowHeight;
    });
    doc.y = y + chartHeight;
  }

  const CHART_PALETTE = [colors.primary, '#6f3d74', '#9a5a00', '#0f9487', '#ba1a1a', '#3f6fb5', '#b5447a'];

  // Rows flagged `keep` stay listed at zero: no slice, but a legend line.
  function normalizedDonutRows(entries) {
    return entries.filter((e) => numberValue(e.value) > 0 || e.keep).sort((a, b) => b.value - a.value);
  }

  function donutChart(title, subtitle, entries, chartOptions = {}) {
    const chartRows = normalizedDonutRows(entries);
    // Zero rows sort last, so a slice and its legend line share an index (and colour).
    const slices = chartRows.filter((row) => numberValue(row.value) > 0);
    if (!slices.length) return;
    const total = chartRows.reduce((sum, e) => sum + numberValue(e.value), 0);
    const ROW_H = 28;
    const CARD_H = Math.max(226, 58 + chartRows.length * ROW_H + 16);
    ensureSpace(CARD_H + 6);
    const y = doc.y;
    const x = 36;
    const outerR = 74;
    const innerR = 46;
    const cx = x + 130;
    const cy = y + 52 + outerR;

    doc.roundedRect(x, y, width, CARD_H, 8).fill(colors.page);
    doc.roundedRect(x, y, width, CARD_H, 8).strokeColor(colors.line).lineWidth(0.5).stroke();
    doc.rect(x, y, 3, 36).fill(chartOptions.accent ?? colors.primary);
    doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(10).text(safeText(title), x + 14, y + 10, { width: width - 28, lineBreak: false });
    if (subtitle) {
      doc.fillColor(colors.muted).font('Helvetica').fontSize(7).text(safeText(subtitle), x + 14, y + 24, { width: width - 28, lineBreak: false });
    }

    const toRad = (deg) => (deg * Math.PI) / 180;
    const GAP_DEG = 2.5;
    const totalArc = 360 - GAP_DEG * slices.length;
    let startAngle = -90;
    slices.forEach((row, i) => {
      const sliceAngle = (numberValue(row.value) / total) * totalArc;
      const endAngle = startAngle + sliceAngle;
      const color = row.color ?? CHART_PALETTE[i % CHART_PALETTE.length];
      const x1 = cx + outerR * Math.cos(toRad(startAngle));
      const y1 = cy + outerR * Math.sin(toRad(startAngle));
      const x2 = cx + outerR * Math.cos(toRad(endAngle));
      const y2 = cy + outerR * Math.sin(toRad(endAngle));
      const x3 = cx + innerR * Math.cos(toRad(endAngle));
      const y3 = cy + innerR * Math.sin(toRad(endAngle));
      const x4 = cx + innerR * Math.cos(toRad(startAngle));
      const y4 = cy + innerR * Math.sin(toRad(startAngle));
      const largeArc = sliceAngle > 180 ? 1 : 0;
      const pathD = `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${outerR} ${outerR} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} L ${x3.toFixed(2)} ${y3.toFixed(2)} A ${innerR} ${innerR} 0 ${largeArc} 0 ${x4.toFixed(2)} ${y4.toFixed(2)} Z`;
      doc.path(pathD).fill(color);
      startAngle = endAngle + GAP_DEG;
    });

    // White center ensures a clean hole regardless of floating-point arc seams
    doc.circle(cx, cy, innerR - 1).fill(colors.white);

    doc.fillColor(colors.subtle).font('Helvetica-Bold').fontSize(6.5).text('TOTAL', cx - 30, cy - 18, { width: 60, align: 'center', characterSpacing: 1.2, lineBreak: false });
    doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(13).text(safeText(moneyCompact(total)), cx - 36, cy - 6, { width: 72, align: 'center', lineBreak: false });

    const legendX = cx + outerR + 28;
    // Anchor columns from the card's right edge so nothing overflows
    const cardRight = x + width - 18;
    const pctColW = 30;
    const valColW = 60;
    const pctX = cardRight - pctColW;
    const valX = pctX - 10 - valColW;
    const nameX = legendX + 14;
    const barMaxW = valX - nameX - 8;

    chartRows.forEach((row, i) => {
      const color = row.color ?? CHART_PALETTE[i % CHART_PALETTE.length];
      const shareExact = total ? (numberValue(row.value) / total) * 100 : 0;
      const share = Math.round(shareExact);
      const ly = y + 58 + i * ROW_H;

      // Strip runs from legend start to card right — same boundary as text
      if (i % 2 === 0) {
        doc.save().opacity(0.5).roundedRect(legendX - 6, ly - 3, cardRight - (legendX - 6) + 6, ROW_H - 2, 3).fill(colors.primaryLight).restore();
      }

      // Color square — 9×9
      doc.roundedRect(legendX + 1, ly + 3, 9, 9, 2).fill(color);
      doc.fillColor(colors.ink).font('Helvetica').fontSize(8).text(safeText(row.name), nameX, ly + 5, { width: barMaxW, lineBreak: false });

      // Progress bar — 4px tall, minimum 5px fill so tiny slices are visible
      const barW = Math.max(barMaxW * (shareExact / 100), shareExact > 0 ? 5 : 0);
      doc.roundedRect(nameX, ly + 17, barMaxW, 4, 2).fill(colors.lineSoft);
      if (barW > 0) doc.roundedRect(nameX, ly + 17, barW, 4, 2).fill(color);

      doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(8).text(safeText(moneyCompact(row.value)), valX, ly + 5, { width: valColW, align: 'right', lineBreak: false });
      doc.fillColor(color).font('Helvetica-Bold').fontSize(9).text(`${share}%`, pctX, ly + 4, { width: pctColW, align: 'right', lineBreak: false });
    });

    doc.y = y + CARD_H + 6;
  }

  function compactDonutCardHeight(entries) {
    const chartRows = normalizedDonutRows(entries);
    return Math.max(186, 52 + chartRows.length * 19);
  }

  function drawCompactDonutCard(title, subtitle, entries, x, y, cardW, cardH, chartOptions = {}) {
    const chartRows = normalizedDonutRows(entries);
    if (!chartRows.length) return;
    const total = chartRows.reduce((sum, e) => sum + numberValue(e.value), 0);
    const outerR = 46;
    const innerR = 28;
    const cx = x + 66;
    const cy = y + 50 + outerR;

    doc.roundedRect(x, y, cardW, cardH, 7).fill(colors.page);
    doc.roundedRect(x, y, cardW, cardH, 7).strokeColor(colors.line).lineWidth(0.5).stroke();
    doc.rect(x, y, 3, 32).fill(chartOptions.accent ?? colors.primary);
    doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(8.5).text(safeText(title), x + 12, y + 10, { width: cardW - 24, lineBreak: false });
    if (subtitle) {
      doc.fillColor(colors.muted).font('Helvetica').fontSize(5.8).text(safeText(subtitle), x + 12, y + 23, { width: cardW - 24, lineBreak: false });
    }

    const toRad = (deg) => (deg * Math.PI) / 180;
    const GAP_DEG = 2.5;
    const totalArc = 360 - GAP_DEG * chartRows.length;
    let startAngle = -90;
    chartRows.forEach((row, i) => {
      const sliceAngle = (numberValue(row.value) / total) * totalArc;
      const endAngle = startAngle + sliceAngle;
      const color = row.color ?? CHART_PALETTE[i % CHART_PALETTE.length];
      const x1 = cx + outerR * Math.cos(toRad(startAngle));
      const y1 = cy + outerR * Math.sin(toRad(startAngle));
      const x2 = cx + outerR * Math.cos(toRad(endAngle));
      const y2 = cy + outerR * Math.sin(toRad(endAngle));
      const x3 = cx + innerR * Math.cos(toRad(endAngle));
      const y3 = cy + innerR * Math.sin(toRad(endAngle));
      const x4 = cx + innerR * Math.cos(toRad(startAngle));
      const y4 = cy + innerR * Math.sin(toRad(startAngle));
      const largeArc = sliceAngle > 180 ? 1 : 0;
      const pathD = `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${outerR} ${outerR} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} L ${x3.toFixed(2)} ${y3.toFixed(2)} A ${innerR} ${innerR} 0 ${largeArc} 0 ${x4.toFixed(2)} ${y4.toFixed(2)} Z`;
      doc.path(pathD).fill(color);
      startAngle = endAngle + GAP_DEG;
    });

    doc.circle(cx, cy, innerR - 1).fill(colors.white);

    doc.fillColor(colors.subtle).font('Helvetica-Bold').fontSize(5.3).text('TOTAL', cx - 22, cy - 14, { width: 44, align: 'center', characterSpacing: 0.6, lineBreak: false });
    doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(8.5).text(safeText(moneyCompact(total)), cx - 28, cy - 4, { width: 56, align: 'center', lineBreak: false });

    const legendX = x + 128;
    const legendW = x + cardW - legendX - 8;
    chartRows.forEach((row, i) => {
      const color = row.color ?? CHART_PALETTE[i % CHART_PALETTE.length];
      const share = total ? Math.round((numberValue(row.value) / total) * 100) : 0;
      const ly = y + 48 + i * 19;
      if (i % 2 === 0) {
        doc.save().opacity(0.5).roundedRect(legendX - 3, ly - 1, legendW + 5, 17, 2.5).fill(colors.primaryLight).restore();
      }
      doc.roundedRect(legendX + 1, ly + 4, 6, 6, 1.2).fill(color);
      doc.fillColor(colors.ink).font('Helvetica').fontSize(5.9).text(safeText(row.name), legendX + 10, ly + 5, { width: legendW - 52, lineBreak: false });
      doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(5.9).text(safeText(moneyCompact(row.value)), legendX + legendW - 48, ly + 5, { width: 32, align: 'right', lineBreak: false });
      doc.fillColor(color).font('Helvetica-Bold').fontSize(6.2).text(`${share}%`, legendX + legendW - 14, ly + 4, { width: 16, align: 'right', lineBreak: false });
    });
  }

  function donutChartPair(left, right) {
    const leftRows = normalizedDonutRows(left.entries ?? []);
    const rightRows = normalizedDonutRows(right.entries ?? []);
    if (!leftRows.length && !rightRows.length) return;
    if (!leftRows.length) {
      donutChart(right.title, right.subtitle, rightRows, right.options);
      return;
    }
    if (!rightRows.length) {
      donutChart(left.title, left.subtitle, leftRows, left.options);
      return;
    }

    const gap = 8;
    const cardW = (width - gap) / 2;
    const cardH = Math.max(compactDonutCardHeight(leftRows), compactDonutCardHeight(rightRows));
    ensureSpace(cardH + 8);
    const y = doc.y;
    drawCompactDonutCard(left.title, left.subtitle, leftRows, 36, y, cardW, cardH, left.options);
    drawCompactDonutCard(right.title, right.subtitle, rightRows, 36 + cardW + gap, y, cardW, cardH, right.options);
    doc.y = y + cardH + 8;
  }

  function columnChart(title, subtitle, entries, chartOptions = {}) {
    // Rows flagged `keep` hold their place at zero (a "Rs. 0" label, no bar).
    const chartRows = entries.filter((e) => numberValue(e.value) > 0 || e.keep).sort((a, b) => b.value - a.value);
    const total = chartRows.reduce((sum, e) => sum + numberValue(e.value), 0);
    if (!total) return;
    const maxVal = Math.max(...chartRows.map((e) => numberValue(e.value)));
    const scaleMax = maxVal * 1.14;
    const n = chartRows.length;
    // Past five outlets the share pills no longer fit their names on one row.
    const PILL_ROW_H = 23;
    const pillsPerRow = n > 5 ? Math.ceil(n / 2) : n;
    const CARD_H = 300 + (Math.ceil(n / pillsPerRow) - 1) * PILL_ROW_H;
    ensureSpace(CARD_H + 10);
    const y = doc.y;
    const x = 36;
    const leftPad = 64;
    const rightPad = 14;
    const chartX = x + leftPad;
    const chartY = y + 52;
    const chartW = width - leftPad - rightPad;
    const chartH = 182;
    const bottomY = chartY + chartH;

    doc.roundedRect(x, y, width, CARD_H, 8).fill(colors.page);
    doc.roundedRect(x, y, width, CARD_H, 8).strokeColor(colors.line).lineWidth(0.5).stroke();
    doc.rect(x, y, 3, 36).fill(chartOptions.accent ?? colors.primary);
    doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(10).text(safeText(title), x + 14, y + 10, { width: width - 28, lineBreak: false });
    if (subtitle) {
      doc.fillColor(colors.muted).font('Helvetica').fontSize(7).text(safeText(subtitle), x + 14, y + 24, { width: width - 28, lineBreak: false });
    }

    // Subtle chart area background
    doc.roundedRect(chartX, chartY, chartW, chartH, 4).fill(colors.panel);

    // Gridlines and Y-axis labels
    const gridCount = 4;
    for (let gi = 0; gi <= gridCount; gi++) {
      const lineY = bottomY - (chartH / gridCount) * gi;
      const lineVal = (scaleMax / gridCount) * gi;
      doc.strokeColor(colors.lineSoft).lineWidth(0.5).dash(3, { space: 3 }).moveTo(chartX, lineY).lineTo(chartX + chartW, lineY).stroke().undash();
      doc.fillColor(colors.subtle).font('Helvetica').fontSize(6.5).text(safeText(moneyCompact(lineVal)), x + 4, lineY - 4, { width: leftPad - 10, align: 'right', lineBreak: false });
    }

    // Bars — wider so the gap between them feels tighter
    const barGroupW = chartW / n;
    const barW = Math.min(72, barGroupW * 0.72);
    const r = 5;

    chartRows.forEach((row, i) => {
      const color = row.color ?? CHART_PALETTE[i % CHART_PALETTE.length];
      const value = numberValue(row.value);
      const barH = scaleMax > 0 ? (value / scaleMax) * chartH : 0;
      const bx = chartX + i * barGroupW + (barGroupW - barW) / 2;
      const bty = bottomY - barH;

      if (barH > r * 2) {
        doc.roundedRect(bx, bty, barW, barH, r).fill(color);
        doc.rect(bx, bottomY - r, barW, r).fill(color);
      } else if (barH > 0) {
        doc.rect(bx, bty, barW, barH).fill(color);
      }

      // Value label — pill badge above bar
      const labelText = safeText(moneyCompact(value));
      const labelW = barW + 16;
      const labelX = bx - 8;
      const labelY = bty - 18;
      doc.roundedRect(labelX, labelY, labelW, 13, 6).fill(colors.primaryLight);
      doc.fillColor(colors.primaryDark).font('Helvetica-Bold').fontSize(7.5).text(
        labelText, labelX, labelY + 2.5, { width: labelW, align: 'center', lineBreak: false }
      );

      // X-axis name below baseline — a name wider than its column
      // ("Bougainvillea Amravati") wraps onto a second line.
      doc.fillColor(colors.muted).font('Helvetica').fontSize(7).text(
        safeText(row.name), bx - 8, bottomY + 7, { width: barW + 16, height: 18, align: 'center' }
      );
    });

    // Share pills — taller with more internal padding
    const pillsY = bottomY + 26;
    const pillGap = 8;
    const pillW = Math.floor((chartW - pillGap * (pillsPerRow - 1)) / pillsPerRow);
    chartRows.forEach((row, i) => {
      const color = row.color ?? CHART_PALETTE[i % CHART_PALETTE.length];
      const share = total ? Math.round((numberValue(row.value) / total) * 100) : 0;
      const px = chartX + (i % pillsPerRow) * (pillW + pillGap);
      const py = pillsY + Math.floor(i / pillsPerRow) * PILL_ROW_H;
      doc.fillColor(color).opacity(0.1).roundedRect(px, py, pillW, 17, 8).fill();
      doc.opacity(1);
      doc.roundedRect(px, py, pillW, 17, 8).strokeColor(color).lineWidth(0.5).stroke();
      doc.fillColor(color).font('Helvetica-Bold').fontSize(7);
      doc.text(fitText(safeText(`${row.name}  ${share}%`), pillW - 12), px + 6, py + 4.5, { width: pillW - 12, align: 'center', lineBreak: false });
    });

    doc.y = y + CARD_H + 6;
  }

  // Hotels stay listed at Rs. 0: they are open every day, so a zero means the
  // feed reported nothing — worth seeing, where an idle unit is simply left out.
  function revenueShareChart(dataRows, title, subtitle) {
    const entries = dataRows.map((row) => ({ name: row.unit, value: numberValue(row.revenueToday), keep: HOTEL_UNITS.includes(row.unit) }));
    donutChart(title, subtitle, entries, { accent: colors.primary });
  }

  function flagCell(label) {
    const normalized = String(label).includes('ACTION') ? 'ACTION' : String(label);
    const color = normalized === 'ACTION' ? colors.red : colors.green;
    return { text: normalized, color, bold: true };
  }

  function kpiTable(title, rows, options = {}) {
    const actualColumn = isWeekly ? 'Week' : 'Actual';
    const visibleRows = rows.filter((row) => !/\bytd\b|year\s*to\s*date/i.test(row?.name ?? ''));
    const tableOptions = { widths: [145, 86, 90, 90, 112] };
    sectionTitle(title, (options.note ? 20 : 0) + tablePreviewHeight(visibleRows, tableOptions));
    sourceNotice(options.note);
    table(
      ['KPI', actualColumn, 'Target', 'MTD', 'Status'],
      visibleRows.map((row) => {
        const target = aopTargetValue(row);
        const flag = calcFlag(row.actual, target, row.direction).label;
        return [stripToday(row.name), formatValue(row.actual, row.name), formatValue(target, row.name), formatValue(row.mtd, row.name), flagCell(flag)];
      }),
      tableOptions
    );
  }

  function sheetRef() {
    // Intentionally a no-op: source-sheet reference removed for a denser layout.
  }

  function hasSection(section) {
    return enabledSections.has(section);
  }

  function mailStatusCard(title, importedAt, revenue) {
    const noMail = !importedAt;
    const noSales = !noMail && numberValue(revenue) === 0;
    // mail received AND has sales → no card needed, show tables normally
    if (!noMail && !noSales) return false;
    ensureSpace(66);
    const y = doc.y;
    const x = 36;
    const H = 60;
    const accentColor = noMail ? colors.red : colors.amber;
    const message = noMail
      ? 'Report not uploaded — daily sales email not received'
      : 'Mail received — no sales recorded for this date';
    const status = noMail ? 'NO MAIL' : 'NO SALES';
    doc.roundedRect(x, y, width, H, 6).fill(colors.page);
    doc.roundedRect(x, y, width, H, 6).strokeColor(accentColor).lineWidth(0.5).stroke();
    doc.rect(x, y, 3, H).fill(accentColor);
    doc.roundedRect(x + 12, y + 14, 28, 28, 5).fill(noMail ? colors.redSoft : colors.amberSoft);
    doc.strokeColor(accentColor).lineWidth(1).moveTo(x + 16, y + 20).lineTo(x + 26, y + 30).lineTo(x + 36, y + 20).stroke();
    doc.fillColor(colors.ink).font('Helvetica-Bold').fontSize(9).text(safeText(title), x + 50, y + 12, { width: width - 60, lineBreak: false });
    const badgeW = doc.widthOfString(status) + 16;
    doc.roundedRect(x + 50, y + 26, badgeW, 12, 6).fill(noMail ? colors.redSoft : colors.amberSoft);
    doc.fillColor(accentColor).font('Helvetica-Bold').fontSize(7).text(status, x + 58, y + 29, { width: badgeW - 16, lineBreak: false });
    doc.fillColor(colors.muted).font('Helvetica').fontSize(7.5).text(safeText(message), x + 50, y + 42, { width: width - 60, lineBreak: false });
    doc.y = y + H + 6;
    return true;
  }

  decoratePage();

  // ── Shared data ──────────────────────────────────────────────────────────────
  const bankRowsRaw = data.bankPosition ?? [];
  const bankNet = (row) => String(row.netBalance ?? '').trim() !== ''
    ? numberValue(row.netBalance)
    : numberValue(row.actualBalance) + numberValue(row.fdTotal)
      - numberValue(row.chequesIssued) + numberValue(row.chequesInHand);
  const bankByUnit = new Map();
  for (const row of bankRowsRaw) {
    const unit = row.unit || 'Unspecified';
    const existing = bankByUnit.get(unit) ?? { unit, count: 0, actual: 0, fd: 0, issued: 0, hand: 0, net: 0 };
    existing.count += 1;
    existing.actual += numberValue(row.actualBalance);
    existing.fd += numberValue(row.fdTotal);
    existing.issued += numberValue(row.chequesIssued);
    existing.hand += numberValue(row.chequesInHand);
    existing.net += bankNet(row);
    bankByUnit.set(unit, existing);
  }
  const bankRows = [...bankByUnit.values()];
  const bankTotals = bankRows.reduce((acc, row) => {
    acc.actual += row.actual; acc.fd += row.fd; acc.issued += row.issued;
    acc.hand += row.hand; acc.net += row.net; return acc;
  }, { actual: 0, fd: 0, issued: 0, hand: 0, net: 0 });
  const pnl = pnlRows(data);
  const pnlTotals = pnl.reduce((acc, row) => {
    acc.revenue += numberValue(row.revenueToday); acc.purchases += numberValue(row.purchasesToday);
    acc.gp += row.grossProfit; acc.net += row.netProfit; return acc;
  }, { revenue: 0, purchases: 0, gp: 0, net: 0 });
  const settlement = settlementTotals(data);
  const settlementDiff = groupRevenue(data) - settlement.groupTotal;

  // ── Helper: render P&L table ─────────────────────────────────────────────────
  function renderPnlTable() {
    const fixedCostTotal = pnl.reduce((sum, row) => sum + numberValue(row.fixedCost), 0);
    const pnlTableRows = [
      ...pnl.map((row) => [row.unit, money(row.revenueToday), money(row.purchasesToday), money(row.grossProfit), { text: percent(row.gpPercent), color: row.gpPercent >= 0 ? colors.green : colors.red, bold: true }, money(row.fixedCost), { text: money(row.netProfit), color: row.netProfit >= 0 ? colors.green : colors.red, bold: true }]),
      [{ text: 'GROUP TOTAL', bold: true }, { text: money(pnlTotals.revenue), bold: true }, { text: money(pnlTotals.purchases), bold: true }, { text: money(pnlTotals.gp), bold: true }, '', { text: money(fixedCostTotal), bold: true }, { text: money(pnlTotals.net), bold: true, color: pnlTotals.net >= 0 ? colors.green : colors.red }]
    ];
    const pnlTableOptions = { widths: [86, 78, 78, 82, 45, 76, 78], fontSize: 6.8 };
    sectionTitle('Estimated P&L Summary', tablePreviewHeight(pnlTableRows, pnlTableOptions));
    table(['Unit', 'Revenue', 'Purchases', 'Gross Profit', 'GP%', 'Fixed Cost', 'Est. Net Profit'], pnlTableRows, pnlTableOptions);
  }

  // ── Helper: render flags table ───────────────────────────────────────────────
  function renderUnitRevenueHeader(unit) {
    const row = pnl.find((item) => item.unit === unit);
    const meta = UNIT_REVENUE_META[unit] ?? { title: unit, source: unit };
    hero(meta.title, meta.source, money(row?.revenueToday));
  }

  function renderFlags() {
    const flags = collectPdfFlags(data).filter((row) => row.flag === 'ACTION').slice(0, 16);
    const flagTableRows = flags.map((row) => [row.unit, stripToday(row.kpiName), formatValue(aopTargetValue(row), row.kpiName), formatValue(row.todayActual, row.kpiName), flagCell(row.flag), '']);
    if (!flagTableRows.length) return;
    const flagTableOptions = { widths: [78, 120, 62, 62, 72, 129], leftColumns: [1, 5], fontSize: 7 };
    sectionTitle('Action Flag Summary', tablePreviewHeight(flagTableRows, flagTableOptions));
    table(['Unit', 'KPI', 'Target', isWeekly ? 'Week' : 'Actual', 'Status', 'Action Required'], flagTableRows, flagTableOptions);
  }

  // ── Helper: render hotel section for a unit ──────────────────────────────────
  const tomorrowStr = (() => { const d = new Date(`${date}T00:00:00`); d.setDate(d.getDate() + 1); return d.toISOString().slice(0, 10); })();
  const dayAfterStr = (() => { const d = new Date(`${date}T00:00:00`); d.setDate(d.getDate() + 2); return d.toISOString().slice(0, 10); })();

  function renderHotelSections(unit, sectionNames, { requireValue = [], keepRows = [] } = {}) {
    const label = unit === 'CP NM' ? 'CP Navi Mumbai' : unit;
    const hotelRows = data.hotels ?? [];
    const hasValue = (row) => String(row.actual ?? '').trim() !== '' || String(row.mtd ?? '').trim() !== '';
    for (const section of sectionNames) {
      let rows = hotelRows.filter((row) => row.unit === unit && row.section === section);
      // Shared-schema sections list every unit's rows (CP NM has no Meeting Point /
      // Freakk / High Steaks) — for these sections only rows with data make the cut,
      // plus the unit's own outlets named in `keepRows`, which show even when blank.
      if (requireValue.includes(section)) rows = rows.filter((row) => hasValue(row) || keepRows.includes(row.name));
      const title = section === 'Forecast' ? `${label} - Forecast – ${niceDate(data.forecastDate ?? dayAfterStr)}` : `${label} - ${section}`;
      if (rows.length) kpiTable(title, rows);
    }
  }

  // ── Helper: render F&B outlet column chart ───────────────────────────────────
  function renderFnbOutletChart() {
    const outletRows = fnbOutletRows(data);
    if (outletRows.filter((e) => e.value > 0).length) {
      columnChart('F&B Outlet Sales', isWeekly ? 'Week-to-date outlet revenue' : 'Today outlet revenue', outletRows);
    }
  }

  // ── Helper: render SKU table ─────────────────────────────────────────────────
  function renderSkuTable() {
    const skuTableRows = (data.purosoulSku ?? []).map((row) => {
      const rawCl = String(row.clStock ?? '').trim();
      const clStock = rawCl !== '' ? rawCl : String(numberValue(row.produced) - numberValue(row.dispatched));
      return [row.sku, row.produced || '-', row.dispatched || '-', clStock || '-', row.mtd || '-'];
    });
    if (!skuTableRows.length) return;
    const skuOpts = { widths: [112, 94, 108, 108, 101] };
    sectionTitle('Purosoul - SKU Production & Dispatch', tablePreviewHeight(skuTableRows, skuOpts));
    table(['SKU', 'Produced', 'Dispatched', 'Closing Stock', 'MTD Dispatched'], skuTableRows, skuOpts);
  }

  // ── Helper: render Micky's Day End Report sections (data.mickysDayEnd) ───────
  // Mirrors the mail for the sections whose title matches `sectionPattern`: each
  // one's notes and tables in order. The standard PDF fonts have no ✓ / ✗ / ●
  // glyphs, so the importer's tone (from those marks) is shown as colour instead.
  function renderMickysDayEnd(report, sectionPattern) {
    const plain = (s) => String(s ?? '')
      .replace(/✓/g, 'OK')
      .replace(/✗/g, 'X')
      .replace(/●/g, '')
      .replace(/₹\s*/g, 'Rs. ')
      .replace(/\s+/g, ' ')
      .trim();
    const toneColor = { good: colors.green, bad: colors.red, critical: colors.red };

    for (const section of (report?.sections ?? []).filter((s) => sectionPattern.test(s.title))) {
      const blocks = section.blocks ?? [];
      const tables = blocks.filter((block) => block.type === 'table');
      const firstTable = tables[0];
      sectionTitle(`Micky's - ${plain(section.title)}`, firstTable ? 22 + 26 : 22);
      if (!tables.length) {
        for (const block of blocks) sourceNotice(plain(block.text));
        continue;
      }
      for (const block of blocks) {
        if (block.type === 'note') {
          sourceNotice(plain(block.text));
          continue;
        }
        const allRows = [...block.rows, ...(block.total ? [block.total] : [])];
        const numeric = (index) => index > 0 && allRows.some((row) => row[index]?.right);
        // First column (names) gets the most room; other columns grow with their
        // header ("New leads made / assigned (target 3)") so it fits on one line.
        const weights = block.columns.map((column, index) => (index === 0 ? 2.3 : Math.min(2.2, Math.max(1, column.length / 16))));
        const weightSum = weights.reduce((sum, w) => sum + w, 0);
        const widths = weights.map((w) => Math.floor((width * w) / weightSum));
        const fontSize = 7.2;
        doc.font('Helvetica').fontSize(fontSize);
        const pdfRows = allRows.map((row) => block.columns.map((_, index) => {
          const cell = row[index] ?? {};
          let text = plain(cell.text) || '-';
          let sub = plain(cell.sub);
          // A long remark ("₹37,99,593.00 past due date · advances …") splits at
          // its separators onto the caption line instead of overrunning the column.
          if (!sub && text.includes(' · ') && doc.widthOfString(safeText(text)) > widths[index] - 12) {
            const [head, ...rest] = text.split(' · ');
            text = head;
            sub = rest.join(' · ');
          }
          const color = cell.tone === 'critical' && !/critical/i.test(text) ? undefined : toneColor[cell.tone];
          return {
            text,
            sub,
            color,
            bold: Boolean(color) || (index > 0 && numeric(index)),
            subColor: cell.tone === 'critical' && !color ? colors.red : undefined
          };
        }));
        const subLines = pdfRows.some((row) => row.some((cell) => cell.sub));
        table(block.columns.map(plain), pdfRows, {
          widths,
          fontSize,
          subLines,
          rowHeight: subLines ? 25 : 20,
          leftColumns: block.columns.map((_, index) => index).filter((index) => !numeric(index)),
          footerRows: block.total ? [pdfRows.length - 1] : []
        });
      }
    }
  }

  // ── Helper: render settlement ────────────────────────────────────────────────
  function renderSettlement() {
    const unitRevenue = Object.fromEntries(pnl.map((r) => [r.unit, numberValue(r.revenueToday)]));
    const settlementRows = [
      ...settlementModes.map((mode) => [mode, ...UNITS.map((unit) => money(data.settlement?.[mode]?.[unit])), { text: money(settlement.rowTotals[mode]), bold: true }]),
      [{ text: 'Unit Total', bold: true }, ...UNITS.map((unit) => ({ text: money(settlement.unitTotals[unit]), bold: true })), { text: money(settlement.groupTotal), bold: true }],
      [{ text: 'Revenue Actual', color: colors.muted }, ...UNITS.map((unit) => ({ text: money(unitRevenue[unit] ?? 0), color: colors.muted })), { text: money(groupRevenue(data)), color: colors.muted }],
    ];
    // Unit columns share the width left after the Mode and Group Total columns, so
    // adding a unit to UNITS reflows the table instead of pushing it off the page.
    const unitColumnWidth = Math.floor((width - 84 - 70) / UNITS.length);
    const settlementOptions = { widths: [84, ...UNITS.map(() => unitColumnWidth), 70], fontSize: 6.3, leftColumns: [0] };
    sectionTitle('Settlement Summary', tablePreviewHeight(settlementRows, settlementOptions));
    table(['Mode', ...UNITS, 'Group Total'], settlementRows, settlementOptions);
    ensureSpace(62);
    summaryCards([
      { label: 'Total Revenue', value: money(groupRevenue(data)), tone: colors.navy },
      { label: 'Total Settled', value: money(settlement.groupTotal), tone: colors.green },
      { label: 'Difference', value: money(settlementDiff), tone: settlementDiff === 0 ? colors.green : colors.red },
      { label: 'Status', value: settlementDiff === 0 ? 'MATCHED' : 'MISMATCH', tone: settlementDiff === 0 ? colors.green : colors.red }
    ]);
  }

  if (!isWeekly) {
    // ════════════════════════════════════════════════════════════
    // DAILY — matches dashboard daily tab order
    // ════════════════════════════════════════════════════════════

    // 1. Bank Position
    if (hasSection('bank')) {
      const bankTableRows = [
        ...bankRows.map((row) => [
          row.unit,
          { text: money(row.actual), color: row.actual < 0 ? colors.red : undefined },
          { text: money(row.fd), color: row.fd < 0 ? colors.red : undefined },
          { text: money(row.issued), color: row.issued < 0 ? colors.red : undefined },
          { text: money(row.hand), color: row.hand < 0 ? colors.red : undefined },
          { text: money(row.net), color: row.net > 0 ? colors.green : row.net < 0 ? colors.red : colors.subtle, bold: row.net !== 0 },
        ]),
        [{ text: 'GROUP TOTAL', bold: true }, { text: money(bankTotals.actual), bold: true, color: bankTotals.actual < 0 ? colors.red : undefined }, { text: money(bankTotals.fd), bold: true, color: bankTotals.fd < 0 ? colors.red : undefined }, { text: money(bankTotals.issued), bold: true, color: bankTotals.issued < 0 ? colors.red : undefined }, { text: money(bankTotals.hand), bold: true, color: bankTotals.hand < 0 ? colors.red : undefined }, { text: money(bankTotals.net), bold: true, color: bankTotals.net >= 0 ? colors.green : colors.red }]
      ];
      const bankTableOptions = { widths: [126, 78, 62, 78, 78, 101], fontSize: 6.7 };
      sectionTitle('Bank Position', tablePreviewHeight(bankTableRows, bankTableOptions));
      table(['Unit', 'Actual Balance', 'FD / OD Limit', 'Cheques Issued', 'Cheques in Hand', 'Net Available'], bankTableRows, bankTableOptions);
    }

    // 2. Unit-wise Revenue Share donut
    if (hasSection('pnl')) revenueShareChart(pnl, 'Unit-wise Revenue Share', 'Revenue contribution by unit - today');

    // 4. CP Nagpur: Room Revenue & Occupancy → Forecast → Banquets → Banquet Function Lists
    if (hasSection('hotels')) {
      renderUnitRevenueHeader('CP Nagpur');
      renderHotelSections('CP Nagpur', ['Room Revenue & Occupancy', 'Forecast', 'Banquets']);
      for (const list of [
        { title: `CP Nagpur - Banquet Function List Today – ${niceDate(data.banquetTodayDate ?? tomorrowStr)}`, rows: data.banquetToday ?? [] },
        { title: `CP Nagpur - Banquet Function List Tomorrow – ${niceDate(data.banquetTomorrowDate ?? dayAfterStr)}`, rows: data.banquetTomorrow ?? [] }
      ]) {
        const banqRows = list.rows.map((row) => [
          String(row.marketSegment ?? '-'),
          String(row.pax ?? '-'),
          String(row.venue ?? '-'),
          String(row.session ?? '-'),
          row.revenue ? money(row.revenue) : '-',
          String(row.notes ?? '-')
        ]);
        const banqOpts = { widths: [110, 40, 90, 70, 80, 133], fontSize: 7, leftColumns: [0, 2, 3, 5] };
        const totalRevenue = list.rows.reduce((sum, row) => sum + numberValue(row.revenue), 0);
        sectionTitle(list.title, tablePreviewHeight(banqRows, banqOpts), totalRevenue > 0 ? `Total Revenue: ${money(totalRevenue)}` : '');
        if (banqRows.length) {
          table(['Party / Client', 'Pax', 'Hall/Venue', 'Session', 'Revenue', 'Notes'], banqRows, banqOpts);
        }
      }
    }

    // 5. CP NM: Room Revenue & Occupancy → Forecast → F&B Outlets → Banquets (banquet
    //    revenue from its night-audit mails, Dec 2026 on)
    if (hasSection('hotels')) {
      renderUnitRevenueHeader('CP NM');
      renderHotelSections('CP NM', CP_NM_DAILY_SECTIONS, CP_NM_SECTION_ROWS);
    }

    // 5b. CP Amravati (the hotel's night-audit mails): Room Revenue & Occupancy →
    //     F&B Outlets → Banquets. Always rendered, like the other
    //     hotels — blank until the day's mail lands.
    if (hasSection('hotels')) {
      renderUnitRevenueHeader('CP Amravati');
      renderHotelSections('CP Amravati', AMRAVATI_SECTIONS, AMRAVATI_SECTION_ROWS);
    }

    // 6. F&B Outlet Sales column chart
    if (hasSection('fnb')) renderFnbOutletChart();

    // 7. Micky's: revenue from the Tally daily sales mail — the Orders & Revenue
    //    table, a red card while that mail is missing, an amber one when it came
    //    with no sales — then Sales Executive KPI from the Day End Report mail.
    if (hasSection('mickys')) {
      renderUnitRevenueHeader("Micky's");
      const mickysRows = mickysFlashRows(data.mickys);
      const mickysImportedAt = data.importSource?.mickysSalesImportedAt;
      if (!mickysImportedAt) {
        mailStatusCard("Micky's by CP Foods", null, 0);
      } else {
        // Leads Pipeline came from the CRM Daily Report mail, retired Oct 2026.
        const leadsRows = mickysRows.filter((row) => row.section === 'Leads Pipeline');
        if (leadsRows.length) kpiTable("Micky's - Leads Pipeline", leadsRows);
        const orderRows = mickysRows.filter((row) => row.section === 'Orders & Revenue');
        const orderRevenue = numberValue(revenueFor(orderRows));
        if (orderRevenue > 0) {
          if (orderRows.length) kpiTable("Micky's - Orders & Revenue", orderRows);
        } else {
          mailStatusCard("Micky's - Orders & Revenue", mickysImportedAt, 0);
        }
      }
      renderMickysDayEnd(data.mickysDayEnd, MICKYS_FLASH_MAIL_SECTIONS);
    }

    // 8. Purosoul sections + SKU
    if (hasSection('purosoul')) {
      renderUnitRevenueHeader('Purosoul');
      const purosoulRows = data.purosoul ?? [];
      const purosoulImportedAt = data.importSource?.purosoulSalesImportedAt;
      const purosoulRevenue = revenueFor(purosoulRows);
      if (purosoulImportedAt && numberValue(purosoulRevenue) > 0) {
        for (const section of [...new Set(purosoulRows.map((row) => row.section))]) {
          const rows = purosoulRows.filter((row) => (
            row.section === section
            && !(section === 'Revenue & Cost' && HIDDEN_PUROSOUL_REVENUE_COST_ROWS.has(row.name))
          ));
          if (rows.length) kpiTable(`Purosoul - ${section}`, rows);
        }
        renderSkuTable();
      } else {
        mailStatusCard('Purosoul', purosoulImportedAt, 0);
      }
    }

  } else {
    // ════════════════════════════════════════════════════════════
    // WEEKLY — matches dashboard weekly tab order
    // ════════════════════════════════════════════════════════════

    // 1. P&L table
    if (hasSection('pnl')) renderPnlTable();

    // 2. Action Flag Summary
    if (hasSection('flags')) renderFlags();

    // 3. Unit-wise Revenue Share donut
    if (hasSection('pnl')) revenueShareChart(pnl, 'Unit-wise Revenue Share', 'Revenue contribution by unit - week to date');

    // 4. CP Nagpur: Room Revenue & Occupancy → F&B Outlets → Banquets → SOB → MS
    if (hasSection('hotels')) {
      renderUnitRevenueHeader('CP Nagpur');
      renderHotelSections('CP Nagpur', ['Room Revenue & Occupancy', 'F&B Outlets', 'Banquets']);
      const cpnMix = week?.occupancyMix?.['CP Nagpur'];
      if (cpnMix) {
        const sobRows = (cpnMix.sbo ?? []).map((r) => ({ name: r.name, value: r.revenue })).filter((r) => r.value > 0);
        const msRows  = (cpnMix.segment ?? []).map((r) => ({ name: r.name, value: r.revenue })).filter((r) => r.value > 0);
        const cpnCoverage = mixCoverageNote(cpnMix, week);
        donutChartPair(
          { title: 'CP Nagpur: Source of Business', subtitle: `Week-to-date room source mix${cpnCoverage}`, entries: sobRows },
          { title: 'CP Nagpur: Market Segment', subtitle: `Week-to-date room segment mix${cpnCoverage}`, entries: msRows }
        );
      }
    }

    // 5. CP NM: Room Revenue & Occupancy → Market Segment (no Source of Business —
    //    the Market Analysis Comparison Report carries Market Segment only)
    if (hasSection('hotels')) {
      renderUnitRevenueHeader('CP NM');
      renderHotelSections('CP NM', CP_NM_WEEKLY_SECTIONS, CP_NM_SECTION_ROWS);
      const cpNmMix = week?.occupancyMix?.['CP NM'];
      if (cpNmMix) {
        const msRows = (cpNmMix.segment ?? []).map((r) => ({ name: r.name, value: r.revenue })).filter((r) => r.value > 0);
        const cpNmCoverage = mixCoverageNote(cpNmMix, week);
        donutChart('CP NM: Market Segment', `Week-to-date room segment mix${cpNmCoverage}`, msRows);
      }
    }

    // 5b. CP Amravati: Room Revenue & Occupancy → F&B Outlets → Banquets (no
    //     occupancy-mix feed)
    if (hasSection('hotels')) {
      renderUnitRevenueHeader('CP Amravati');
      renderHotelSections('CP Amravati', AMRAVATI_SECTIONS, AMRAVATI_SECTION_ROWS);
    }

    // 6. F&B Outlet Sales column chart
    if (hasSection('fnb')) renderFnbOutletChart();

    // 7. Pablo sections
    if (hasSection('fnb')) {
      const pabloRows = data.fnb?.Pablo ?? [];
      renderUnitRevenueHeader('Pablo');
      for (const section of [...new Set(pabloRows.map((row) => row.section))]) {
        kpiTable(`Pablo - ${section}`, pabloRows.filter((row) => row.section === section));
      }
    }

    // 8. Dali sections
    if (hasSection('fnb')) {
      const daliRows = data.fnb?.Dali ?? [];
      renderUnitRevenueHeader('Dali');
      for (const section of [...new Set(daliRows.map((row) => row.section))]) {
        kpiTable(`Dali - ${section}`, daliRows.filter((row) => row.section === section));
      }
    }

    // 9. Rabbit sections (excluding Cost — matches dashboard filter)
    if (hasSection('rabbits')) {
      const rabbitRows = (data.rabbits ?? []).filter((row) => row.section !== 'Cost');
      renderUnitRevenueHeader('Rabbit');
      for (const section of [...new Set(rabbitRows.map((row) => row.section))]) {
        kpiTable(`Rabbit - ${section}`, rabbitRows.filter((row) => row.section === section));
      }
    }

    // 9b. CP Delivery sections (Ciferon home-delivery summary) — rendered like
    // Rabbit; skipped entirely for weeks with no CP Delivery data (the unit was
    // added Aug 2026, so earlier weeks would only show blank tables).
    if (hasSection('cpDelivery')) {
      const cpDeliveryRows = data.cpDelivery ?? [];
      if (cpDeliveryRows.some((row) => String(row.actual ?? '').trim() !== '')) {
        renderUnitRevenueHeader('CP Delivery');
        for (const section of [...new Set(cpDeliveryRows.map((row) => row.section))]) {
          kpiTable(`CP Delivery - ${section}`, cpDeliveryRows.filter((row) => row.section === section));
        }
      }
    }

    // 10. Micky's sections — Order Revenue (Tally) and Sales Executive KPI
    if (hasSection('mickys')) {
      const mickysRows = mickysFlashRows(data.mickys);
      renderUnitRevenueHeader("Micky's");
      for (const section of [...new Set(mickysRows.map((row) => row.section))]) {
        kpiTable(`Micky's - ${section}`, mickysRows.filter((row) => row.section === section));
      }
    }

    // 11. Purosoul sections + SKU
    if (hasSection('purosoul')) {
      const purosoulRows = data.purosoul ?? [];
      renderUnitRevenueHeader('Purosoul');
      for (const section of [...new Set(purosoulRows.map((row) => row.section))]) {
        const rows = purosoulRows.filter((row) => (
          row.section === section
          && !(section === 'Revenue & Cost' && HIDDEN_PUROSOUL_REVENUE_COST_ROWS.has(row.name))
        ));
        if (rows.length) kpiTable(`Purosoul - ${section}`, rows);
      }
      renderSkuTable();
    }

    // 12. Settlement Summary
    if (hasSection('settlement')) renderSettlement();
  }

  return doc;
}

function revenueFor(rows) {
  const revenueRow = rows.find((row) => /total revenue|gross sales|order revenue|revenue today/i.test(row.name));
  return revenueRow?.actual ?? 0;
}

function fnbOutletRows(data) {
  const configs = [
    { name: 'High Steaks', rows: data.hotels ?? [], kpi: 'High Steaks Revenue', color: colors.primary },
    { name: 'Meeting Point', rows: data.hotels ?? [], kpi: 'Meeting Point Revenue', color: '#6f3d74' },
    { name: 'Dali', rows: data.fnb?.Dali ?? [], kpi: 'Gross Sales', color: '#9a5a00' },
    { name: 'Pablo', rows: data.fnb?.Pablo ?? [], kpi: 'Gross Sales', color: '#0f9487' },
    { name: 'Freakk', rows: data.hotels ?? [], kpi: 'Freakk Revenue', color: colors.red },
    // CP Amravati's restaurant (Bougainvillea Food in the night audit). `unit` keeps it apart from
    // the other hotels' Bougainvillea rows; `keep` holds its place in the chart on
    // a day the feed reports Rs. 0, so the outlet never silently drops out.
    { name: 'Bougainvillea Amravati', rows: data.hotels ?? [], unit: 'CP Amravati', kpi: 'Bougainvillea Revenue', color: '#3f6fb5', keep: true }
  ];
  return configs.map((config) => ({
    name: config.name,
    color: config.color,
    keep: config.keep,
    value: config.rows
      .filter((row) => row.name === config.kpi && (!config.unit || row.unit === config.unit))
      .reduce((sum, row) => sum + numberValue(row.actual), 0)
  })).sort((a, b) => b.value - a.value);
}
