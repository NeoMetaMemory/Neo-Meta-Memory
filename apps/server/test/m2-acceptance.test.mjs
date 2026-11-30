import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { issueAssignment } from '@nmm/auth';
import { createMemoryRuntime } from '../dist/index.js';
import { reportB, reportInput, task, owner, condition, outcomeRef } from '../../cli/dist/fixture.js';
import { cleanupDir, runCli, assertWrappedOnly } from './helpers.mjs';

const fixture = name => JSON.parse(readFileSync(new URL(`../../../fixtures/t10-${name}.json`, import.meta.url), 'utf8'));

test('T10 late reports and competing April measurements preserve history, precedence and review', async t => {
  const april = fixture('april-14');
  const march = fixture('late-march-8');
  const conflicting = fixture('conflicting-april-13');
  const dir = mkdtempSync(join(tmpdir(), 'nmm-m2-test-'));
  t.after(() => cleanupDir(dir));
  runCli(dir, ['issuer', 'init']);
  runCli(dir, ['issuer', 'register', '--company', [april.scope.companyId, reportB.scope.companyId].join(',')]);
  const keys = JSON.parse(readFileSync(join(dir, 'owner', 'issuer.json'), 'utf8'));
  function mint(scope, subject, operations) {
    return issueAssignment({ id: randomUUID(), issuerId: keys.id, subject, companyId: scope.companyId,
      teamId: scope.teamId, projectId: scope.projectId, role: 'ingestion', operations,
      tokenBudget: 4000, expiresAt: new Date(Date.now() + 3600000).toISOString() }, keys);
  }
  function policy(sourcePrecedence) {
    writeFileSync(join(dir, 'companies.json'), JSON.stringify({ [april.scope.companyId]: {
      sourceKinds: ['campaign-system', 'manual-report'], ingestionRoles: ['ingestion'], sourcePrecedence,
    } }));
  }
  const token = mint(april.scope, owner, ['read', 'capture', 'correct', 'decide', 'review', 'record_work']);
  const foreign = mint(reportB.scope, 'foreign', ['read', 'review']);
  const evidence = (ref, asOf) => ({ evidenceRef: { ...ref, locator: '$.value' }, ...(asOf ? { asOf } : {}) });
  policy(['campaign-system', 'manual-report']);
  let runtime = await createMemoryRuntime({ dataDir: dir });
  try {
    let service = runtime.service;
    const first = await service.capture(token, reportInput(april, 'april'));
    const premise = outcomeRef(await service.recall(token, { task }), 14, first.ref);
    const decision = await service.recordDecision(token, { owner, action: 'repeat campaign', alternatives: ['pause campaign'], evidenceRefs: [premise], condition });
    const late = await service.capture(token, reportInput(march, 'late-march'));
    const afterLate = await service.recall(token, { task });
    assertWrappedOnly(afterLate.text, '"value":14');
    assertWrappedOnly(afterLate.text, '"value":8');
    assert.ok(!afterLate.text.includes('"conflicted":true'));
    assert.deepEqual(await service.listReviews(token, {}), []);
    assertWrappedOnly((await service.cite(token, evidence(late.ref, { validPeriod: march.payload.validPeriod }))).text, '"value":8');
    assertWrappedOnly((await service.cite(token, evidence(first.ref, { validPeriod: april.payload.validPeriod }))).text, '"value":14');
    const second = await service.capture(token, reportInput(conflicting, 'second-april'));
    async function assertConflict(preferred, alternate) {
      const recalled = await service.recall(token, { task });
      assertWrappedOnly(recalled.text, '"conflicted":true');
      assertWrappedOnly(recalled.text, `"value":${preferred},"preferred":true`);
      assertWrappedOnly(recalled.text, `"value":${alternate},"units":"count","trustStatus":"confirmed","preferred":false`);
      assertWrappedOnly(recalled.text, '"value":8');
      for (const ref of [first.ref, second.ref, late.ref]) {
        assert.ok(recalled.cards.some(card => card.evidenceRefs.some(item => item.id === ref.id && item.revision === ref.revision)));
      }
      const reviews = await service.listReviews(token, {});
      assert.equal(reviews.length, 1);
      assert.equal(reviews[0].state, 'open');
      assert.equal(reviews[0].decisionId, decision.id);
      assert.equal(reviews[0].owner, owner);
      const isolated = await service.recall(foreign, { task });
      assert.deepEqual(isolated.cards, []);
      assert.deepEqual(isolated.omittedRefs, []);
      assert.equal(isolated.text, '');
      for (const ref of [first.ref, second.ref, late.ref]) await assert.rejects(service.cite(foreign, evidence(ref)), { code: 'NOT_FOUND' });
      assert.deepEqual(await service.listReviews(foreign, {}), []);
    }
    await assertConflict(14, 13);
    assertWrappedOnly((await service.cite(token, evidence(second.ref))).text, '"value":13');
    await runtime.close();
    runtime = undefined;
    policy(['manual-report', 'campaign-system']);
    runtime = await createMemoryRuntime({ dataDir: dir });
    service = runtime.service;
    await assertConflict(13, 14);
  } finally {
    await runtime?.close();
  }
});

