import { performance } from 'node:perf_hooks';
import { tier1Tests } from './tier1-feature-coverage.mjs';
import { tier2Tests } from './tier2-boundary-corners.mjs';
import { tier3Tests } from './tier3-cross-feature.mjs';
import { tier4Tests } from './tier4-real-world.mjs';

const VALID_TIERS = new Set(['1', '2', '3', '4', 'all']);
const VALID_ISSUES = new Set(['101', '104', '105']);
const VALID_FEATURES = new Set(['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8']);

function parseArgs(argv) {
  let tier = 'all';
  let issue = null;
  let feature = null;
  let json = false;
  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('--tier=')) {
      tier = arg.slice('--tier='.length).toLowerCase();
      if (!VALID_TIERS.has(tier)) throw new Error(`Invalid --tier value '${tier}'. Expected 1|2|3|4|all.`);
    } else if (arg.startsWith('--issue=')) {
      issue = arg.slice('--issue='.length).replace(/^#/, '');
      if (!VALID_ISSUES.has(issue)) throw new Error(`Invalid --issue value '${issue}'. Expected 101|104|105.`);
    } else if (arg.startsWith('--feature=')) {
      feature = arg.slice('--feature='.length).toUpperCase();
      if (!VALID_FEATURES.has(feature)) throw new Error(`Invalid --feature value '${feature}'. Expected F1..F8.`);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node test/e2e/run-e2e.mjs [--tier=1|2|3|4|all] [--issue=101|104|105] [--feature=F1..F8] [--json]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { tier, issue, feature, json };
}

function matchesFilter(test, { tier, issue, feature }) {
  if (tier !== 'all' && Number(tier) !== test.tier) return false;
  if (issue && !(test.issues || []).includes(issue)) return false;
  if (feature) {
    const fList = test.features ? test.features : [test.feature];
    if (!fList.includes(feature)) return false;
  }
  return true;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const allTests = [...tier1Tests, ...tier2Tests, ...tier3Tests, ...tier4Tests];
  const selected = allTests.filter(t => matchesFilter(t, opts));
  if (selected.length === 0) {
    if (opts.json) {
      console.log(JSON.stringify({
        total: 0,
        passed: 0,
        failed: 0,
        error: 'No tests matched filters',
        filters: opts,
      }, null, 2));
    } else {
      console.error(`No tests matched filters: ${JSON.stringify(opts)}`);
    }
    process.exit(1);
  }

  const startedAt = performance.now();
  const results = [];
  const tierSummary = {
    1: { total: 0, passed: 0, failed: 0 },
    2: { total: 0, passed: 0, failed: 0 },
    3: { total: 0, passed: 0, failed: 0 },
    4: { total: 0, passed: 0, failed: 0 },
  };
  const featureSummary = Object.fromEntries(
    [...VALID_FEATURES].map(f => [f, { total: 0, passed: 0, failed: 0 }]),
  );

  for (const test of selected) {
    const t0 = performance.now();
    let passed = true;
    let errorMessage = null;
    try {
      await test.run();
    } catch (err) {
      passed = false;
      errorMessage = err?.message || String(err);
    }
    const durationMs = Math.round(performance.now() - t0);
    results.push({
      id: test.id,
      tier: test.tier,
      feature: test.feature,
      features: test.features || [test.feature],
      issues: test.issues || [],
      name: test.name,
      status: passed ? 'PASS' : 'FAIL',
      durationMs,
      ...(errorMessage ? { error: errorMessage } : {}),
    });

    tierSummary[test.tier].total++;
    if (passed) tierSummary[test.tier].passed++;
    else tierSummary[test.tier].failed++;

    const primaryFeature = test.feature;
    if (featureSummary[primaryFeature]) {
      featureSummary[primaryFeature].total++;
      if (passed) featureSummary[primaryFeature].passed++;
      else featureSummary[primaryFeature].failed++;
    }

    if (!opts.json) {
      const tag = passed ? 'PASS' : 'FAIL';
      const issueLabel = test.issues?.length ? ` [#${test.issues.join(',#')}]` : '';
      console.log(`[${tag}] ${test.id} (T${test.tier}/${test.feature}${issueLabel}) ${test.name} (${durationMs}ms)`);
      if (!passed) {
        console.log(`       -> ${errorMessage.split(/\r?\n/)[0]}`);
      }
    }
  }

  const totalDurationMs = Math.round(performance.now() - startedAt);
  const totalPassed = results.filter(r => r.status === 'PASS').length;
  const totalFailed = results.length - totalPassed;

  const summary = {
    filters: opts,
    total: results.length,
    passed: totalPassed,
    failed: totalFailed,
    durationMs: totalDurationMs,
    tiers: tierSummary,
    features: featureSummary,
    results,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log('\n--- E2E Summary ---');
    console.log(`Total: ${summary.total} | Passed: ${summary.passed} | Failed: ${summary.failed} | Duration: ${totalDurationMs}ms`);
    console.log('By Tier:');
    for (const [tierKey, stat] of Object.entries(tierSummary)) {
      if (stat.total > 0) console.log(`  Tier ${tierKey}: ${stat.passed}/${stat.total} passed (${stat.failed} failed)`);
    }
    console.log('By Feature (primary):');
    for (const [fKey, stat] of Object.entries(featureSummary)) {
      if (stat.total > 0) console.log(`  ${fKey}: ${stat.passed}/${stat.total} passed (${stat.failed} failed)`);
    }
  }

  process.exit(totalFailed === 0 ? 0 : 1);
}

await main();
