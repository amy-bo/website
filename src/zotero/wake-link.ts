// The "Open Zotero" link (the wake link): https://amybo.org/zotero/sync/#wake=<token>&c=<collection key>. Opening it
// tells the sync this person is adding papers (POST /api/zotero/wake), then sends them on to their AMYBO closed
// collection in the Zotero web library, whether or not the wake worked. Everything is in the fragment, so neither the
// token nor the collection key reaches a server log or a Referer. Used by src/components/zotero/SyncForm.astro.

/** The link's text, on the page and as the bookmark's name. */
export const OPEN_ZOTERO_LABEL = 'Open Zotero (shares new papers within about 5 minutes)';

const COLLECTION_RE = /^[A-Z0-9]{8}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

/**
 * The Zotero web library: the person's collection if its key is known, else their library. zotero.org's own "Web
 * Library" link is /mylibrary; the web library treats a path it cannot match to a user (here "mylibrary") as the
 * signed-in user's library and still opens the collection named after it. Not signed in, zotero.org asks them to.
 */
export function zoteroLibraryUrl(collectionKey?: string | null): string {
	return collectionKey && COLLECTION_RE.test(collectionKey) ? `https://www.zotero.org/mylibrary/collections/${collectionKey}` : 'https://www.zotero.org/mylibrary';
}

export function openZoteroLink(origin: string, token: string, collectionKey?: string | null): string {
	return `${origin}/zotero/sync/#wake=${encodeURIComponent(token)}${collectionKey && COLLECTION_RE.test(collectionKey) ? `&c=${collectionKey}` : ''}`;
}

/** The link's fragment: the token (if well formed) and where to go (always somewhere on zotero.org). */
export function readOpenZoteroFragment(hash: string): { token: string | null; to: string } | null {
	const q = new URLSearchParams(hash.replace(/^#/, ''));
	if (!q.has('wake')) return null;
	const token = q.get('wake') ?? '';
	return { token: TOKEN_RE.test(token) ? token : null, to: zoteroLibraryUrl(q.get('c')) };
}

/**
 * Wake (at most `timeoutMs`), then answer where to go. Never throws: a failed, refused, limited or slow wake still
 * sends the person on to Zotero; `woke` says what happened, for the page to show.
 */
export async function wakeThenOpen(f: typeof fetch, link: { token: string | null; to: string }, timeoutMs = 3000): Promise<{ to: string; woke: 'yes' | 'already' | 'failed' }> {
	if (!link.token) return { to: link.to, woke: 'failed' };
	const ctl = new AbortController();
	const timer = setTimeout(() => ctl.abort(), timeoutMs);
	try {
		const res = await f('/api/zotero/wake', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wake: link.token }), signal: ctl.signal });
		const d = (await res.json().catch(() => ({}))) as { ok?: boolean; woken?: boolean; already?: boolean };
		return { to: link.to, woke: d.ok && d.woken ? 'yes' : d.ok && d.already ? 'already' : 'failed' };
	} catch {
		return { to: link.to, woke: 'failed' };
	} finally {
		clearTimeout(timer);
	}
}
