// Inline markup of a note line: **bold**, *italic*, [text](https://…). Pure and linear-time (hostile text cannot make
// it slow): one pass with precomputed "next character" tables instead of repeated regex searches.
// Tokens: { type: 'text', text } | { type: 'strong' | 'em', children } | { type: 'link', href, children }
// | { type: 'fnref', label } ([^label]) | { type: 'fninline', text } (^[text]): references, numbered by footnotes.js.

/** Lines longer than this are shown as plain text. */
export const MAX_LINE = 2000;

/** An http or https URL, else null. */
export function safeUrl(s) {
	try {
		const u = new URL(s);
		return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
	} catch {
		return null;
	}
}

const isSpace = (c) => c === undefined || /\s/.test(c);
const isWord = (c) => c !== undefined && /\w/.test(c);

/** next[i] = first index >= i where test(s[k]) holds, else s.length. */
function nextTable(s, test) {
	const n = s.length;
	const out = new Int32Array(n + 1);
	out[n] = n;
	for (let i = n - 1; i >= 0; i--) out[i] = test(s[i]) ? i : out[i + 1];
	return out;
}

/** Parse one line into tokens. */
export function parseInline(line) {
	const s = String(line ?? '');
	if (!s) return [];
	if (s.length > MAX_LINE) return [{ type: 'text', text: s }];
	const n = s.length;
	const star = nextTable(s, (c) => c === '*');
	const close = nextTable(s, (c) => c === ']');
	const paren = nextTable(s, (c) => c === ')');
	const space = nextTable(s, (c) => /\s/.test(c));
	// Bold closers: j with s[j] s[j+1] === '**' and s[j-1] not a space; nextCloser[i] = first such j >= i.
	const closer = new Int32Array(n + 1);
	closer[n] = n;
	for (let j = n - 1; j >= 0; j--) closer[j] = (j > 0 && s[j] === '*' && s[j + 1] === '*' && !isSpace(s[j - 1])) ? j : closer[j + 1];

	/** Token starting at i before b, or null: { tok, end }. fresh = i is where the last token ended. */
	function at(i, fresh, b) {
		const c = s[i];
		// References in the forum's syntax: [^label] and ^[inline note].
		if (c === '[' && s[i + 1] === '^') {
			const k = close[i + 2];
			const label = s.slice(i + 2, k);
			if (k > i + 2 && k < b && label.length <= 60 && !/\s/.test(label) && s[k + 1] !== ':') return { tok: { type: 'fnref', label }, end: k + 1 };
		}
		if (c === '^') {
			if (s[i + 1] !== '[') return null;
			const k = close[i + 2];
			if (k > i + 2 && k < b) return { tok: { type: 'fninline', text: s.slice(i + 2, k) }, end: k + 1 };
			return null;
		}
		if (c === '[') {
			const k = close[i + 1];
			if (k >= i + 2 && k + 1 < b && s[k + 1] === '(') {
				const m = paren[k + 2];
				if (m >= k + 3 && m < b && space[k + 2] > m) {
					const url = safeUrl(s.slice(k + 2, m));
					const tok = url ? { type: 'link', href: url, children: parse(i + 1, k) } : { type: 'text', text: s.slice(i, m + 1) };
					return { tok, end: m + 1 };
				}
			}
			return null;
		}
		if (c !== '*') return null;
		if (s[i + 1] === '*') {
			if (i + 2 < b && !isSpace(s[i + 2])) {
				const j = closer[i + 3];
				if (j + 1 < b) return { tok: { type: 'strong', children: parse(i + 2, j) }, end: j + 2 };
			}
			return null;
		}
		if ((fresh || (s[i - 1] !== '*' && !isWord(s[i - 1]))) && i + 1 < b && !isSpace(s[i + 1])) {
			const k = star[i + 1];
			if (k < b && !isSpace(s[k - 1]) && (k + 1 === b || s[k + 1] !== '*')) return { tok: { type: 'em', children: parse(i + 1, k) }, end: k + 1 };
		}
		return null;
	}

	/** Tokens of s[a, b). */
	function parse(a, b) {
		const out = [];
		let textFrom = a;
		let i = a;
		while (i < b) {
			const c = s[i];
			const hit = c === '[' || c === '*' || c === '^' ? at(i, i === textFrom, b) : null;
			if (!hit) {
				i++;
				continue;
			}
			if (i > textFrom) out.push({ type: 'text', text: s.slice(textFrom, i) });
			out.push(hit.tok);
			i = textFrom = hit.end;
		}
		if (b > textFrom) out.push({ type: 'text', text: s.slice(textFrom, b) });
		return out;
	}

	return parse(0, n);
}

/** Plain text of tokens (for tests and screen readers). */
export function tokensText(tokens) {
	return tokens.map((t) => (t.type === 'text' ? t.text : t.type === 'fnref' ? `[^${t.label}]` : t.type === 'fninline' ? `^[${t.text}]` : tokensText(t.children))).join('');
}
