// The DSP front page (amybo.org/DSP/ and /DSP/<EXPERIMENT>): the report builder's addresses for an experiment's page,
// the chart a new report opens with, and the one-line summary from the Pioreactor data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeConfig } from '../../public/dsp/lab/js/config.js';
import { newReport, normaliseReport, FIRST_CHART } from '../../public/dsp/lab/js/core/report.js';
import { toRun } from '../../public/dsp/lab/js/core/series.js';
import { runSummary, runSummaryParts } from '../../public/dsp/lab/js/core/summary.js';

const at = (pathname, search = '') => ({ pathname, search, hash: '' });

test('an experiment\'s page saves its reports at /DSP/<EXPERIMENT>/<name>', () => {
	const c = makeConfig({ DSP_LAB: { mode: 'api', name: null, exp: 'glas26dec' } }, at('/DSP/GLAS26DEC'));
	assert.equal(c.exp, 'glas26dec');
	assert.equal(c.reportUrl('Night OD'), '/DSP/GLAS26DEC/Night%20OD');
	assert.equal(c.reportUrl(null), '/DSP/GLAS26DEC');
	assert.equal(c.nameInUrl(), null);
	const named = makeConfig({ DSP_LAB: { mode: 'api', name: 'night od', exp: 'glas26dec' } }, at('/DSP/GLAS26DEC/Night%20OD'));
	assert.equal(named.nameInUrl(), 'Night OD');
	// The experiments page and /DSP/reports keep their own addresses; the logo goes to the experiments page.
	const home = makeConfig({ DSP_LAB: { mode: 'api', name: null } }, at('/DSP/'));
	assert.equal(home.exp, null);
	assert.equal(home.reportUrl('Night OD'), '/DSP/reports/Night%20OD');
	assert.equal(home.reportsHome, '/DSP/?new');
	assert.equal(makeConfig({ DSP_LAB: { mode: 'api', name: null } }, at('/DSP/reports/Night%20OD')).nameInUrl(), 'Night OD');
	// A bad experiment name in the boot data is ignored.
	assert.equal(makeConfig({ DSP_LAB: { mode: 'api', name: null, exp: '<x>' } }, at('/DSP/')).exp, null);
	// The static prototype is unchanged.
	assert.equal(makeConfig({}, at('/lab/', '?name=A')).nameInUrl(), 'A');
});

test('a new report opens with one chart of every OD angle, smoothed, which survives saving', () => {
	const r = newReport(() => 0.5);
	assert.equal(r.blocks.length, 1);
	const [chart] = r.blocks;
	assert.equal(chart.type, 'chart');
	assert.deepEqual([chart.metric, chart.multi, chart.smoothS], [FIRST_CHART.metric, true, 1800]);
	assert.equal(chart.metric, 'od*');
	const again = normaliseReport(JSON.parse(JSON.stringify(r)));
	assert.deepEqual([again.blocks[0].metric, again.blocks[0].multi, again.blocks[0].smoothS], ['od*', true, 1800]);
});

test('the one-line summary says what the Pioreactor recorded', () => {
	const t = Array.from({ length: 200 }, (_, i) => 1000 + i * 5);
	const run = toRun({
		unit: 'mn01', slug: 'glas26dec', label: 'GLAS26DEC', t0: '2026-12-04T13:31:00Z',
		od: { t, 45: t.map(() => 0.04), 90: t.map(() => 0.008), 135: t.map(() => 0.07) },
		temp: { t: [1000, 2000, 3000], v: [29.5, 29.6, 29.7] },
		periods: [{ kind: 'el-5', label: 'Electrolysis 5%', t0: 1500, t1: 2000 }, { kind: 'el-2.5', label: 'Electrolysis 2.5%', t0: 1000, t1: 1500 }, { kind: 'odpause-5', t0: 1000, t1: 1100 }],
		electrolysis: [[1000, 1120, 2.5], [1240, 1360, 2.5], [1480, 1600, 5]],
		sparge: [[1100, 1160]],
		log: [{ t: 1, msg: 'a' }, { t: 2, msg: 'b' }],
	});
	assert.deepEqual(runSummaryParts(run), [
		'MN01', '4 Dec 2026, 0.6 h', 'OD at 45°, 90°, 135° every 5 s', 'electrolysis 2.5% then 5%, 120 s on, 120 s off',
		'CO₂ sparged 1 time', '29.6 °C', '2 log entries',
	]);
	assert.equal(runSummary(run).split(' · ').length, 7);
	assert.deepEqual(runSummaryParts(null), []);
	assert.equal(runSummary(toRun({ unit: 'x', slug: 'y' })), 'X');
});
