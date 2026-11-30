import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { issueAssignment } from '@nmm/auth';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, createMemoryRuntime, startServer } from '../dist/index.js';
import { reportA, reportInput, task, owner, condition, outcomeRef } from '../../cli/dist/fixture.js';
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
    const supervisorToken = f.issue(reportA.scope, 'supervisor-bob', ['read', 'review']);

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

      const confirmed = await post('/v1/confirm-claim', supervisorToken, {
        claimId: pending2.claimRef.id,
        verdict: 'confirm',
      });
      assert.equal(confirmed.status, 200);
      assert.equal(confirmed.json.revision, 2);
      assert.equal(confirmed.json.trustStatus, 'confirmed');

      const queueAfterConfirm = await post('/v1/list-reviews', supervisorToken, { includePendingPremises: true });
      assert.equal(queueAfterConfirm.json.pendingPremises.length, 0);
      assert.equal(queueAfterConfirm.json.reviews.length, 1);
      const review = queueAfterConfirm.json.reviews[0];
      assert.equal(review.state, 'open');
      assert.deepEqual(review.entries[0].triggeringRevision, { id: pending2.claimRef.id, revision: 2 });

      // Reassign to supervisor-bob without changing decision status
      const reassigned = await post('/v1/update-review', supervisorToken, {
        reviewId: review.id,
        action: { type: 'reassign', owner: 'supervisor-bob' },
      });
      assert.equal(reassigned.status, 200);
      assert.equal(reassigned.json.owner, 'supervisor-bob');
      assert.equal(reassigned.json.state, 'open');

      const handoff = await post('/v1/handoff', ownerToken, {});
      assert.equal(handoff.json.decisions[0].revision, 1);
      assert.equal(handoff.json.decisions[0].status, 'approved');
    } finally {
      await client.close();
      await mcp.close();
      await running.close();
    }
  });
});
