// Starlight 0.42+ ships compiled JS without its virtual-module declarations; Header.astro reads the resolved config.
declare module 'virtual:starlight/user-config' {
	const config: import('@astrojs/starlight/types').StarlightConfig;
	export default config;
}
