// Pure media-time helpers for the Lab: capture time from EXIF / ISO-BMFF (MP4, MOV, HEIC) / file name, time shifts,
// nearest item to a chart time, and marker clustering. No DOM, no fetch, no clock. Times are epoch ms, shifts seconds.
// Every binary read is bounds-checked: malformed or truncated input yields null, never an exception.

const PROBE = 256 * 1024;
const MAC_EPOCH_MS = Date.UTC(1904, 0, 1);
const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1', 'avif', 'avis']);
const VIDEO_FIRST_BOXES = new Set(['moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const TIFF_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8, 13: 4 };
const UTF8 = new TextDecoder();
const APPLE_DATE_KEY = 'com.apple.quicktime.creationdate';

// ---------- byte reading ----------

function toU8(x) {
	if (x instanceof Uint8Array) return x;
	if (x instanceof ArrayBuffer) return new Uint8Array(x);
	if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
	return null;
}

function isBytes(x) {
	return x instanceof ArrayBuffer || ArrayBuffer.isView(x);
}

// Readers return -1 (or '') when the read would cross end or the buffer, so callers test one value.
function u16(b, o, le, end = b.length) {
	if (o < 0 || o + 2 > end || o + 2 > b.length) return -1;
	return le ? b[o] | b[o + 1] << 8 : b[o] << 8 | b[o + 1];
}

function u32(b, o, le, end = b.length) {
	if (o < 0 || o + 4 > end || o + 4 > b.length) return -1;
	return le
		? (b[o] | b[o + 1] << 8 | b[o + 2] << 16) + b[o + 3] * 0x1000000
		: b[o] * 0x1000000 + (b[o + 1] << 16 | b[o + 2] << 8 | b[o + 3]);
}

function u64(b, o, end = b.length) {
	const hi = u32(b, o, false, end), lo = u32(b, o + 4, false, end);
	return hi < 0 || lo < 0 ? -1 : hi * 4294967296 + lo;
}

// Big-endian unsigned integer of n bytes (0, 4 or 8, as ISO-BMFF iloc allows); -1 when unreadable.
function uN(b, o, n, end) {
	if (n === 0) return 0;
	if (n === 4) return u32(b, o, false, end);
	if (n === 8) return u64(b, o, end);
	return -1;
}

function fourcc(b, o, end = b.length) {
	if (o < 0 || o + 4 > end || o + 4 > b.length) return '';
	return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}

function isTiffAt(b, p) {
	return p >= 0 && p + 8 <= b.length && (
		(b[p] === 0x49 && b[p + 1] === 0x49 && b[p + 2] === 0x2a && b[p + 3] === 0) ||
		(b[p] === 0x4d && b[p + 1] === 0x4d && b[p + 2] === 0 && b[p + 3] === 0x2a));
}

function isExifHeaderAt(b, p) {
	return fourcc(b, p) === 'Exif' && b[p + 4] === 0 && b[p + 5] === 0 && isTiffAt(b, p + 6);
}

// ---------- dates ----------

function daysIn(y, m) {
	return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// Wall-clock fields as if UTC, or null when any field is out of range.
function wallMs(y, mo, d, h, mi, s, ms, yMin, yMax) {
	if (!(y >= yMin && y <= yMax && mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn(y, mo))) return null;
	if (!(h >= 0 && h <= 23 && mi >= 0 && mi <= 59 && s >= 0 && s <= 59)) return null;
	return Date.UTC(y, mo - 1, d, h, mi, s, ms);
}

function fracMs(digits) {
	return digits ? +digits.slice(0, 3).padEnd(3, '0') : 0;
}

function zoneMin(z) {
	if (/^z$/i.test(z)) return 0;
	const m = /^([+-])(\d\d):?(\d\d)$/.exec(z);
	if (!m || +m[2] > 23 || +m[3] > 59) return null;
	return (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]);
}

// ISO 8601 date-time that carries a zone ('2026-12-04T14:32:10+0000', '...+01:00', '...Z'); null without a zone.
function isoMs(s) {
	if (typeof s !== 'string') return null;
	const m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d)(?:[.,](\d+))?)?\s*(Z|[+-]\d\d:?\d\d)$/i.exec(s.trim());
	if (!m) return null;
	const wall = wallMs(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0), fracMs(m[7]), 1904, 2999);
	const z = zoneMin(m[8]);
	return wall === null || z === null ? null : wall - z * 60000;
}

