import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { issueAssignment } from '@nmm/auth';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, createMemoryRuntime, isWrappedUntrustedContent, startServer } from '../dist/index.js';
import { reportA, reportB, reportInput, task, owner, condition, outcomeRef } from '../../cli/dist/fixture.js';
import { assertWrappedOnly, cleanupDir, runCli } from './helpers.mjs';

const correction = value => JSON.parse(readFileSync(new URL(`../../../fixtures/company-a-april-correction-${value}.json`, import.meta.url), 'utf8'));
const read = ['read'];
const full = ['read', 'capture', 'correct', 'decide', 'review', 'record_work'];

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-m2-test-'));
  t.after(() => cleanupDir(dir));
  runCli(dir, ['issuer', 'init']);
  runCli(dir, ['issuer', 'register', '--company', reportA.scope.companyId]);
  writeFileSync(join(dir, 'companies.json'), JSON.stringify({
    [reportA.scope.companyId]: {
      sourceKinds: ['campaign-system'],
      ingestionRoles: ['ingestion'],
    },
  }));
  const keys = JSON.parse(readFileSync(join(dir, 'owner', 'issuer.json'), 'utf8'));
  function mint(scope, subject, operations, overrides = {}) {
    const assignment = {
      id: randomUUID(),
      issuerId: keys.id,
      subject,
      companyId: scope.companyId,
      teamId: scope.teamId,
      projectId: scope.projectId,
      role: 'ingestion',
      operations,
      tokenBudget: 2000,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      ...overrides,
    };
    return { token: issueAssignment(assignment, keys), assignment };
  }
  return { dir, keys, mint, issue: (...args) => mint(...args).token };
}

