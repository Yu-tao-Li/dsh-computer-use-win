import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { appendDriftLog } from '../mcp/workflow-healing.mjs';
import {
  WORKFLOWS_ROUTE,
  createWorkflowHttpHandler
} from '../mcp/workflow-http.mjs';
import {
  RECIPES_ROUTE,
  commitRecipeImport,
  createRecipeHttpHandler,
  dryRunRecipe,
  ejectRecipe,
  getRecipeDetail,
  loadRecipeIndex,
  matchesPathPrefix,
  previewRecipeImport,
  resetRecipe,
  validateRecipeManifest
} from '../mcp/recipe-store.mjs';
import { executeRecipeSteps, selectWarmRecipeTab } from '../mcp/server.mjs';
import { consumeImportRef, consumeIntentRef, consumeValuesRef } from '../mcp/workflow-refs.mjs';
import { getCase } from '../mcp/test-cases.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const builtinRecipesDir = path.join(repoRoot, 'recipes', 'builtin');
const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-http-recipes-'));

async function startServer(route, handler) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === route) return handler(req, res);
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function reqJson(baseUrl, pathWithQuery, { method = 'GET', headers = {}, body } = {}) {
  const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(baseUrl + pathWithQuery, {
    method,
    headers: {
      'x-wcu-request': '1',
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers
    },
    ...(payload !== undefined ? { body: payload } : {})
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

function invokeHandlerDirectly(handler, { method = 'GET', url = '/', headers = {}, remoteAddress = '127.0.0.1', body } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')];
    const req = {
      method,
      url,
      headers,
      socket: { remoteAddress },
      async *[Symbol.asyncIterator]() {
        for (const c of chunks) yield c;
      }
    };
    let statusCode = 200;
    let resHeaders = {};
    const out = [];
    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        resHeaders = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]));
      },
      end(chunk = '') {
        if (chunk) out.push(String(chunk));
        const text = out.join('');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: statusCode, headers: resHeaders, json, text });
      }
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