// EXIF 'YYYY:MM:DD HH:MM:SS' as wall-clock ms (as if UTC), or null for blanks such as '0000:00:00 00:00:00'.
function exifWallMs(s) {
	const m = /^(\d{4}):(\d\d):(\d\d)[ T](\d\d):(\d\d):(\d\d)$/.exec(s || '');
	return m ? wallMs(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6], 0, 1900, 2999) : null;
}

// ---------- TIFF / EXIF ----------

function readIfd(c, off) {
	if (off < 0) return null;
	const p = c.t + off;
	const n = u16(c.b, p, c.le, c.end);
	if (n < 0 || p + 2 + n * 12 > c.end) return null;
	const map = new Map();
	for (let i = 0; i < n; i++) {
		const e = p + 2 + i * 12;
		map.set(u16(c.b, e, c.le), { type: u16(c.b, e + 2, c.le), count: u32(c.b, e + 4, c.le), e });
	}
	return map;
}

// Where a tag's value lies: { at, n } (n = byte length), or null if it falls outside the TIFF block.
function valueAt(c, ifd, tag) {
	const ent = ifd && ifd.get(tag);
	if (!ent || !TIFF_SIZES[ent.type] || ent.count < 1) return null;
	const n = TIFF_SIZES[ent.type] * ent.count;
	let at = ent.e + 8;
	if (n > 4) {
		const off = u32(c.b, at, c.le, c.end);
		if (off < 0) return null;
		at = c.t + off;
	}
	return at + n <= c.end ? { at, n, type: ent.type } : null;
}

function tagStr(c, ifd, tag) {
	const v = valueAt(c, ifd, tag);
	if (!v || (v.type !== 2 && v.type !== 7)) return null;
	let s = '';
	for (let i = 0; i < v.n && c.b[v.at + i] !== 0; i++) s += String.fromCharCode(c.b[v.at + i]);
	s = s.trim();
	return s || null;
}

function tagInt(c, ifd, tag) {
	const v = valueAt(c, ifd, tag);
	if (!v) return null;
	if (v.type === 1) return c.b[v.at];
	if (v.type === 3) return u16(c.b, v.at, c.le, c.end);
	if (v.type === 4 || v.type === 13) return u32(c.b, v.at, c.le, c.end);
	return null;
}

// Date tag, its offset tag and its sub-second tag, in order of preference; the last date lives in IFD0.
const DATE_TAGS = [[0x9003, 0x9011, 0x9291, false], [0x9004, 0x9012, 0x9292, false], [0x0132, 0x9010, 0x9290, true]];

function parseTiff(b, t, end) {
	end = Math.min(end, b.length);
	if (!isTiffAt(b, t) || t + 8 > end) return null;
	const c = { b, t, end, le: b[t] === 0x49 };
	const ifd0 = readIfd(c, u32(b, t + 4, c.le, end));
	if (!ifd0) return null;
	let exif = null;
	const ptr = tagInt(c, ifd0, 0x8769);
	if (ptr !== null) {
		exif = readIfd(c, ptr);
		if (!exif) return null;
	}
	const out = { dateTimeOriginal: null, offset: null, subSec: null, orientation: null, w: null, h: null };
	for (const [dt, ot, st, inIfd0] of DATE_TAGS) {
		const s = tagStr(c, inIfd0 ? ifd0 : exif, dt);
		if (exifWallMs(s) === null) continue;
		out.dateTimeOriginal = s;
		const off = tagStr(c, exif, ot);
		out.offset = off && /^[+-]\d\d:\d\d$/.test(off) && zoneMin(off) !== null ? off : null;
		const sub = /^\d+/.exec(tagStr(c, exif, st) || '');
		out.subSec = sub ? fracMs(sub[0]) : null;
		break;
	}
	const o = tagInt(c, ifd0, 0x0112);
	out.orientation = o >= 1 && o <= 8 ? o : null;
	out.w = tagInt(c, exif, 0xa002) || null;
	out.h = tagInt(c, exif, 0xa003) || null;
	return out;
}