describe('T12 supersede and review lifecycle completion', () => {
  test('T12 supersede: 12 -> 9 -> 8 -> 12 accumulates 9 and 8 on one review, supersedes at 12 with notice in listReviews and handoff, decision unchanged', async t => {
    const f = setup(t);
    const runtime = await createMemoryRuntime({ dataDir: f.dir });
    const { service } = runtime;
    try {
      const token = f.issue(reportA.scope, owner, full);
      const readOnly = f.issue(reportA.scope, 'worker-read', read);

      // T2 decision: 12 inquiries, condition >= 10
      const first = await service.capture(token, reportInput(reportA, 't12-seed'));
      const premise = outcomeRef(await service.recall(token, { task }), 12, first.ref);
      const decision = await service.recordDecision(token, {
        owner,
        action: 'repeat campaign',
        alternatives: ['pause campaign'],
        evidenceRefs: [premise],
        condition,
      });
      assert.equal(decision.status, 'approved');

      // Correct to 9, then 8, then 12 without resolving
      const nine = await service.correct(token, reportInput(correction(9), 't12-9', first.ref));
      const claim9 = outcomeRef(await service.recall(token, { task }), 9, nine.ref);

      const payload8 = { ...reportA.payload, value: 8 };
      const eight = await service.correct(token, {
        requestKey: 't12-8',
        sourceKind: reportA.sourceKind,
        payload: payload8,
        previous: nine.ref,
      });
      const claim8 = outcomeRef(await service.recall(token, { task }), 8, eight.ref);

      const midReviews = await service.listReviews(token, {});
      assert.equal(midReviews.length, 1);
      assert.equal(midReviews[0].state, 'open');
      assert.deepEqual(midReviews[0].entries.map(e => e.triggeringRevision), [claim9, claim8]);

      const restored = await service.correct(token, {
        requestKey: 't12-12',
        sourceKind: reportA.sourceKind,
        payload: reportA.payload,
        previous: eight.ref,
      });
      const claim12 = outcomeRef(await service.recall(token, { task }), 12, restored.ref);

      // Replay 12: still one review, no duplicate entry
      await service.correct(token, {
        requestKey: 't12-12',
        sourceKind: reportA.sourceKind,
        payload: reportA.payload,
        previous: eight.ref,
      });

      const allReviews = await service.listReviews(token, {});
      assert.equal(allReviews.length, 1);
      assert.deepEqual(await service.listReviews(token, { state: 'open' }), []);

      const superseded = await service.listReviews(token, { state: 'superseded' });
      assert.equal(superseded.length, 1);
      assert.equal(superseded[0].id, midReviews[0].id);
      assert.equal(superseded[0].owner, owner);
      assert.equal(superseded[0].state, 'superseded');
      assert.deepEqual(superseded[0].entries.map(e => e.triggeringRevision), [claim9, claim8]);
      assert.deepEqual(superseded[0].supersededBy, claim12);
      assertWrappedOnly(superseded[0].supersededReason, 'Premise returned within condition');

      const ownerHandoff = await service.handoff(token, {});
      assert.deepEqual(ownerHandoff.openReviews, []);
      assert.equal(ownerHandoff.recentChanges?.length, 1);
      assert.equal(ownerHandoff.recentChanges[0].id, midReviews[0].id);
      assert.equal(ownerHandoff.recentChanges[0].state, 'superseded');
      assert.deepEqual(ownerHandoff.recentChanges[0].supersededBy, claim12);
      assertWrappedOnly(ownerHandoff.recentChanges[0].supersededReason, 'Premise returned within condition');
      assert.equal(ownerHandoff.decisions.length, 1);
      assert.equal(ownerHandoff.decisions[0].revision, 1);
      assert.equal(ownerHandoff.decisions[0].status, 'approved');

      // Read-only caller without `review` does not receive private review entries or supersession notes
      const workerHandoff = await service.handoff(readOnly, {});
      assert.deepEqual(workerHandoff.openReviews, []);
      assert.equal(workerHandoff.recentChanges, undefined);
      assert.ok(!JSON.stringify(workerHandoff).includes('Premise returned within condition'));
    } finally {
      await runtime.close();
    }
  });

  test('T12 supersede: pending premises queue, confirmClaim HTTP-only (reject vs confirm), and reassign without changing decision', async t => {
    const f = setup(t);
    const running = await startServer({ dataDir: f.dir, httpPort: 0, enableHttp: true, enableMcp: false });
    const ownerToken = f.issue(reportA.scope, owner, full);
    const workerToken = f.issue(reportA.scope, 'agent-worker', ['read', 'capture'], { role: 'worker' });
    // Only a person confirms or rejects. These are people with and without `read`, and agents holding `review`.
    const supervisorToken = f.issue(reportA.scope, 'supervisor-bob', ['read', 'review'], { role: 'human' });
    const reviewOnlyToken = f.issue(reportA.scope, 'reviewer-carol', ['review'], { role: 'human' });
    const selfReviewingWorker = f.issue(reportA.scope, 'agent-worker', ['read', 'capture', 'review'], { role: 'worker' });
    const authorAsPerson = f.issue(reportA.scope, 'agent-worker', ['read', 'review'], { role: 'human' });

    let activeToken = ownerToken;
    const mcp = createMcpServer(running.runtime.service, () => activeToken);
    const client = new Client({ name: 'm2-t12', version: '1.0.0' }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(st), client.connect(ct)]);

    const post = async (path, token, body) => {
      const headers = { 'Content-Type': 'application/json' };
      if (token !== undefined) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${running.http.baseUrl}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    };

    try {
      const { tools } = await client.listTools();
      assert.equal(tools.some(tool => tool.name.includes('confirm')), false);

      // Seed 12 confirmed + decision >= 10
      const seed = await post('/v1/capture', ownerToken, reportInput(reportA, 't12-p-seed'));
      assert.equal(seed.status, 200);
      const recalled = await post('/v1/recall', ownerToken, { task });
      const premise = outcomeRef(recalled.json, 12, seed.json.ref);
      const decRes = await post('/v1/record-decision', ownerToken, {
        owner,
        action: 'repeat campaign',
        alternatives: ['pause'],
        evidenceRefs: [premise],
        condition,
      });
      assert.equal(decRes.status, 200);

      // Worker captures proposed claim 9 (never opens a review, appears as pending premise)
      const prop1 = await post('/v1/capture', workerToken, {
        requestKey: 't12-prop-1',
        sourceKind: 'agent-note',
        payload: { ...reportA.payload, sourceKind: 'agent-note', value: 9 },
      });
      assert.equal(prop1.status, 200);

      const queue1 = await post('/v1/list-reviews', supervisorToken, { includePendingPremises: true });
      assert.equal(queue1.status, 200);
      assert.equal(queue1.json.reviews.length, 0);
      assert.equal(queue1.json.pendingPremises.length, 1);
      const pending1 = queue1.json.pendingPremises[0];
      assert.equal(pending1.value, 9);
      assert.equal(pending1.reason, 'proposed_crosses_condition');

      // `review` without `read` lists the premise by refs and ids only: no value, and none of its text.
      const bare = await post('/v1/list-reviews', reviewOnlyToken, { includePendingPremises: true });
      assert.equal(bare.status, 200);
      assert.equal(bare.json.pendingPremises.length, 1);
      assert.deepEqual(bare.json.pendingPremises[0].claimRef, pending1.claimRef);
      assert.ok(!('value' in bare.json.pendingPremises[0]));
      assert.ok(!JSON.stringify(bare.json).includes('"value"'));

      // The agent that proposed the claim cannot confirm it, even holding `review`, and neither can a person
      // acting under the author's own subject. Both get the answer for a claim that does not exist.
      const missing = await post('/v1/confirm-claim', supervisorToken, { claimId: randomUUID(), verdict: 'confirm' });
      assert.equal(missing.status, 404);
      for (const token of [selfReviewingWorker, authorAsPerson, ownerToken]) {
        const denied = await post('/v1/confirm-claim', token, { claimId: pending1.claimRef.id, verdict: 'confirm' });
        assert.equal(denied.status, 404);
        assert.deepEqual(denied.json, missing.json);
      }
      const stillPending = await post('/v1/list-reviews', supervisorToken, { includePendingPremises: true });
      assert.equal(stillPending.json.pendingPremises.length, 1);

      activeToken = supervisorToken;
      const mcpQueue1 = await client.callTool({ name: 'memory_list_reviews', arguments: {} });
      assert.notEqual(mcpQueue1.isError, true);
      assert.equal(mcpQueue1.structuredContent.reviews.length, 0);
      assert.equal(mcpQueue1.structuredContent.pendingPremises.length, 1);

      // Rejecting proposed claim writes revision 2 rejected and never opens a review
      const rejected = await post('/v1/confirm-claim', supervisorToken, {
        claimId: pending1.claimRef.id,
        verdict: 'reject',
      });
      assert.equal(rejected.status, 200);
      assert.equal(rejected.json.revision, 2);
      assert.equal(rejected.json.trustStatus, 'rejected');
      assert.equal(rejected.json.value, 9);

      // The person who gave the verdict may repeat it; it is idempotent. A different person repeating it is a conflict.
      const repeat = await post('/v1/confirm-claim', supervisorToken, { claimId: pending1.claimRef.id, verdict: 'reject' });
      assert.equal(repeat.status, 200);
      assert.equal(repeat.json.revision, 2);
      assert.equal(repeat.json.trustStatus, 'rejected');
      assert.deepEqual(repeat.json, rejected.json);
      assert.equal((await post('/v1/confirm-claim', reviewOnlyToken, { claimId: pending1.claimRef.id, verdict: 'reject' })).status, 409);
      assert.equal((await post('/v1/confirm-claim', supervisorToken, { claimId: pending1.claimRef.id, verdict: 'confirm' })).status, 409);

      const queueAfterReject = await post('/v1/list-reviews', supervisorToken, { includePendingPremises: true });
      assert.equal(queueAfterReject.json.reviews.length, 0);
      assert.equal(queueAfterReject.json.pendingPremises.length, 0);

      // Worker captures second proposed claim 8 -> supervisor confirms -> opens one review
      const prop2 = await post('/v1/capture', workerToken, {
        requestKey: 't12-prop-2',
        sourceKind: 'agent-note',
        payload: { ...reportA.payload, sourceKind: 'agent-note', value: 8 },
      });
      assert.equal(prop2.status, 200);
      const queue2 = await post('/v1/list-reviews', supervisorToken, { includePendingPremises: true });
      assert.equal(queue2.json.reviews.length, 0);
      assert.equal(queue2.json.pendingPremises.length, 1);
      const pending2 = queue2.json.pendingPremises[0];

      // A review-only person sees refs and trust status, not the value, and the source text that is shown stays wrapped.
      const confirmed = await post('/v1/confirm-claim', reviewOnlyToken, {
        claimId: pending2.claimRef.id,
        verdict: 'confirm',
      });
      assert.equal(confirmed.status, 200);
      assert.equal(confirmed.json.revision, 2);
      assert.equal(confirmed.json.trustStatus, 'confirmed');
      assert.ok(!('value' in confirmed.json));
      for (const text of [confirmed.json.metric, confirmed.json.subject, confirmed.json.evidence.locator]) {
        assert.ok(isWrappedUntrustedContent(text), 'source text must stay wrapped: ' + text);
      }

      const queueAfterConfirm = await post('/v1/list-reviews', supervisorToken, { includePendingPremises: true });
      assert.equal(queueAfterConfirm.json.pendingPremises.length, 0);
      assert.equal(queueAfterConfirm.json.reviews.length, 1);
      const review = queueAfterConfirm.json.reviews[0];
      assert.equal(review.state, 'open');
      assert.deepEqual(review.entries[0].triggeringRevision, { id: pending2.claimRef.id, revision: 2 });

      // A holder of `review` who does not own it cannot take it, and so cannot reach resolve through it.
      const mine = { reviewId: review.id, action: { type: 'reassign', owner: 'supervisor-bob' } };
      const unknown = await post('/v1/update-review', supervisorToken, { ...mine, reviewId: randomUUID() });
      assert.equal(unknown.status, 404);
      for (const action of [mine.action, { type: 'resolve', outcome: 'cancel' }, { type: 'acknowledge' }]) {
        const taken = await post('/v1/update-review', supervisorToken, { reviewId: review.id, action });
        assert.equal(taken.status, 404);
        assert.deepEqual(taken.json, unknown.json);
      }
      const unchanged = await post('/v1/list-reviews', ownerToken, { state: 'open' });
      assert.deepEqual(unchanged.json.map(item => [item.id, item.owner]), [[review.id, owner]]);

      // The owner acknowledges, then reassigns: the review is open again for the new owner and the decision is untouched.
      assert.equal((await post('/v1/update-review', ownerToken, { reviewId: review.id, action: { type: 'acknowledge' } })).json.state, 'acknowledged');
      const reassigned = await post('/v1/update-review', ownerToken, mine);
      assert.equal(reassigned.status, 200);
      assert.equal(reassigned.json.owner, 'supervisor-bob');
      assert.equal(reassigned.json.state, 'open');
      const handover = reassigned.json.entries.at(-1);
      // The names are text a person typed, so they leave only inside the untrusted wrapper.
      assertWrappedOnly(handover.reassignment.from, owner);
      assertWrappedOnly(handover.reassignment.to, 'supervisor-bob');
      assertWrappedOnly(handover.reassignment.by, owner);
      assertWrappedOnly(handover.reason, 'supervisor-bob');

      const handoff = await post('/v1/handoff', ownerToken, {});
      assert.equal(handoff.json.decisions[0].revision, 1);
      assert.equal(handoff.json.decisions[0].status, 'approved');

      // The former owner has lost it; the new owner holds it.
      assert.equal((await post('/v1/update-review', ownerToken, { reviewId: review.id, action: { type: 'resolve', outcome: 'proceed' } })).status, 404);
      assert.equal((await post('/v1/update-review', supervisorToken, { reviewId: review.id, action: { type: 'acknowledge' } })).status, 200);
    } finally {
      await client.close();
      await mcp.close();
      await running.close();
    }
  });
});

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
