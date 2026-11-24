// Micky's on the flash dashboard (Nov 2026): revenue is the Tally daily sales
// mail's Order Revenue row, and of the Day End Report mail only Sales Executive
// KPI is shown. The mail's sales, collection, receivables and stock figures come
// from the CRM's own Tally sync; by the mail's own note its last push was 9-10 Oct
// 2026, and it has shown zero sales and frozen balances since. They are still
// imported and stay on the Micky's page; widen the pattern (or drop a row name
// below) to bring one back. Mirrors backend/src/reportPdf.js.
export const MICKYS_FLASH_MAIL_SECTIONS = /executive/i;

const DAY_END_MONEY_ROWS = new Set(['Orders Received', 'Orders Dispatched', 'Collection Received', 'Outstanding Receivables', 'Closing Stock Value']);

export function mickysFlashRows(rows = []) {
  return rows.filter((row) => !DAY_END_MONEY_ROWS.has(row.name));
}