function jpegExif(b) {
	let p = 2, tiff = null, sof = null;
	while (p + 4 <= b.length && b[p] === 0xff) {
		const m = b[p + 1];
		if (m === 0xff) { p++; continue; }
		if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { p += 2; continue; }
		if (m === 0xd9 || m === 0xda) break;
		const len = u16(b, p + 2, false);
		const s = p + 4, e = p + 2 + len;
		if (len < 2) break;
		if (m === 0xe1 && !tiff && isExifHeaderAt(b, s)) {
			if (e > b.length) return null;
			tiff = [s + 6, e];
		} else if (SOF.has(m) && !sof && len >= 7 && e <= b.length) {
			sof = { h: u16(b, s + 1, false), w: u16(b, s + 3, false) };
		}
		p = e;
	}
	if (!tiff) return sof ? { dateTimeOriginal: null, offset: null, subSec: null, orientation: null, w: sof.w || null, h: sof.h || null } : null;
	const r = parseTiff(b, tiff[0], tiff[1]);
	if (r && sof) {
		r.w = r.w || sof.w || null;
		r.h = r.h || sof.h || null;
	}
	return r;
}

function webpExif(b) {
	let p = 12;
	while (p + 8 <= b.length) {
		const size = u32(b, p + 4, true);
		const s = p + 8, e = s + size;
		if (fourcc(b, p) === 'EXIF') {
			if (e > b.length) return null;
			return parseTiff(b, isExifHeaderAt(b, s) ? s + 6 : s, e);
		}
		p = e + (size & 1);
	}
	return null;
}

// ---------- ISO-BMFF ----------

// Child boxes of [start, end). A box running past end (the probe slice cut the file) is returned clipped and ends the list.
function boxes(b, start, end) {
	end = Math.min(end, b.length);
	const out = [];
	let p = start;
	while (p >= 0 && p + 8 <= end) {
		let size = u32(b, p, false, end), hdr = 8;
		if (size === 1) {
			size = u64(b, p + 8, end);
			hdr = 16;
		} else if (size === 0) size = end - p;
		if (size < hdr) break;
		out.push({ type: fourcc(b, p + 4), start: p, body: p + hdr, end: Math.min(p + size, end) });
		if (p + size > end) break;
		p += size;
	}
	return out;
}

function child(b, box, type) {
	return box ? boxes(b, box.body, box.end).find((x) => x.type === type) || null : null;
}

function brands(b) {
	const ftyp = fourcc(b, 4) === 'ftyp' ? boxes(b, 0, b.length)[0] : null;
	if (!ftyp) return null;
	const out = [fourcc(b, ftyp.body)];
	for (let p = ftyp.body + 8; p + 4 <= ftyp.end; p += 4) out.push(fourcc(b, p));
	return out;
}

function isHeif(b) {
	const br = brands(b);
	return !!br && br.some((x) => HEIF_BRANDS.has(x));
}

// HEIF: meta/iinf names the 'Exif' item, meta/iloc says where it is. The item is
// [u32 offset to TIFF header][...'Exif\0\0'][TIFF]. Falls back to scanning for 'Exif\0\0' + a TIFF header.
function heifExif(b) {
	const meta = boxes(b, 0, b.length).find((x) => x.type === 'meta');
	const loc = meta && heifExifItem(b, { type: 'meta', body: meta.body + 4, end: meta.end });
	if (loc) {
		const skip = u32(b, loc.at, false, loc.end);
		const t = loc.at + 4 + skip;
		if (skip >= 0 && isTiffAt(b, t)) return parseTiff(b, t, loc.end);
	}
	for (let p = 0; p + 14 <= b.length; p++) if (b[p] === 0x45 && isExifHeaderAt(b, p)) return parseTiff(b, p + 6, b.length);
	return null;
}

