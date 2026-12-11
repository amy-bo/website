// Links to other sites in the Markdown and MDX pages open in a new tab, so the reader keeps their place on amybo.org.
// Same-site links (relative, or to amybo.org and its subdomains) stay in the same tab.
const SAME_SITE = /^https?:\/\/([a-z0-9-]+\.)*amybo\.org(\/|$|[?#])/i;

export function isExternal(href) {
	return typeof href === 'string' && /^https?:\/\//i.test(href) && !SAME_SITE.test(href);
}

export default function rehypeExternalLinks() {
	const visit = (node) => {
		if (node.type === 'element' && node.tagName === 'a' && isExternal(node.properties?.href)) {
			node.properties.target = '_blank';
			const rel = new Set([].concat(node.properties.rel ?? []).flatMap((r) => String(r).split(/\s+/)).filter(Boolean));
			rel.add('noopener');
			node.properties.rel = [...rel];
		}
		for (const child of node.children ?? []) visit(child);
	};
	return (tree) => visit(tree);
}