test('T10 corrected source period removes stale decision premises', async t => {
  const april = fixture('april-14');
  const march = fixture('late-march-8');
  const competing = fixture('conflicting-april-13');
  const dir = mkdtempSync(join(tmpdir(), 'nmm-m2-period-correction-'));
  t.after(() => cleanupDir(dir));
  runCli(dir, ['issuer', 'init']);
  runCli(dir, ['issuer', 'register', '--company', april.scope.companyId]);
  const keys = JSON.parse(readFileSync(join(dir, 'owner', 'issuer.json'), 'utf8'));
  const assignment = { id: randomUUID(), issuerId: keys.id, subject: owner, companyId: april.scope.companyId,
    teamId: april.scope.teamId, projectId: april.scope.projectId, role: 'ingestion',
    operations: ['read', 'capture', 'correct', 'decide', 'review'], tokenBudget: 4000,
    expiresAt: new Date(Date.now() + 3600000).toISOString() };
  const token = issueAssignment(assignment, keys);
  writeFileSync(join(dir, 'companies.json'), JSON.stringify({ [april.scope.companyId]: {
    sourceKinds: ['campaign-system', 'manual-report'], ingestionRoles: ['ingestion'],
    sourcePrecedence: ['campaign-system', 'manual-report'],
  } }));
  const runtime = await createMemoryRuntime({ dataDir: dir });
  try {
    const { service } = runtime;
    const first = await service.capture(token, reportInput(april, 'april'));
    const premise = outcomeRef(await service.recall(token, { task }), 14, first.ref);
    await service.recordDecision(token, { owner, action: 'repeat campaign', alternatives: ['pause'], evidenceRefs: [premise], condition });
    await service.correct(token, reportInput(march, 'correct-period', first.ref));
    const second = await service.capture(token, reportInput(competing, 'remaining-april'));
    const current = await runtime.host.storage.queryClaims({ assignment, scope: april.scope }, { validPeriod: april.payload.validPeriod });
    assert.deepEqual(current.filter(c => c.type === 'outcome').map(c => [c.value, c.conflicted]), [[13, false]]);
    const recalled = await service.recall(token, { task });
    assertWrappedOnly(recalled.text, '"value":13');
    assert.ok(!recalled.text.includes('"value":14'));
    assert.ok(!recalled.text.includes('Conflicting sources'));
    assert.ok(recalled.cards.some(c => c.evidenceRefs.some(ref => ref.id === second.ref.id)));
    assert.deepEqual(await service.listReviews(token, {}), []);
  } finally {
    await runtime.close();
  }
});