function heifExifItem(b, meta) {
	const iinf = child(b, meta, 'iinf');
	if (!iinf) return null;
	const iv = b[iinf.body];
	let id = -1;
	for (const infe of boxes(b, iinf.body + (iv === 0 ? 6 : 8), iinf.end)) {
		if (infe.type !== 'infe') continue;
		const v = b[infe.body];
		if (v !== 2 && v !== 3) continue;
		const idLen = v === 2 ? 2 : 4;
		if (fourcc(b, infe.body + 4 + idLen + 2, infe.end) === 'Exif') {
			id = v === 2 ? u16(b, infe.body + 4, false, infe.end) : u32(b, infe.body + 4, false, infe.end);
			break;
		}
	}
	const iloc = child(b, meta, 'iloc');
	if (id < 0 || !iloc) return null;
	const e = iloc.end, v = b[iloc.body];
	if (v > 2 || iloc.body + 8 > e) return null;
	const offSize = b[iloc.body + 4] >> 4, lenSize = b[iloc.body + 4] & 15;
	const baseSize = b[iloc.body + 5] >> 4, idxSize = v ? b[iloc.body + 5] & 15 : 0;
	let p = iloc.body + 6;
	const n = v < 2 ? u16(b, p, false, e) : u32(b, p, false, e);
	p += v < 2 ? 2 : 4;
	for (let i = 0; i < n && p < e; i++) {
		const itemId = v < 2 ? u16(b, p, false, e) : u32(b, p, false, e);
		p += v < 2 ? 2 : 4;
		let method = 0;
		if (v) {
			method = u16(b, p, false, e) & 15;
			p += 2;
		}
		p += 2;
		const base = uN(b, p, baseSize, e);
		p += baseSize;
		const extents = u16(b, p, false, e);
		p += 2;
		if (itemId < 0 || base < 0 || extents < 0) return null;
		if (itemId !== id) {
			p += extents * (idxSize + offSize + lenSize);
			continue;
		}
		if (extents < 1) return null;
		const off = uN(b, p + idxSize, offSize, e), len = uN(b, p + idxSize + offSize, lenSize, e);
		if (off < 0 || len < 0) return null;
		let at = base + off;
		if (method === 1) {
			const idat = child(b, meta, 'idat');
			if (!idat) return null;
			at += idat.body;
		} else if (method !== 0) return null;
		const end = len ? at + len : b.length;
		return at + 4 <= b.length ? { at, end: Math.min(end, b.length) } : null;
	}
	return null;
}

// moov from a top-level walk across head and (optionally) tail, which starts at file offset tailAt.
function walkToMoov(head, tail, tailAt) {
	let p = 0;
	for (;;) {
		let b, q;
		if (head && p + 8 <= head.length) { b = head; q = p; }
		else if (tail && p >= tailAt && p + 8 <= tailAt + tail.length) { b = tail; q = p - tailAt; }
		else return null;
		let size = u32(b, q, false), hdr = 8;
		if (size === 1) {
			size = u64(b, q + 8);
			hdr = 16;
		}
		if (size < hdr) return null;
		if (fourcc(b, q + 4) === 'moov') return { b, box: { type: 'moov', start: q, body: q + hdr, end: Math.min(q + size, b.length) } };
		p += size;
	}
}

// moov inside a slice that is not box-aligned (the tail of a file): the first 'moov' whose box fits and holds an mvhd.
function scanMoov(b) {
	for (let p = 4; p + 4 <= b.length; p++) {
		if (b[p] !== 0x6d || fourcc(b, p) !== 'moov') continue;
		const size = u32(b, p - 4, false);
		if (size < 16 || p - 4 + size > b.length) continue;
		const box = { type: 'moov', start: p - 4, body: p + 4, end: p - 4 + size };
		if (child(b, box, 'mvhd')) return { b, box };
	}
	return null;
}

function dataString(b, box) {
	const data = child(b, box, 'data');
	if (!data || u32(b, data.body, false, data.end) !== 1) return null;
	return UTF8.decode(b.subarray(data.body + 8, data.end));
}

function appleKeyedDate(b, moov) {
	const meta = child(b, moov, 'meta');
	if (!meta) return null;
	// QuickTime meta is a plain box; ISO meta is a full box with 4 bytes of version and flags first.
	const m = fourcc(b, meta.body + 4) === 'hdlr' ? meta : { body: meta.body + 4, end: meta.end };
	const keys = child(b, m, 'keys'), ilst = child(b, m, 'ilst');
	if (!keys || !ilst) return null;
	const n = u32(b, keys.body + 4, false, keys.end);
	let want = -1;
	for (let i = 1, p = keys.body + 8; i <= n && p + 8 <= keys.end; i++) {
		const size = u32(b, p, false, keys.end);
		if (size < 8 || p + size > keys.end) return null;
		if (size === 8 + APPLE_DATE_KEY.length && String.fromCharCode(...b.subarray(p + 8, p + size)) === APPLE_DATE_KEY) want = i;
		p += size;
	}
	if (want < 0) return null;
	const item = boxes(b, ilst.body, ilst.end).find((x) => u32(b, x.start + 4, false) === want);
	return item ? dataString(b, item) : null;
}

