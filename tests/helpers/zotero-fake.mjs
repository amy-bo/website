// A small in-memory Zotero web API (v3) for the sync tests: the endpoints src/zotero/ uses, with library versions,
// `since`, If-Modified-Since-Version (304) and If-Unmodified-Since-Version (412), Zotero-Write-Token, Backoff and 429.
// Loaded from a recorded fixture (tests/fixtures/zotero/), then changed by the tests as a person would in Zotero.

const KEY_RE = /^[A-Z0-9]{8}$/;

export class Library {
	constructor(type, id, objects = [], version = 1) {
		this.type = type;
		this.id = Number(id);
		this.version = version;
		this.objects = new Map();
		this.collections = new Map();
		this.deleted = new Map();
		for (const o of objects) this.objects.set(o.key, { key: o.key, version: o.version ?? version, data: structuredClone(o.data) });
		this.version = Math.max(version, ...[...this.objects.values()].map((o) => o.version));
	}
	get prefix() { return `/${this.type === 'user' ? 'users' : 'groups'}/${this.id}`; }
	/** Change (or add) an object, as Zotero does: the library version goes up and the object takes it. */
	put(key, data) {
		const v = ++this.version;
		const createdBy = this.objects.get(key)?.createdBy;
		this.objects.set(key, { key, version: v, data: { ...structuredClone(data), key, version: v }, ...(createdBy ? { createdBy } : {}) });
		return this.objects.get(key);
	}
	edit(key, change) { const o = this.objects.get(key); return this.put(key, { ...o.data, ...change }); }
	remove(key) { this.objects.delete(key); this.deleted.set(key, ++this.version); }
	children(key) { return [...this.objects.values()].filter((o) => o.data.parentItem === key); }
	out(o) { return { key: o.key, version: o.version, library: { type: this.type, id: this.id }, meta: { numChildren: this.children(o.key).length, ...(this.type === 'group' && o.createdBy ? { createdByUser: { id: o.createdBy, username: `user${o.createdBy}`, ...(this.names?.[o.createdBy] ? { name: this.names[o.createdBy] } : {}) } } : {}) }, data: { ...o.data, key: o.key, version: o.version } }; }
	newKey() { let k; do { k = Array.from({ length: 8 }, () => '23456789ABCDEFGHIJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 32)]).join(''); } while (this.objects.has(k)); return k; }
}

export class FakeZotero {
	/**
	 * keys: { [apiKey]: { userID, username, displayName, access } }; user: Library ('user'); group: Library ('group');
	 * collections on the user library: [{ key, data: { name, parentCollection } }].
	 */
	constructor({ keys, user, group, collections = [], groupCollections = [], libraries = [] }) {
		/** More libraries (a person's own private group as a source), each with .collections and optional .meta. */
		this.libraries = libraries;
		for (const l of libraries) l.collections ??= new Map();
		this.keys = keys;
		this.user = user;
		this.group = group;
		this.user.collections = new Map(collections.map((c) => [c.key, c]));
		this.group.collections = new Map(groupCollections.map((c) => [c.key, c]));
		this.calls = [];
		this.writes = [];
		this.revoked = new Set();
		this.backoffOnce = 0;
		this.tooManyOnce = 0;
		this.fetch = this.fetch.bind(this);
	}
	lib(path) {
		if (path.startsWith(this.user.prefix + '/') || path === this.user.prefix) return this.user;
		if (path.startsWith(this.group.prefix + '/') || path === this.group.prefix) return this.group;
		return this.libraries.find((l) => path.startsWith(l.prefix + '/') || path === l.prefix) ?? null;
	}
	inCollection(o, ck) { return (o.data.collections ?? []).includes(ck); }
	/** Add a folder to a library, as Zotero does (the library version goes up). */
	addCollection(lib, key, name, parent = false) { lib.collections.set(key, { key, data: { name, parentCollection: parent } }); lib.version++; }

	async fetch(url, init = {}) {
		const u = new URL(url);
		const method = (init.method ?? 'GET').toUpperCase();
		const h = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
		const key = h['zotero-api-key'];
		const path = u.pathname;
		const q = u.searchParams;
		this.calls.push({ method, path: path + u.search, key });
		const json = (data, extra = {}, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...extra } });
		const extra = {};
		if (this.backoffOnce) { extra.backoff = String(this.backoffOnce); this.backoffOnce = 0; }
		if (this.tooManyOnce) { const s = this.tooManyOnce; this.tooManyOnce = 0; return new Response('Too many requests', { status: 429, headers: { 'retry-after': String(s) } }); }
		const who = this.keys[key];
		if (!who || this.revoked.has(key)) return new Response('Forbidden', { status: 403 });
		if (path === '/keys/current') return json({ key, ...who });

		// The groups a user is in (the AMYBO account's no-key shares): the AMYBO group, and each extra group listing them.
		const gm = /^\/users\/(\d+)\/groups$/.exec(path);
		if (gm) {
			const uid = Number(gm[1]);
			if (who.userID !== uid) return new Response('Forbidden', { status: 403 });
			const mine = [this.group, ...this.libraries.filter((l) => l.type === 'group' && (l.meta?.owner === uid || (l.meta?.members ?? []).includes(uid)))];
			const list = mine.map((l) => ({ id: l.id, version: l.version, data: { id: l.id, name: `Group ${l.id}`, type: 'Private', owner: 1, libraryReading: 'members', libraryEditing: 'members', fileEditing: 'none', members: [], ...(l.meta ?? {}) } }));
			return json(list, { 'total-results': String(list.length), 'last-modified-version': '1' });
		}
		const lib = this.lib(path);
		if (!lib) return new Response('Not found', { status: 404 });
		// A group with a member list (the no-key shares): a key that reads "all groups" reads only the ones its user is in.
		if (lib.meta?.members && !String(lib.meta.type ?? '').startsWith('Public') && !who.access?.groups?.[lib.id] && lib.meta.owner !== who.userID && !lib.meta.members.includes(who.userID)) return new Response('Forbidden', { status: 403 });
		const allowed = lib.type === 'user' ? who.userID === lib.id && who.access?.user?.library : who.access?.groups?.[lib.id]?.library || who.access?.groups?.all?.library;
		// A public group's details are readable by any valid key.
		const publicGroup = method === 'GET' && lib.type === 'group' && String(lib.meta?.type ?? '').startsWith('Public') && path === lib.prefix;
		if (!allowed && !publicGroup) return new Response('Forbidden', { status: 403 });
		const rest = path.slice(lib.prefix.length);

		if (method !== 'GET') {
			// A group's Library Editing "admins" (lib.meta.libraryEditing) refuses everyone but its owner and admins.
			const editors = lib.meta?.libraryEditing === 'admins' && lib.meta.owner !== who.userID && !(lib.meta.admins ?? []).includes(who.userID);
			const canWrite = lib.type === 'user' ? who.access?.user?.write : (who.access?.groups?.[lib.id]?.write ?? who.access?.groups?.all?.write) && !editors;
			if (!canWrite) return new Response('Write access denied', { status: 403 });
			const body = init.body ? JSON.parse(init.body) : null;
			this.writes.push({ method, path, body, headers: h });
			// A test hook: someone changes the group in Zotero just before this write arrives.
			if (this.beforeWrite) { const f = this.beforeWrite; this.beforeWrite = null; f({ method, path, body }); }
			if (method === 'POST' && rest === '/items') {
				if (h['if-unmodified-since-version'] && Number(h['if-unmodified-since-version']) !== lib.version) return new Response('Library has been modified since the specified version', { status: 412 });
				if (body.some((o) => o.itemType === 'attachment')) throw new Error('test: an attachment was sent');
				const successful = {}, success = {}, failed = {};
				body.forEach((o, i) => {
					if (o.parentItem && !lib.objects.has(o.parentItem)) { failed[i] = { key: '', code: 400, message: `Parent item ${o.parentItem} not found` }; return; }
					// With a key: an update of that item, at the version given (Zotero's per-object version check).
					if (o.key) {
						const cur = lib.objects.get(o.key);
						if (!cur) { failed[i] = { key: o.key, code: 404, message: 'Item not found' }; return; }
						if (Number(o.version) !== cur.version) { failed[i] = { key: o.key, code: 412, message: 'Item has been modified since the specified version' }; return; }
						const { key: _k, version: _v, ...data } = o;
						const s = lib.put(o.key, data);
						successful[i] = { key: o.key, version: s.version, data: s.data };
						success[i] = o.key;
						return;
					}
					const k = lib.newKey();
					const s = lib.put(k, o);
					s.createdBy = who.userID;
					successful[i] = { key: k, version: s.version, data: s.data };
					success[i] = k;
				});
				return json({ successful, success, unchanged: {}, failed }, { 'last-modified-version': String(lib.version) });
			}
			if (method === 'POST' && rest === '/collections') {
				if (h['if-unmodified-since-version'] && Number(h['if-unmodified-since-version']) !== lib.version) return new Response('Library has been modified since the specified version', { status: 412 });
				const successful = {}, success = {};
				body.forEach((o, i) => {
					const k = lib.newKey();
					lib.collections.set(k, { key: k, data: { name: o.name, parentCollection: o.parentCollection || false } });
					lib.version++;
					successful[i] = { key: k, version: lib.version, data: { key: k, ...o } };
					success[i] = k;
				});
				return json({ successful, success, unchanged: {}, failed: {} }, { 'last-modified-version': String(lib.version) });
			}
			const m = /^\/items\/([A-Z0-9]{8})$/.exec(rest);
			if (method === 'DELETE' && m) {
				const cur = lib.objects.get(m[1]);
				if (!cur) return new Response('Not found', { status: 404 });
				if (Number(h['if-unmodified-since-version']) !== cur.version) return new Response('Item has been modified since the specified version', { status: 412 });
				lib.remove(m[1]);
				return new Response(null, { status: 204, headers: { 'last-modified-version': String(lib.version) } });
			}
			if (method === 'PUT' && m) {
				const cur = lib.objects.get(m[1]);
				if (!cur) return new Response('Not found', { status: 404 });
				const want = Number(h['if-unmodified-since-version'] ?? body.version);
				if (want !== cur.version) return new Response('Item has been modified since the specified version', { status: 412 });
				if (body.itemType === 'attachment') throw new Error('test: an attachment was sent');
				const { key: _k, version: _v, ...data } = body;
				lib.put(m[1], data);
				return new Response(null, { status: 204, headers: { 'last-modified-version': String(lib.version) } });
			}
			return new Response('Unsupported', { status: 400 });
		}

		const since = Number(q.get('since') ?? 0);
		const ims = h['if-modified-since-version'];
		if (ims && Number(ims) >= lib.version && rest !== '/collections' && !/\/children$/.test(rest)) return new Response(null, { status: 304, headers: { 'last-modified-version': String(lib.version) } });
		const page = (list) => {
			const start = Number(q.get('start') ?? 0), limit = Number(q.get('limit') ?? 25);
			return json(list.slice(start, start + limit), { 'total-results': String(list.length), 'last-modified-version': String(lib.version), ...extra });
		};
		const live = [...lib.objects.values()].filter((o) => q.get('includeTrashed') === '1' || !o.data.deleted);
		const typeFilter = (o) => {
			const t = q.get('itemType');
			if (!t) return true;
			if (t.startsWith('-')) return o.data.itemType !== t.slice(1);
			return t.split(/\s*\|\|\s*/).includes(o.data.itemType);
		};

		if (rest === '' && lib.type === 'group') return json({ id: lib.id, version: lib.version, data: { id: lib.id, name: `Group ${lib.id}`, type: 'Private', owner: 1, libraryReading: 'members', libraryEditing: 'members', fileEditing: 'none', members: [], admins: [], ...(lib.meta ?? {}) } });
		if (rest === '/items/top' && q.get('format') === 'keys') return new Response(live.filter((o) => !o.data.parentItem).map((o) => o.key).join('\n'), { status: 200, headers: { 'content-type': 'text/plain', 'last-modified-version': String(lib.version), ...extra } });
		if (rest === '/items/top') return page(live.filter((o) => !o.data.parentItem && o.version > since).map((o) => lib.out(o)));
		if (rest === '/collections') return page([...lib.collections.values()].map((c) => ({ key: c.key, version: lib.version, data: { key: c.key, ...c.data } })));
		let m;
		if ((m = /^\/collections\/([A-Z0-9]{8})\/items(\/top)?$/.exec(rest))) {
			if (!lib.collections.has(m[1])) return new Response('Collection not found', { status: 404 });
			const tops = live.filter((o) => !o.data.parentItem && this.inCollection(o, m[1]));
			if (m[2] && q.get('format') === 'keys') return new Response(tops.map((o) => o.key).join('\n'), { status: 200, headers: { 'content-type': 'text/plain', 'last-modified-version': String(lib.version), ...extra } });
			const topKeys = new Set(tops.map((o) => o.key));
			const list = m[2] ? tops : live.filter((o) => topKeys.has(o.key) || topKeys.has(o.data.parentItem));
			return page(list.filter((o) => o.version > since).map((o) => lib.out(o)));
		}
		if (rest === '/items') {
			let list = live.filter((o) => o.version > since && typeFilter(o));
			if (q.get('itemKey')) { const want = q.get('itemKey').split(','); list = want.map((k) => lib.objects.get(k)).filter(Boolean); }
			return page(list.map((o) => lib.out(o)));
		}
		if ((m = /^\/items\/([A-Z0-9]{8})$/.exec(rest))) { const o = lib.objects.get(m[1]); return o ? json(lib.out(o), { 'last-modified-version': String(o.version) }) : new Response('Not found', { status: 404 }); }
		if ((m = /^\/items\/([A-Z0-9]{8})\/children$/.exec(rest))) return page(lib.children(m[1]).filter((o) => !o.data.deleted).map((o) => lib.out(o)));
		if (rest === '/deleted') return json({ collections: [], items: [...lib.deleted].filter(([, v]) => v > since).map(([k]) => k), searches: [], tags: [], settings: [] }, { 'last-modified-version': String(lib.version) });
		return new Response(`fake: no route for ${rest}`, { status: 404 });
	}
}
export { KEY_RE };
