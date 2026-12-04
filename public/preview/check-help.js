// "I need help": a last option under every multiple-choice "Check your work"
// question. This loader only adds the button; the panel (likely issues, then
// "None of the above" and a Post box) loads from check-help-panel.js on the
// first click, so pages stay within their byte budget. Only steps with a
// `help:` list get the button: the build fills in HELP_STEPS.
const HELP_STEPS = new Set(["shutdown-and-cleaning","step-00-before-you-start","step-01-connect-dovetail-platforms","step-02-press-the-raft-together","step-03-raspberry-pi-and-hat","step-04-vial-holder-and-xr","step-05-pioreactor-software-setup","step-06-install-electropioreactor-plugin","step-07-set-up-electrolysis","step-08-test-electrolysis","step-09-set-up-nutrient-solution-flow","step-10-calibrate-pumps","step-11-ports","step-12-co2-gas-train","step-13-admit-co2","step-14-configure-sparging-and-electrolysis","step-15-set-up-co2-flow-test","step-16-calibrate-co2-flow"]);
const style = document.createElement('style');
style.textContent = `.docsi-help-btn{display:flex;align-items:flex-start;width:100%;height:100%;min-height:2.75rem;padding:.5rem .75rem;border:1px solid var(--sl-color-gray-4);border-radius:.5rem;background:var(--sl-color-bg);color:var(--sl-color-text);font:inherit;text-align:start;cursor:pointer}.docsi-help-btn:hover{border-color:var(--sl-color-gray-2)}.docsi-help-btn:focus-visible{outline:2px solid var(--docsi-accent,var(--sl-color-accent));outline-offset:2px}.docsi-help-btn[aria-expanded="true"]{border:2px solid var(--docsi-accent,var(--sl-color-accent))}`;
document.head.append(style);

function run() {
	for (const options of document.querySelectorAll('docsi-checks li.docsi-check-choice .docsi-check-options')) {
		if (options.querySelector('.docsi-help-option')) continue;
		if (!HELP_STEPS.has(options.closest('docsi-checks')?.dataset.step)) continue;
		const li = options.closest('li.docsi-check-choice');
		const item = document.createElement('li');
		const open = document.createElement('button');
		open.type = 'button';
		open.className = 'docsi-help-btn docsi-help-option';
		open.setAttribute('aria-expanded', 'false');
		open.textContent = 'I need help';
		item.append(open);
		options.append(item);
		let toggle;
		open.addEventListener('click', async () => {
			toggle ??= import('/preview/check-help-panel.js').then((m) => m.attach(li, open));
			(await toggle)();
		});
	}
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
else run();