function udtaDay(b, moov) {
	const day = child(b, child(b, moov, 'udta'), '\u00a9day');
	if (!day) return null;
	if (fourcc(b, day.body + 4) === 'data') return dataString(b, day);
	const len = u16(b, day.body, false, day.end);
	return len > 0 && day.body + 4 + len <= day.end ? UTF8.decode(b.subarray(day.body + 4, day.body + 4 + len)) : null;
}

function firstVideoTrack(b, moov) {
	let fallback = null;
	for (const trak of boxes(b, moov.body, moov.end)) {
		if (trak.type !== 'trak') continue;
		const tkhd = child(b, trak, 'tkhd');
		if (!tkhd) continue;
		const at = tkhd.body + (b[tkhd.body] === 1 ? 88 : 76);
		const w = u32(b, at, false, tkhd.end), h = u32(b, at + 4, false, tkhd.end);
		if (w < 0 || h < 0) continue;
		const dims = { w: Math.floor(w / 65536) || null, h: Math.floor(h / 65536) || null };
		const hdlr = child(b, child(b, trak, 'mdia'), 'hdlr');
		if (hdlr && fourcc(b, hdlr.body + 8, hdlr.end) === 'vide') return dims;
		if (!hdlr && !fallback && dims.w && dims.h) fallback = dims;
	}
	return fallback || { w: null, h: null };
}

function isVideoBytes(b) {
	if (!b) return false;
	const br = brands(b);
	if (br) return !br.some((x) => HEIF_BRANDS.has(x));
	return VIDEO_FIRST_BOXES.has(fourcc(b, 4)) && u32(b, 0, false) >= 8;
}

// ---------- exports: reading ----------

/** Byte ranges [start, end) to read from a file of `size` bytes: the whole file below 512 kB, else the first and last 256 kB. */
export function sliceForProbe(size) {
	size = Math.max(0, Math.floor(size) || 0);
	if (size <= 2 * PROBE) return [[0, size]];
	return [[0, PROBE], [size - PROBE, size]];
}

/** EXIF fields from a JPEG, HEIC/HEIF, WebP or bare TIFF/'Exif\0\0' block: { dateTimeOriginal, offset, subSec (ms), orientation, w, h } or null. */
export function parseExif(bytes) {
	const b = toU8(bytes);
	if (!b || b.length < 8) return null;
	if (b[0] === 0xff && b[1] === 0xd8) return jpegExif(b);
	if (fourcc(b, 0) === 'RIFF' && fourcc(b, 8) === 'WEBP') return webpExif(b);
	if (fourcc(b, 4) === 'ftyp') return isHeif(b) ? heifExif(b) : null;
	if (isTiffAt(b, 0)) return parseTiff(b, 0, b.length);
	if (isExifHeaderAt(b, 0)) return parseTiff(b, 6, b.length);
	return null;
}

/** MP4/MOV metadata { creationMs, durS, w, h, appleCreationDate } or null; src is bytes from offset 0, a { head, tail, tailOffset } pair, or bytes plus their file offset (a tail slice). */
export function parseMp4(src, fileOffsetOfSecondSlice) {
	let head = null, tail = null, tailAt = 0;
	if (src && !isBytes(src)) {
		head = toU8(src.head);
		tail = toU8(src.tail);
		tailAt = tail ? src.tailOffset : 0;
	} else if (fileOffsetOfSecondSlice != null) {
		tail = toU8(src);
		tailAt = fileOffsetOfSecondSlice;
	} else head = toU8(src);
	if (!head && !tail) return null;
	if (!Number.isFinite(tailAt) || tailAt < 0) tail = null;
	const found = (head && walkToMoov(head, tail, tailAt)) || (tail && scanMoov(tail));
	if (!found) return null;
	const { b, box: moov } = found;
	const out = { creationMs: null, durS: null, w: null, h: null, appleCreationDate: null };
	const mvhd = child(b, moov, 'mvhd');
	if (mvhd) {
		const v1 = b[mvhd.body] === 1, e = mvhd.end;
		const created = v1 ? u64(b, mvhd.body + 4, e) : u32(b, mvhd.body + 4, false, e);
		const scale = u32(b, mvhd.body + (v1 ? 20 : 12), false, e);
		const dur = v1 ? u64(b, mvhd.body + 24, e) : u32(b, mvhd.body + 16, false, e);
		const unknownDur = v1 ? 18446744073709552000 : 0xffffffff;
		if (created > 0) out.creationMs = MAC_EPOCH_MS + created * 1000;
		if (scale > 0 && dur >= 0 && dur !== unknownDur) out.durS = dur / scale;
	}
	Object.assign(out, firstVideoTrack(b, moov));
	const day = udtaDay(b, moov);
	out.appleCreationDate = appleKeyedDate(b, moov) || (isoMs(day) !== null ? day : null);
	return out;
}