try {
  // =========================================================================
  // PART A: Workflow HTTP API (/dsh-computer-use-win/api/workflows)
  // =========================================================================
  const casesDir = path.join(tmpRoot, 'test-cases');
  const expDir = path.join(tmpRoot, 'experience');
  const env = { ...process.env, WCU_TEST_CASE_DIR: casesDir, WCU_EXPERIENCE_DIR: expDir };
  let indexChangedCount = 0;

  assert.equal(WORKFLOWS_ROUTE, '/dsh-computer-use-win/api/workflows');
  const wfHandler = createWorkflowHttpHandler({
    env,
    onIndexChanged: async () => {
      indexChangedCount++;
    }
  });
  const wfSrv = await startServer(WORKFLOWS_ROUTE, wfHandler);

  try {
    // 1. 4-gate loopback security & cache-control: no-store
    {
      const noHeader = await reqJson(wfSrv.baseUrl, `${WORKFLOWS_ROUTE}?op=list`, {
        headers: { 'x-wcu-request': '' }
      });
      assert.equal(noHeader.status, 403);
      assert.equal(noHeader.headers.get('cache-control'), 'no-store');

      const forwarded = await reqJson(wfSrv.baseUrl, `${WORKFLOWS_ROUTE}?op=list`, {
        headers: { 'x-forwarded-for': '10.0.0.5' }
      });
      assert.equal(forwarded.status, 403);

      const badHost = await invokeHandlerDirectly(wfHandler, {
        method: 'GET',
        url: `${WORKFLOWS_ROUTE}?op=list`,
        headers: { host: 'evil.example.com', 'x-wcu-request': '1' },
        remoteAddress: '127.0.0.1'
      });
      assert.equal(badHost.status, 403);
      assert.equal(badHost.headers['cache-control'], 'no-store');

      const badRemote = await invokeHandlerDirectly(wfHandler, {
        method: 'GET',
        url: `${WORKFLOWS_ROUTE}?op=list`,
        headers: { host: '127.0.0.1:8080', 'x-wcu-request': '1' },
        remoteAddress: '192.168.1.44'
      });
      assert.equal(badRemote.status, 403);
    }

    // 2. Payload size limits (64 KiB regular vs 512 KiB import) + exactKeys rejection
    {
      const badKeys = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
        method: 'POST',
        body: { op: 'draft-discard', draftId: 'draft-1234', draftDigest: 'abc', extraSneaky: 1 }
      });
      assert.equal(badKeys.status, 400);

      const bigRegular = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
        method: 'POST',
        body: { op: 'workflow-intent-ref', operation: 'start_record', browserTab: 't1', padding: 'x'.repeat(70 * 1024) }
      });
      assert.equal(bigRegular.status, 413);

      const hugeImport = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
        method: 'POST',
        body: { op: 'import-preview', format: 'devtools', payload: 'x'.repeat(530 * 1024) }
      });
      assert.equal(hugeImport.status, 413);
    }

    // 3. DevTools import-preview (zero disk writes!) -> import-commit (asDraft) -> draft-edit -> draft-promote
    const devtoolsPayload = {
      title: 'ArXiv Paper Lookup',
      steps: [
        { type: 'navigate', url: 'https://arxiv.org/search/?token=SHOULD_STRIP#frag' },
        { type: 'change', selectors: [['[data-testid="search-input"]'], ['#q']], value: 'TOP_SECRET_INPUT_VALUE' },
        { type: 'change', selectors: [['input[name="password"]']], value: 'SUPER_SECRET_PASSWORD' },
        { type: 'click', selectors: [['[data-testid="search-btn"]'], ['aria/Search[role="button"]']] }
      ]
    };

    const previewRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'import-preview', format: 'devtools', payload: devtoolsPayload }
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.json.ok, true);
    assert.ok(previewRes.json.previewToken);
    assert.ok(previewRes.json.expiresAt);
    assert.deepEqual(previewRes.json.permissions.origins, ['https://arxiv.org']);
    assert.ok(!previewRes.text.includes('TOP_SECRET_INPUT_VALUE'));
    assert.ok(!previewRes.text.includes('SUPER_SECRET_PASSWORD'));
    assert.ok(!previewRes.text.includes('SHOULD_STRIP'));

    // Assert ZERO disk writes happened on import-preview
    const dirEntriesAfterPreview = await readdir(casesDir).catch(() => []);
    assert.equal(dirEntriesAfterPreview.length, 0, 'import-preview must NOT write any files to disk');

    // Commit preview as draft
    const commitDraftRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'import-commit', previewToken: previewRes.json.previewToken, asDraft: true }
    });
    assert.equal(commitDraftRes.status, 200);
    assert.equal(commitDraftRes.json.ok, true);
    const { draftId, draftDigest } = commitDraftRes.json;
    assert.ok(draftId && draftDigest);

    // Reusing previewToken must fail (single-use)
    const replayPreviewRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'import-commit', previewToken: previewRes.json.previewToken, asDraft: true }
    });
    assert.equal(replayPreviewRes.status, 400);

    // GET list & draft-detail
    const list1 = await reqJson(wfSrv.baseUrl, `${WORKFLOWS_ROUTE}?op=list`);
    assert.equal(list1.status, 200);
    assert.equal(list1.json.drafts.length, 1);

    const draftDetail = await reqJson(wfSrv.baseUrl, `${WORKFLOWS_ROUTE}?op=draft-detail&draftId=${encodeURIComponent(draftId)}`);
    assert.equal(draftDetail.status, 200);
    assert.equal(draftDetail.json.draftDigest, draftDigest);

    // draft-edit with stale digest -> 409
    const staleDraftEdit = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'draft-edit', draftId, draftDigest: '0'.repeat(64), patch: { title: 'New' } }
    });
    assert.equal(staleDraftEdit.status, 409);

    // draft-edit rename field_1 -> query_term
    const draftEditRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: {
        op: 'draft-edit',
        draftId,
        draftDigest,
        patch: {
          title: 'ArXiv Paper Lookup Edited',
          parameterRenames: { field_1: 'query_term' }
        }
      }
    });
    assert.equal(draftEditRes.status, 200);
    assert.notEqual(draftEditRes.json.draftDigest, draftDigest);
    assert.equal(draftEditRes.json.draft.steps[1].inputKey, 'query_term');
    assert.equal(draftEditRes.json.draft.steps[2].sensitive, true);

    // draft-promote
    const promoteRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: {
        op: 'draft-promote',
        draftId,
        draftDigest: draftEditRes.json.draftDigest,
        name: 'arxiv-lookup',
        aliases: ['查论文']
      }
    });
    assert.equal(promoteRes.status, 200);
    assert.equal(promoteRes.json.saved, 'arxiv-lookup');
    assert.ok(promoteRes.json.digest && promoteRes.json.revision);
    assert.ok(indexChangedCount >= 1);

    // GET detail
    const detailRes = await reqJson(wfSrv.baseUrl, `${WORKFLOWS_ROUTE}?op=detail&name=arxiv-lookup`);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.json.digest, promoteRes.json.digest);
    assert.equal(detailRes.json.revision, promoteRes.json.revision);

    // 4. workflow-edit optimistic lock (409 on stale revision/digest)
    const staleWfEdit = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: {
        op: 'workflow-edit',
        name: 'arxiv-lookup',
        revision: 'stale-rev',
        digest: detailRes.json.digest,
        patch: { description: 'Updated desc' }
      }
    });
    assert.equal(staleWfEdit.status, 409);

    const wfEditRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: {
        op: 'workflow-edit',
        name: 'arxiv-lookup',
        revision: detailRes.json.revision,
        digest: detailRes.json.digest,
        patch: {
          description: 'Search papers on arXiv',
          aliases: ['查论文', '搜预印本']
        }
      }
    });
    assert.equal(wfEditRes.status, 200);
    assert.notEqual(wfEditRes.json.revision, detailRes.json.revision);

    // 5. workflow-values-ref: rejects sensitive key, signs safe key + zero-plaintext triggerPrompt
    const sensitiveValRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: {
        op: 'workflow-values-ref',
        name: 'arxiv-lookup',
        digest: wfEditRes.json.digest,
        values: { query_term: 'diffusion models', field_2: 'MY_SECRET_PW' }
      }
    });
    assert.equal(sensitiveValRes.status, 400);

    const secretInputVal = 'UNIQUE_PLAIN_VALUE_987654';
    const valRefRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: {
        op: 'workflow-values-ref',
        name: 'arxiv-lookup',
        digest: wfEditRes.json.digest,
        values: { query_term: secretInputVal }
      }
    });
    assert.equal(valRefRes.status, 200);
    assert.ok(valRefRes.json.valuesRef.startsWith('wcu-ref-'));
    assert.equal(typeof valRefRes.json.triggerPrompt, 'string');
    assert.ok(valRefRes.json.triggerPrompt.includes(valRefRes.json.valuesRef));
    assert.equal(valRefRes.json.triggerPrompt.includes(secretInputVal), false, 'triggerPrompt MUST contain ZERO plaintext values');
    assert.equal(valRefRes.text.includes(secretInputVal), false, 'HTTP response MUST NOT echo plaintext values');

    // Verify 100% interop with existing workflow-refs.mjs consumeValuesRef
    const consumedVals = await consumeValuesRef(valRefRes.json.valuesRef, {
      workflowName: 'arxiv-lookup',
      workflowDigest: wfEditRes.json.digest,
      env
    });
    assert.deepEqual(consumedVals, { query_term: secretInputVal });

    // 6. workflow-intent-ref & workflow-import-ref interop with existing workflow-refs.mjs
    const intentRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'workflow-intent-ref', operation: 'start_record', browserTab: 't1' }
    });
    assert.equal(intentRes.status, 200);
    const consumedIntent = await consumeIntentRef(intentRes.json.intentRef, { operation: 'start_record', browserTab: 't1' }, { env });
    assert.equal(consumedIntent.browserTab, 't1');

    const importRefRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'workflow-import-ref', devtoolsJson: devtoolsPayload }
    });
    assert.equal(importRefRes.status, 200);
    assert.ok(importRefRes.json.importRef.startsWith('wcu-ref-'));
    const consumedImport = await consumeImportRef(importRefRes.json.importRef, { env });
    assert.equal(consumedImport.source, 'devtools');

    // Mint a valuesRef before repin, then verify repin's recomputed SHA-256 invalidates it
    const preRepinValRef = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: {
        op: 'workflow-values-ref',
        name: 'arxiv-lookup',
        digest: wfEditRes.json.digest,
        values: { query_term: 'pre-repin-val' }
      }
    });
    assert.equal(preRepinValRef.status, 200);

    // 7. workflow-repin (dismiss & apply + recompute SHA-256)
    const drift1 = await appendDriftLog(casesDir, {
      workflowName: 'arxiv-lookup',
      workflowDigest: wfEditRes.json.digest,
      stepIndex: 3,
      healMethod: 'ax_locate_unique',
      oldSelector: '[data-testid="search-btn"]',
      suggestedSelector: '[data-testid="search-btn-v2"]',
      suggestedScore: 95
    });
    const dismissRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: {
        op: 'workflow-repin',
        name: 'arxiv-lookup',
        revision: wfEditRes.json.revision,
        digest: wfEditRes.json.digest,
        driftId: drift1.driftId,
        stepIndex: 3,
        action: 'dismiss'
      }
    });
    assert.equal(dismissRes.status, 200);
    assert.equal(dismissRes.json.driftStatus, 'dismissed');
    assert.equal(dismissRes.json.digest, wfEditRes.json.digest);

    const drift2 = await appendDriftLog(casesDir, {
      workflowName: 'arxiv-lookup',
      workflowDigest: wfEditRes.json.digest,
      stepIndex: 3,
      healMethod: 'ax_locate_unique',
      oldSelector: '[data-testid="search-btn"]',
      suggestedSelector: '[data-testid="search-btn-v3"]',
      suggestedScore: 95
    });
    const applyRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: {
        op: 'workflow-repin',
        name: 'arxiv-lookup',
        revision: wfEditRes.json.revision,
        digest: wfEditRes.json.digest,
        driftId: drift2.driftId,
        stepIndex: 3,
        action: 'apply'
      }
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.driftStatus, 'applied');
    assert.notEqual(applyRes.json.digest, wfEditRes.json.digest, 'Applying repin must recompute SHA-256 digest');
    const repinnedCase = await getCase('arxiv-lookup', env);
    assert.equal(repinnedCase.steps[3].selector, '[data-testid="search-btn-v3"]');
    assert.equal(repinnedCase.digest, applyRes.json.digest);
    // Pre-repin valuesRef must fail against the updated digest
    await assert.rejects(
      () => consumeValuesRef(preRepinValRef.json.valuesRef, { workflowName: 'arxiv-lookup', workflowDigest: applyRes.json.digest, env }),
      /WORKFLOW_REF_INVALID/
    );

    // 8. Export portable bundle (zero local paths, zero plaintext values) & portable import security
    const exportRes = await reqJson(wfSrv.baseUrl, `${WORKFLOWS_ROUTE}?op=export&name=arxiv-lookup`);
    assert.equal(exportRes.status, 200);
    assert.equal(exportRes.json.bundle.schemaVersion, 'dsh-workflow-bundle/v1');
    assert.doesNotMatch(exportRes.text, /[A-Za-z]:\\\\|file:\/\//i, 'Export must strip local machine paths');
    assert.doesNotMatch(exportRes.text, /"value"\s*:/, 'Export must contain zero plaintext values');

    // Tampered portable bundle with raw value rejected on import-preview
    const tamperedWithValue = structuredClone(exportRes.json.bundle);
    tamperedWithValue.workflow.steps[1].value = 'leaked-secret';
    const badValImport = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'import-preview', format: 'portable', payload: tamperedWithValue }
    });
    assert.equal(badValImport.status, 400);

    // Tampered portable bundle with javascript: URL rejected
    const tamperedJsUrl = structuredClone(exportRes.json.bundle);
    tamperedJsUrl.workflow.steps[0].urlTemplate = 'javascript:alert(1)';
    const badJsImport = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'import-preview', format: 'portable', payload: tamperedJsUrl }
    });
    assert.equal(badJsImport.status, 400);

    // Portable bundle carrying forged skipApproval/trusted flags: commit strips exemptions & recomputes local SHA-256
    const untrustedBundle = structuredClone(exportRes.json.bundle);
    delete untrustedBundle.bundleDigest;
    untrustedBundle.trusted = true;
    untrustedBundle.skipApproval = true;
    untrustedBundle.workflow.trusted = true;
    untrustedBundle.workflow.steps[3].risky = false; // attempt to downgrade click risk

    const portPreview = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'import-preview', format: 'portable', payload: untrustedBundle }
    });
    assert.equal(portPreview.status, 200);
    assert.equal(portPreview.json.permissions.nameConflict, true);

    const portCommit = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'import-commit', previewToken: portPreview.json.previewToken, name: 'arxiv-lookup-copy' }
    });
    assert.equal(portCommit.status, 200);
    const copiedCase = await getCase('arxiv-lookup-copy', env);
    assert.equal(Object.hasOwn(copiedCase, 'trusted'), false);
    assert.equal(Object.hasOwn(copiedCase, 'skipApproval'), false);
    assert.equal(copiedCase.steps[3].risky, true, 'Imported click step must never inherit forged exemption');
    assert.equal(copiedCase.digest, portCommit.json.digest);

    // 9. draft-discard
    const preview2 = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'import-preview', format: 'devtools', payload: devtoolsPayload }
    });
    const draft2 = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'import-commit', previewToken: preview2.json.previewToken, asDraft: true }
    });
    const discardRes = await reqJson(wfSrv.baseUrl, WORKFLOWS_ROUTE, {
      method: 'POST',
      body: { op: 'draft-discard', draftId: draft2.json.draftId, draftDigest: draft2.json.draftDigest }
    });
    assert.equal(discardRes.status, 200);
    assert.equal(discardRes.json.discarded, draft2.json.draftId);
  } finally {
    await new Promise((resolve) => wfSrv.server.close(resolve));
  }

  // =========================================================================
  // PART B: Declarative Site Recipes & Builtin Recipes
  // =========================================================================
  const recipeDataDir = path.join(tmpRoot, 'recipes-data');
  const recipeRoots = {
    builtinDir: builtinRecipesDir,
    installedDir: path.join(recipeDataDir, 'installed'),
    overridesDir: path.join(recipeDataDir, 'overrides'),
    indexFile: path.join(recipeDataDir, 'index.json')
  };

  // 1. Builtin recipes exist, valid, lazy-indexed with zero steps in index.json
  {
    const idx1 = await loadRecipeIndex(recipeRoots);
    assert.equal(idx1.fromCache, false);
    const sites = idx1.recipes.map((r) => r.site).sort();
    assert.deepEqual(sites, [
      'arxiv-paper-meta',
      'github-repo-meta',
      'huggingface-models',
      'mdn-web-docs',
      'npm-package-meta',
      'pypi-package-meta',
      'wikipedia-summary',
    ]);
    for (const r of idx1.recipes) {
      assert.equal(r.source, 'builtin');
      assert.equal(Object.hasOwn(r, 'steps'), false, 'Lazy index must not embed full steps');
    }
    const idx2 = await loadRecipeIndex(recipeRoots);
    assert.equal(idx2.fromCache, true, 'Second loadRecipeIndex with unchanged stamp must hit cache');

    const ghDetail = await getRecipeDetail(recipeRoots, 'github-repo-meta');
    assert.equal(ghDetail.source, 'builtin');
    assert.equal(ghDetail.manifest.schemaVersion, 'dsh-site-recipe/v1');

    const arxivDetail = await getRecipeDetail(recipeRoots, 'arxiv-paper-meta', 'search');
    assert.equal(arxivDetail.command, 'search');
    assert.equal(arxivDetail.commandSpec.risk.readOnly, true);

    // Dry-run both builtin recipes
    const dryArxiv = await dryRunRecipe(arxivDetail.manifest, { query: 'world model', searchtype: 'title' }, { command: 'search' });
    assert.equal(dryArxiv.ok, true);
    assert.equal(dryArxiv.dryRun, true);
    assert.equal(dryArxiv.readOnly, true);
    assert.ok(dryArxiv.previewUrls[0].startsWith('https://arxiv.org/search/'));
    assert.ok(dryArxiv.previewUrls[0].includes('query=world+model') || dryArxiv.previewUrls[0].includes('query=world%20model'));

    const dryGh = await dryRunRecipe(ghDetail.manifest, { query: 'computer use' }, { command: 'search' });
    assert.equal(dryGh.ok, true);
    assert.ok(dryGh.previewUrls[0].startsWith('https://github.com/search'));
  }

  // 2. Hard security rejections: .js/.mjs/.cjs, symlinks/junctions, wildcard origins, readOnly mismatch, unsafe extract attr
  {
    // .js file in directory
    const evilJsDir = path.join(tmpRoot, 'evil-js-recipe');
    await mkdir(evilJsDir, { recursive: true });
    const validManifest = JSON.parse(await readFile(path.join(builtinRecipesDir, 'arxiv-paper-meta', 'manifest.json'), 'utf8'));
    await writeFile(path.join(evilJsDir, 'manifest.json'), JSON.stringify({ ...validManifest, site: 'evil-js' }), 'utf8');
    await writeFile(path.join(evilJsDir, 'helper.mjs'), 'export default 1;\n', 'utf8');
    await assert.rejects(() => previewRecipeImport({ dirPath: evilJsDir }), /RECIPE_UNSAFE_CONTENT/);

    // Symlink / junction inside directory
    const targetDir = path.join(tmpRoot, 'outside-target');
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, 'secret.txt'), 'secret', 'utf8');
    const evilLinkDir = path.join(tmpRoot, 'evil-link-recipe');
    await mkdir(evilLinkDir, { recursive: true });
    await writeFile(path.join(evilLinkDir, 'manifest.json'), JSON.stringify({ ...validManifest, site: 'evil-link' }), 'utf8');
    const linkPath = path.join(evilLinkDir, 'linked');
    await symlink(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(() => previewRecipeImport({ dirPath: evilLinkDir }), /RECIPE_UNSAFE_CONTENT/);

    // Wildcard origin
    const wildcardManifest = structuredClone(validManifest);
    wildcardManifest.site = 'evil-wildcard';
    wildcardManifest.match.origins = ['https://*.arxiv.org'];
    await assert.rejects(() => previewRecipeImport(wildcardManifest), /RECIPE_INVALID|RECIPE_ORIGIN_MISMATCH/);

    // readOnly: true smuggling set_value
    const mismatchManifest = structuredClone(validManifest);
    mismatchManifest.site = 'evil-readonly';
    mismatchManifest.commands.search.steps.push({ type: 'set_value', selector: '#q', inputKey: 'query' });
    await assert.rejects(() => previewRecipeImport(mismatchManifest), /RECIPE_RISK_MISMATCH/);

    // extract attr: "value" or "innerHTML" forbidden
    const badExtractManifest = structuredClone(validManifest);
    badExtractManifest.site = 'evil-extract';
    badExtractManifest.commands.search.steps[2].fields.secret = { selector: 'input', attr: 'value' };
    await assert.rejects(() => previewRecipeImport(badExtractManifest), /RECIPE_UNSAFE_CONTENT/);

    // Cross-origin step URL rejected
    const crossOriginManifest = structuredClone(validManifest);
    crossOriginManifest.site = 'evil-origin';
    crossOriginManifest.commands.search.steps[0].urlTemplate = 'https://evil.example.com/steal';
    await assert.rejects(() => previewRecipeImport(crossOriginManifest), /RECIPE_ORIGIN_MISMATCH/);

    // P0-3: wait_for without selector or urlPrefix must be rejected (never silently ok=true)
    const emptyWaitManifest = structuredClone(validManifest);
    emptyWaitManifest.site = 'evil-empty-wait';
    emptyWaitManifest.commands.search.steps[1] = { type: 'wait_for', timeoutMs: 1000 };
    await assert.rejects(() => previewRecipeImport(emptyWaitManifest), /RECIPE_INVALID/);

    // Stray .cjs file inside installed recipe dir rejected on both loadRecipeIndex & getRecipeDetail
    const injectedBadDir = path.join(recipeRoots.installedDir, 'injected-bad');
    await mkdir(injectedBadDir, { recursive: true });
    await writeFile(path.join(injectedBadDir, 'manifest.json'), JSON.stringify({ ...validManifest, site: 'injected-bad' }), 'utf8');
    await writeFile(path.join(injectedBadDir, 'payload.cjs'), 'module.exports = {};\n', 'utf8');
    const idxWithBad = await loadRecipeIndex(recipeRoots);
    assert.equal(idxWithBad.recipes.some((r) => r.site === 'injected-bad'), false);
    assert.equal(idxWithBad.rejected.some((r) => r.site === 'injected-bad' && /RECIPE_UNSAFE_CONTENT/.test(r.error)), true);
    await assert.rejects(() => getRecipeDetail(recipeRoots, 'injected-bad'), /RECIPE_UNSAFE_CONTENT/);
    await rm(injectedBadDir, { recursive: true, force: true });

    // dryRunRecipe with read-only probe detecting LOGIN_REQUIRED
    const dryBlocked = await dryRunRecipe(
      validManifest,
      { query: 'agents' },
      {
        command: 'search',
        probeFn: async () => ({ blockedReason: 'LOGIN_REQUIRED' })
      }
    );
    assert.equal(dryBlocked.ok, false);
    assert.equal(dryBlocked.preconditions.blockedReason, 'LOGIN_REQUIRED');

    // R2-04: Segment-boundary path prefix matching, pre-dispatch check & warm-tab path filtering
    {
      assert.equal(matchesPathPrefix('/catalog', '/catalog'), true);
      assert.equal(matchesPathPrefix('/catalog/', '/catalog'), true);
      assert.equal(matchesPathPrefix('/catalog/one', '/catalog'), true);
      assert.equal(matchesPathPrefix('/catalogue', '/catalog'), false, '/catalogue MUST NOT match /catalog');
      assert.equal(matchesPathPrefix('/news', '/catalog'), false);
      assert.equal(matchesPathPrefix('/anything', '/'), true);

      const makeCatalogManifest = (targetPath) => ({
        schemaVersion: 'dsh-site-recipe/v1',
        site: 'r2-04-catalog',
        version: '1.0.0',
        title: 'R2-04 Catalog Scope Check',
        match: {
          origins: ['https://shop.example.org'],
          domains: ['shop.example.org'],
          pathPrefixes: ['/catalog']
        },
        commands: {
          browse: {
            summary: 'Browse catalog',
            risk: { readOnly: true, level: 'read', sideEffects: [] },
            steps: [
              {
                type: 'navigate',
                urlTemplate: `https://shop.example.org${targetPath}`,
                origin: 'https://shop.example.org'
              },
              {
                type: 'extract',
                mode: 'single',
                containerSelector: 'body',
                fields: { heading: { selector: 'h1', attr: 'text', maxLen: 120 } }
              }
            ]
          }
        }
      });

      for (const badPath of ['/news', '/catalogue']) {
        const badManifest = makeCatalogManifest(badPath);
        assert.throws(() => validateRecipeManifest(badManifest), /RECIPE_PATH_MISMATCH/, `validateRecipeManifest must reject ${badPath}`);
        await assert.rejects(() => previewRecipeImport(badManifest), /RECIPE_PATH_MISMATCH/, `previewRecipeImport must reject ${badPath}`);
        await assert.rejects(
          () => dryRunRecipe(badManifest, {}, { command: 'browse', checkPolicy: true }),
          /RECIPE_PATH_MISMATCH/,
          `dryRunRecipe(manifest) must reject ${badPath}`
        );
        const rawDetail = {
          site: badManifest.site,
          command: 'browse',
          manifest: badManifest,
          commandSpec: badManifest.commands.browse
        };
        await assert.rejects(
          () => dryRunRecipe(rawDetail, {}, { checkPolicy: true }),
          /RECIPE_PATH_MISMATCH/,
          `dryRunRecipe(detail, checkPolicy=true) must reject ${badPath}`
        );

        let navCalls = 0;
        const fakeBrowser = { source: 'agent', status: 'connected', cdp: { closed: false } };
        const fakeTab = { key: 't_r204', url: 'https://shop.example.org/catalog/index', browser: fakeBrowser, documentVersion: 1 };
        const fakeLane = {
          backendOf: () => 'cdp',
          batchState: async () => ({ url: fakeTab.url, document: 'd1', load: 1, dialog: false, closed: false }),
          send: async () => ({ result: { value: { scopeError: null, containerCount: 1, data: { heading: 'Nope' } } } })
        };
        const execOut = await executeRecipeSteps({
          detail: rawDetail,
          resolvedParams: {},
          lane: fakeLane,
          tab: fakeTab,
          request: {},
          cooldownMap: new Map(),
          navigateStep: async () => {
            navCalls++;
            return { isError: false, data: { ok: true } };
          }
        });
        assert.equal(navCalls, 0, `executeRecipeSteps must dispatch 0 navigateStep calls for out-of-scope path ${badPath}`);
        assert.equal(execOut.ok, false);
        assert.equal(execOut.reason, 'RECIPE_PATH_MISMATCH');
        assert.equal(execOut.v7?.dispatch, 'not_sent');
        assert.equal(execOut.v7?.outcome, 'rejected');
      }

      // selectWarmRecipeTab must skip same-origin tabs whose path does not match pathPrefixes (/draft, /catalogue)
      const validCatalogManifest = makeCatalogManifest('/catalog/one');
      const validCatalogDetail = {
        site: validCatalogManifest.site,
        command: 'browse',
        manifest: validCatalogManifest,
        commandSpec: validCatalogManifest.commands.browse
      };
      const agentBrowser = { source: 'agent', status: 'connected', cdp: { closed: false } };
      const draftTab = { key: 't_draft', url: 'https://shop.example.org/draft', browser: agentBrowser };
      const catalogueTab = { key: 't_catalogue', url: 'https://shop.example.org/catalogue', browser: agentBrowser };
      const draftOnlyLane = {
        browsers: new Map([['agent', agentBrowser]]),
        tabs: new Map([
          [draftTab.key, draftTab],
          [catalogueTab.key, catalogueTab]
        ]),
        recordingTabs: new Set(),
        pages: async () => [],
        backendOf: () => 'cdp'
      };
      const selectedWarm = await selectWarmRecipeTab({ lane: draftOnlyLane, detail: validCatalogDetail, env: {} });
      assert.equal(selectedWarm, null, 'selectWarmRecipeTab must skip /draft and /catalogue tabs when pathPrefixes is ["/catalog"]');
    }
  }

  // 3. previewRecipeImport -> commitRecipeImport -> eject -> override precedence -> reset
  {
    const customManifest = JSON.parse(await readFile(path.join(builtinRecipesDir, 'arxiv-paper-meta', 'manifest.json'), 'utf8'));
    customManifest.site = 'custom-docs-meta';
    customManifest.title = 'Custom Docs Meta';
    customManifest.match = { origins: ['https://docs.example.org'], domains: ['docs.example.org'], pathPrefixes: ['/search'] };
    customManifest.commands = {
      search: {
        summary: 'Search docs',
        risk: { readOnly: true, level: 'read', sideEffects: [] },
        parameters: { q: { type: 'string', required: true, maxLength: 100 } },
        steps: [
          {
            type: 'navigate',
            urlTemplate: 'https://docs.example.org/search',
            origin: 'https://docs.example.org',
            queryParams: [{ name: 'q', paramKey: 'q', required: true, maxLen: 100 }]
          },
          { type: 'wait_for', selector: 'main.results', timeoutMs: 5000 },
          {
            type: 'extract',
            mode: 'list',
            containerSelector: 'article.item',
            maxItems: 10,
            fields: { title: { selector: 'h2', attr: 'text', maxLen: 160 } }
          }
        ]
      }
    };

    const preview = await previewRecipeImport(customManifest);
    assert.equal(preview.ok, true);
    assert.ok(preview.previewToken);
    assert.deepEqual(preview.permissions.origins, ['https://docs.example.org']);

    const committed = await commitRecipeImport(recipeRoots, preview.previewToken);
    assert.equal(committed.ok, true);
    assert.equal(committed.site, 'custom-docs-meta');
    assert.equal(committed.source, 'installed');

    // Single-use token cannot be replayed
    await assert.rejects(() => commitRecipeImport(recipeRoots, preview.previewToken), /RECIPE_PREVIEW_INVALID/);

    // Eject creates override with higher precedence than installed/builtin
    const ejected = await ejectRecipe(recipeRoots, 'custom-docs-meta');
    assert.equal(ejected.ok, true);
    assert.equal(ejected.source, 'override');

    // Modify override title and confirm overrides > installed
    const overrideData = JSON.parse(await readFile(ejected.file, 'utf8'));
    overrideData.title = 'Overridden Custom Docs';
    await writeFile(ejected.file, JSON.stringify(overrideData, null, 2), 'utf8');

    const detailOverridden = await getRecipeDetail(recipeRoots, 'custom-docs-meta');
    assert.equal(detailOverridden.source, 'override');
    assert.equal(detailOverridden.isOverridden, true);
    assert.equal(detailOverridden.manifest.title, 'Overridden Custom Docs');

    // Reset moves override to .reset-backup and restores installed
    const resetRes = await resetRecipe(recipeRoots, 'custom-docs-meta');
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.restoredSource, 'installed');
    assert.ok(resetRes.backupDir.includes('.reset-backup'));

    const detailRestored = await getRecipeDetail(recipeRoots, 'custom-docs-meta');
    assert.equal(detailRestored.source, 'installed');
    assert.equal(detailRestored.manifest.title, 'Custom Docs Meta');
  }

  // 4. Recipe HTTP handler (/dsh-computer-use-win/api/recipes)
  {
    assert.equal(RECIPES_ROUTE, '/dsh-computer-use-win/api/recipes');
    const rHandler = createRecipeHttpHandler({ roots: recipeRoots });
    const rSrv = await startServer(RECIPES_ROUTE, rHandler);
    try {
      const denied = await reqJson(rSrv.baseUrl, `${RECIPES_ROUTE}?op=list`, { headers: { 'x-wcu-request': '' } });
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get('cache-control'), 'no-store');

      const listRes = await reqJson(rSrv.baseUrl, `${RECIPES_ROUTE}?op=list`);
      assert.equal(listRes.status, 200);
      assert.ok(listRes.json.recipes.some((r) => r.site === 'github-repo-meta'));
      assert.ok(listRes.json.recipes.some((r) => r.site === 'arxiv-paper-meta'));

      const detailRes = await reqJson(rSrv.baseUrl, `${RECIPES_ROUTE}?op=detail&site=arxiv-paper-meta&command=search`);
      assert.equal(detailRes.status, 200);
      assert.equal(detailRes.json.command, 'search');

      const dryRes = await reqJson(rSrv.baseUrl, RECIPES_ROUTE, {
        method: 'POST',
        body: { op: 'dry-run', site: 'arxiv-paper-meta', command: 'search', params: { query: 'agents' } }
      });
      assert.equal(dryRes.status, 200);
      assert.equal(dryRes.json.dryRun, true);

      const ejectHttp = await reqJson(rSrv.baseUrl, RECIPES_ROUTE, {
        method: 'POST',
        body: { op: 'eject', site: 'arxiv-paper-meta' }
      });
      assert.equal(ejectHttp.status, 200);
      assert.equal(ejectHttp.json.source, 'override');

      const resetHttp = await reqJson(rSrv.baseUrl, RECIPES_ROUTE, {
        method: 'POST',
        body: { op: 'reset', site: 'arxiv-paper-meta' }
      });
      assert.equal(resetHttp.status, 200);
      assert.equal(resetHttp.json.restoredSource, 'builtin');
    } finally {
      await new Promise((resolve) => rSrv.server.close(resolve));
    }
  }

  console.log('PASS: test/workflow-http-and-recipes.mjs');
} finally {
  await rm(tmpRoot, { recursive: true, force: true });
}
