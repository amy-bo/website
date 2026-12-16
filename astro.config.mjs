// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import tailwindcss from '@tailwindcss/vite';
import alpinejs from '@astrojs/alpinejs';
import sitemap from '@astrojs/sitemap';
import rehypeExternalLinks from './src/lib/rehype-external-links.mjs';

// https://astro.build/config
export default defineConfig({
	site: 'https://amybo.org',
	trailingSlash: 'ignore',
	// Markdown images (the old Hugo pages) get a srcset for phone-sized screens instead of one full-size file.
	image: { layout: 'constrained' },
	// Links to other sites open in a new tab (src/lib/rehype-external-links.mjs).
	markdown: { rehypePlugins: [rehypeExternalLinks] },
	integrations: [
		// Listed before Starlight so it uses this one: keeps the registration-only pages out of the sitemap.
		sitemap({ filter: (page) => !/\/events\/(confirm|manage|check-email)\/|\/admin\/|\/links\/edit\/|\/zotero\//.test(page) }),
		starlight({
			title: 'AMYBO',
			locales: { root: { label: 'English', lang: 'en-GB' } },
			description: 'Sustainable Protein for All. AMYBO is a not-for-profit community, making protein from air with hydrogen-oxidising bacteria and open source bioreactors.',
			logo: {
				light: './src/assets/amybo.svg',
				dark: './src/assets/amybo_dark.svg',
				replacesTitle: true,
			},
			favicon: '/favicon.svg',
			social: [
				{ icon: 'github', label: 'GitHub', href: 'https://github.com/amy-bo' },
				{ icon: 'youtube', label: 'YouTube', href: 'https://www.youtube.com/@AMYBO' },
				{ icon: 'discourse', label: 'Forum', href: 'https://forum.amybo.org/' },
			],
			editLink: {
				baseUrl: 'https://github.com/amy-bo/website/edit/main/',
			},
			lastUpdated: false,
			head: [
				// Links to other sites open in a new tab: the header, footer and component links (Markdown links get it at build time).
				{ tag: 'script', content: `document.addEventListener('DOMContentLoaded',()=>{for(const a of document.querySelectorAll('a[href^="http"]')){if(/^https?:\\/\\/([a-z0-9-]+\\.)*amybo\\.org(\\/|$|[?#])/i.test(a.href))continue;a.target='_blank';const r=new Set(a.rel.split(/\\s+/).filter(Boolean));r.add('noopener');a.rel=[...r].join(' ');}});` },
				{ tag: 'meta', attrs: { property: 'og:image', content: 'https://amybo.org/og.png' } },
				{ tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
				{ tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
				{ tag: 'meta', attrs: { property: 'og:image:alt', content: 'AMYBO: sustainable protein for all' } },
				{ tag: 'meta', attrs: { name: 'twitter:image', content: 'https://amybo.org/og.png' } },
				{ tag: 'meta', attrs: { name: 'theme-color', content: '#175a00' } },
				{ tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' } },
				{ tag: 'script', attrs: { type: 'application/ld+json' }, content: JSON.stringify({ '@context': 'https://schema.org', '@type': 'Organization', name: 'AMYBO', alternateName: 'AMYBO.org', url: 'https://amybo.org/', logo: 'https://amybo.org/logo.png', legalName: 'andeye Ltd', description: 'Sustainable Protein for All. AMYBO is a not-for-profit community, making protein from air with hydrogen-oxidising bacteria and open source bioreactors.', sameAs: ['https://github.com/amy-bo', 'https://forum.amybo.org/', 'https://www.youtube.com/@AMYBO'] }) },
			],
			sidebar: [
				{
					label: 'Start here',
					collapsed: true,
					items: [
						{ label: 'About', slug: 'about' },
						{ label: 'Sustainable protein', collapsed: true, autogenerate: { directory: 'sustainable-protein' } },
						{ label: 'Contact', slug: 'contact' },
					],
				},
				{
					label: 'Projects',
					collapsed: true,
					items: [
						{ label: 'All projects', slug: 'projects' },
						{ label: 'electroPioreactor', collapsed: true, autogenerate: { directory: 'projects/electropioreactor' } },
						{ label: 'CARMA Hub project', slug: 'projects/carma-hub' },
						{ label: 'Growth medium', slug: 'projects/media' },
						{ label: 'Methods', slug: 'projects/methods' },
						{ label: 'Literature', slug: 'projects/literature' },
						{ label: 'PioFlo', collapsed: true, autogenerate: { directory: 'projects/pioflo' } },
						{ label: 'Other hardware', collapsed: true, autogenerate: { directory: 'projects/other-hardware' } },
						{
							label: 'Past projects',
							collapsed: true,
							items: [
								{ label: 'Overview', slug: 'projects/past' },
								{ label: 'Equipment (2023)', autogenerate: { directory: 'projects/past/equipment' } },
								{ label: 'First experiments (2023 to 2024)', autogenerate: { directory: 'projects/past/experiments' } },
								{ label: 'electroPioreactor (2024 notes)', slug: 'projects/past/electropioreactor-2024' },
								{ label: 'electroPioreactor v0.02 (2024)', slug: 'projects/past/electropioreactor-v0-02' },
							],
						},
					],
				},
				{ label: 'Events', collapsed: true, autogenerate: { directory: 'events' } },
				{
					label: 'Collaborate',
					collapsed: true,
					items: [
						{ label: 'Get involved', slug: 'collaborate/volunteer' },
						{ label: 'Fund us', slug: 'collaborate/fund_us' },
						{ label: 'Pioreactor', slug: 'collaborate/pioreactor' },
						{ label: 'Safety and legal', collapsed: true, autogenerate: { directory: 'collaborate/safety-and-legal' } },
						{ label: 'Contribute to this site', slug: 'collaborate/contribute' },
						{ label: 'Our name and logo', slug: 'collaborate/brand' },
					],
				},
				{
					label: 'Open experiments',
					collapsed: true,
					items: [
						{ label: 'Community experiments', slug: 'experiments/community_experiments' },
						{ label: 'Experimental protocols', slug: 'experiments/protocols' },
						{ label: 'Hardware', slug: 'experiments/hardware' },
						{ label: 'Remote access', slug: 'remote' },
						{ label: 'Submit an experiment', slug: 'experiments/submit' },
					],
				},
				{ label: 'Privacy', slug: 'privacy' },
			],
			customCss: ['./src/styles/global.css', './src/styles/amybo.css'],
			components: {
				Hero: './src/components/Hero.astro',
				Header: './src/components/Header.astro',
				Footer: './src/components/Footer.astro',
			},
		}),
		alpinejs(),
	],
	vite: { plugins: [tailwindcss()] },
});
