// Safe CSV / TSV output. Text cells that a spreadsheet would run as a formula (starting with = + - @ tab or CR) get a
// leading apostrophe; plain numbers are left alone. Pure.

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
const FORMULA = /^[=+\-@\t\r]/;

/** The text of one cell with formula starts defused (numbers and plain-number strings unchanged). */
export function cellText(x) {
	if (x === null || x === undefined) return '';
	if (typeof x === 'number') return Number.isFinite(x) ? String(x) : '';
	const s = String(x);
	return FORMULA.test(s) && !NUMBER.test(s) ? `'${s}` : s;
}

/** One CSV cell: defused and quoted when needed (always when `always`). */
export function csvCell(x, always = false) {
	const s = cellText(x);
	return always || /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One CSV line (no line end). `quoted` lists column indexes always quoted (text columns). */
export function csvRow(cells, quoted = []) {
	return cells.map((c, i) => csvCell(c, quoted.includes(i) && typeof c !== 'number')).join(',');
}

/** One TSV line for the clipboard: defused, tabs and line breaks become spaces. */
export function tsvRow(cells) {
	return cells.map((c) => cellText(c).replace(/[\t\r\n]+/g, ' ')).join('\t');
}

/** A '# ' comment line with line breaks removed. */
export function safeComment(text) {
	return '# ' + String(text ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ');
}