const NAME_RE = /(?:^|[^0-9])(20\d\d)([-_.]?)(\d\d)\2(\d\d)(?:[ _T-]|\s+at\s+)(\d\d)([.:_-]?)(\d\d)\6(\d\d)(\d{3})?(?![0-9])/i;

/** Capture time from a file name, wall time read in tzOffsetMin (minutes east of UTC); Pixel 'PXL_' names are UTC by convention. Date-only names give null. */
export function timeFromName(name, tzOffsetMin = 0) {
	const base = String(name || '').split(/[\\/]/).pop();
	const m = NAME_RE.exec(base);
	if (!m) return null;
	const wall = wallMs(+m[1], +m[3], +m[4], +m[5], +m[7], +m[8], fracMs(m[9]), 2000, 2099);
	if (wall === null) return null;
	return /^PXL_/i.test(base) ? wall : wall - (tzOffsetMin || 0) * 60000;
}

/**
 * Capture time and size of a photo or video: { ms, src, durS, w, h }.
 * input: the whole file (or its head) as an ArrayBuffer / typed array, or { head, tail, tailOffset } built from
 * sliceForProbe(info.size) (tailOffset defaults to info.size - tail.byteLength).
 * Precedence: EXIF with offset ('exif') > EXIF wall time read in tzOffsetMin ('exif-local') > video metadata ('video')
 * > file name ('name') > info.lastModified ('file'); ms and src are null when nothing gives a time.
 */
export function readCaptureTime(input, info = {}, { tzOffsetMin = 0 } = {}) {
	const two = !!input && !isBytes(input);
	const head = toU8(two ? input.head : input);
	const tail = two ? toU8(input.tail) : null;
	const tailOffset = tail ? (Number.isFinite(input.tailOffset) ? input.tailOffset : (info.size || 0) - tail.length) : 0;
	const tz = tzOffsetMin || 0;
	const out = { ms: null, src: null, durS: null, w: null, h: null };
	const type = String(info.type || '');
	const video = type.startsWith('video/') || (!type.startsWith('image/') && isVideoBytes(head));
	if (video) {
		const mp = parseMp4(tail ? { head, tail, tailOffset } : head);
		if (mp) {
			Object.assign(out, { durS: mp.durS, w: mp.w, h: mp.h });
			const ms = isoMs(mp.appleCreationDate) ?? mp.creationMs;
			if (ms !== null) return { ...out, ms, src: 'video' };
		}
	} else if (head) {
		const ex = parseExif(head);
		if (ex) {
			Object.assign(out, { w: ex.w, h: ex.h });
			const wall = exifWallMs(ex.dateTimeOriginal);
			if (wall !== null) {
				const ms = wall + (ex.subSec || 0);
				return ex.offset
					? { ...out, ms: ms - zoneMin(ex.offset) * 60000, src: 'exif' }
					: { ...out, ms: ms - tz * 60000, src: 'exif-local' };
			}
		}
	}
	const byName = timeFromName(info.name, tz);
	if (byName !== null) return { ...out, ms: byName, src: 'name' };
	if (Number.isFinite(info.lastModified)) return { ...out, ms: info.lastModified, src: 'file' };
	return out;
}

// ---------- exports: placing and shifting ----------

/** Effective time of a media item: capture time plus the person's shift. */
export function effectiveMs(m) {
	return m.atMs + (m.shiftS || 0) * 1000;
}

function endMs(m) {
	return effectiveMs(m) + (m.durS > 0 ? m.durS * 1000 : 0);
}

// Smallest distance within tolMs; ties go to an item that had started by ms, then to the later start.
function pick(items, ms, tolMs, dist) {
	let best = null, bestD = Infinity, bestStart = 0;
	for (const m of items || []) {
		const d = dist(m);
		if (d === null || d > tolMs) continue;
		const s = effectiveMs(m);
		const better = d < bestD || (d === bestD && ((s <= ms) > (bestStart <= ms) || ((s <= ms) === (bestStart <= ms) && s > bestStart)));
		if (better) {
			best = m;
			bestD = d;
			bestStart = s;
		}
	}
	return best;
}

/** Item nearest to ms within tolMs (a video's whole span counts as distance 0), or null. */
export function nearest(items, ms, tolMs = Infinity) {
	return pick(items, ms, tolMs, (m) => {
		const s = effectiveMs(m), e = endMs(m);
		return ms < s ? s - ms : ms > e ? ms - e : 0;
	});
}

/** Latest item at or before ms within tolMs, never a later one; a video whose span contains ms counts as distance 0. */
export function latestAtOrBefore(items, ms, tolMs = Infinity) {
	return pick(items, ms, tolMs, (m) => {
		const s = effectiveMs(m), e = endMs(m);
		return s > ms ? null : ms <= e ? 0 : ms - e;
	});
}

/** Seconds into a video for chart time ms, or null when ms is outside the clip or the item is not a video with a length. */
export function videoSeekS(m, ms) {
	if (!(m.durS > 0)) return null;
	const s = (ms - effectiveMs(m)) / 1000;
	return s >= 0 && s <= m.durS ? s : null;
}

/** Markers for items in [x0Ms, x1Ms] drawn px wide, merged left to right until no two are closer than minGapPx: [{ xMs, items }]. */
export function cluster(items, x0Ms, x1Ms, px, minGapPx = 22) {
	if (!(x1Ms > x0Ms)) return [];
	const gapMs = px > 0 ? minGapPx * (x1Ms - x0Ms) / px : Infinity;
	const placed = [];
	for (const m of items || []) {
		const s = effectiveMs(m);
		if (endMs(m) < x0Ms || s > x1Ms) continue;
		placed.push({ m, s, x: Math.min(x1Ms, Math.max(x0Ms, s)) });
	}
	placed.sort((a, b) => a.x - b.x || a.s - b.s);
	const stack = [];
	for (const p of placed) {
		stack.push({ sum: p.x, n: 1, members: [p] });
		while (stack.length > 1) {
			const b = stack[stack.length - 1], a = stack[stack.length - 2];
			if (b.sum / b.n - a.sum / a.n >= gapMs) break;
			stack.pop();
			a.sum += b.sum;
			a.n += b.n;
			a.members.push(...b.members);
		}
	}
	return stack.map((c) => ({
		xMs: c.sum / c.n,
		items: c.members.sort((a, b) => a.s - b.s).map((p) => p.m),
	}));
}

/** A shift in seconds as text with its two largest units: '+1 h 02 min', '+35 s', '−2 min 05 s', '+3 d 4 h', 'no shift'. */
export function formatShift(s) {
	const t = Math.round(Math.abs(+s || 0));
	if (!t) return 'no shift';
	const sign = s < 0 ? '\u2212' : '+';
	const d = Math.floor(t / 86400), h = Math.floor(t % 86400 / 3600), mi = Math.floor(t % 3600 / 60), sec = t % 60;
	const pad = (n) => String(n).padStart(2, '0');
	let text;
	if (d) text = `${d} d` + (t % 86400 ? ` ${h} h` : '');
	else if (h) text = `${h} h` + (t % 3600 ? ` ${pad(mi)} min` : '');
	else if (mi) text = `${mi} min` + (sec ? ` ${pad(sec)} s` : '');
	else text = `${sec} s`;
	return sign + text;
}

/** New array with deltaS added to shiftS of every item where pred(m) is true; other items are returned as they were. */
export function shiftAll(items, pred, deltaS) {
	return (items || []).map((m) => (pred(m) ? { ...m, shiftS: (m.shiftS || 0) + deltaS } : m));
}
