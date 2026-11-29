import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Assignment, RecordRef } from '@nmm/contracts';
import type { MemoryService, RecallOutput } from '@nmm/server';

function fixture(name: string) {
  return JSON.parse(readFileSync(new URL('../../../fixtures/' + name + '.json', import.meta.url), 'utf8'));
}
export const reportA = fixture('company-a-april');
export const reportB = fixture('company-b-april');
const correction11 = fixture('company-a-april-correction-11');
const correction9 = fixture('company-a-april-correction-9');
export const task = 'qualified inquiries campaign-a';
export const owner = 'campaign-owner';
export const condition = { metric: 'qualified_inquiries', subject: 'campaign-a', operator: '>=',
  value: 10, units: 'count', period: reportA.payload.validPeriod, aggregation: 'latest' };

export function reportInput(report: typeof reportA, requestKey: string, previous?: RecordRef) {
  return { requestKey, sourceKind: report.sourceKind, payload: report.payload, ...(previous ? { previous } : {}) };
}
export function outcomeRef(recall: RecallOutput, value: number, source: RecordRef): RecordRef {
  assert.ok(recall.cards.some(card => card.evidenceRefs.some(ref => ref.id === source.id && ref.revision === source.revision)));
  assert.ok(recall.text.includes('"value":' + value));
  assert.ok(recall.text.includes('"trustStatus":"confirmed"'));
  const match = recall.text.match(/"revision":\{"id":"([a-f0-9-]+)","revision":(\d+)\},"evidenceRevision"/);
  assert.ok(match?.[1] && match[2]);
  return { id: match[1], revision: Number(match[2]) };
}
async function denied(call: () => Promise<unknown>) {
  try { await call(); } catch (error) {
    assert.equal((error as { code?: string }).code, 'NOT_FOUND');
    return 'NOT_FOUND';
  }
  throw new Error('Isolation probe unexpectedly succeeded');
}
export async function isolation(service: MemoryService, token: string, source: RecordRef) {
  const missingId = randomUUID();
  const id = await service.recall(token, { task: source.id });
  const missing = await service.recall(token, { task: missingId });
  // The project-match fallback returns permitted local cards even for an unknown search.
  // The unique subject token 'a' avoids matching the shared word 'campaign' in company B.
  const keyword = await service.recall(token, { task: 'a' });
  assert.deepEqual(id, missing);
  assert.deepEqual(keyword, missing);
  assert.ok(missing.cards.every(card => card.evidenceRefs.every(ref => ref.id !== source.id)));
  assert.ok(missing.omittedRefs.every(ref => ref.id !== source.id));
  const evidence = await denied(() => service.cite(token, { evidenceRef: { ...source, locator: '$.value' } }));
  assert.equal(evidence, await denied(() => service.cite(token, { evidenceRef: { id: missingId, revision: 1, locator: '$.value' } })));
  const handoff = await denied(() => service.handoff(token, { projectId: reportA.scope.projectId }));
  assert.equal(handoff, await denied(() => service.handoff(token, { projectId: missingId })));
  return { id, keyword, evidence, handoff };
}

type Issue = (scope: typeof reportA.scope, subject: string, operations: Assignment['operations']) => string;
export async function runM1Scenario(service: MemoryService, issue: Issue) {
  const ingestion = issue(reportA.scope, owner, ['read', 'capture', 'correct', 'decide', 'review', 'record_work']);
  const companyB = issue(reportB.scope, 'company-b-worker', ['read', 'capture']);
  await service.capture(companyB, reportInput(reportB, 'fixture-b'));
  const initial = await service.capture(ingestion, reportInput(reportA, 'fixture-a'));
  const first = await service.recall(ingestion, { task });
  const premise = outcomeRef(first, 12, initial.ref);
  const decision = await service.recordDecision(ingestion, { owner, action: 'repeat campaign',
    alternatives: ['pause campaign'], evidenceRefs: [premise], condition });
  assert.equal(decision.status, 'approved');
  await service.recordWork(ingestion, { done: ['Reviewed April results'], open: ['Confirm campaign cost?'],
    nextSessionNotes: ['Wait for owner'], referencedRecords: [initial.ref] });
  async function snapshot(step: string, token: string, value: number, source: RecordRef) {
    const recall = await service.recall(token, { task });
    const claim = outcomeRef(recall, value, source);
    const citation = await service.cite(token, { evidenceRef: { ...source, locator: '$.value' } });
    assert.equal(citation.id, source.id);
    assert.equal(citation.revision, source.revision);
    assert.ok(citation.text.includes('"value":' + value));
    const reviews = await service.listReviews(ingestion, {});
    assert.equal(reviews.length, value >= 10 ? 0 : 1);
    const handoff = await service.handoff(token, {});
    assert.equal(handoff.decisions[0]?.status, 'approved');
    assert.equal(handoff.decisions[0]?.revision, decision.revision);
    assert.equal(handoff.decisions[0]?.owner, owner);
    assert.ok(handoff.decisions[0]?.action.includes('repeat campaign'));
    assert.ok(handoff.decisions[0]?.alternatives[0]?.includes('pause campaign'));
    assert.ok(handoff.openQuestions.some(question => question.includes('Confirm campaign cost?')));
    const review = reviews[0];
    if (review) {
      assert.equal(review.owner, owner);
      assert.equal(review.state, 'open');
      assert.equal(review.decisionId, decision.id);
      assert.equal(review.entries.length, 1);
      assert.deepEqual(review.entries[0]?.triggeringRevision, claim);
    }
    return { step, recall, source, claim, value, trustStatus: 'confirmed',
      condition: { metric: condition.metric, operator: condition.operator, threshold: condition.value, satisfied: value >= 10 },
      decision: { id: decision.id, owner, status: 'approved' },
      review: review ? { id: review.id, owner: review.owner, state: review.state,
        decisionId: review.decisionId, triggeringRevision: review.entries[0]?.triggeringRevision } : null,
      companyB: await isolation(service, companyB, source) };
  }
  const seeded = await snapshot('capture and approval', ingestion, 12, initial.ref);
  const eleven = await service.correct(ingestion, reportInput(correction11, 'fixture-11', initial.ref));
  const worker11 = issue(reportA.scope, 'fresh-worker-11', ['read']);
  const after11 = await snapshot('correction to 11', worker11, 11, eleven.ref);
  const history = await service.cite(worker11, { evidenceRef: { ...initial.ref, locator: '$.value' } });
  assert.ok(history.text.includes('"value":12'));
  assert.equal(history.revision, 1);
  const input9 = reportInput(correction9, 'fixture-9', eleven.ref);
  const nine = await service.correct(ingestion, input9);
  for (let i = 0; i < 2; i++) assert.deepEqual(await service.correct(ingestion, input9), nine);
  const worker9 = issue(reportA.scope, 'fresh-worker-9', ['read']);
  const after9 = await snapshot('correction to 9 and two replays', worker9, 9, nine.ref);
  const interpretation = await service.recall(worker9, { task: 'landing page change' });
  assert.ok(interpretation.text.includes('"trustStatus":"proposed"'));
  assert.ok(interpretation.text.includes('interpretation'));
  return { steps: [seeded, after11, after9], history: { source: initial.ref, value: 12 },
    interpretation, replayCount: 2 };
}
export type FixtureTrace = Awaited<ReturnType<typeof runM1Scenario>>;
export function formatTrace(trace: FixtureTrace): string {
  return trace.steps.map(step => [
    step.step,
    '  Source ' + step.source.id + ' revision ' + step.source.revision + ': ' + step.value + ' (' + step.trustStatus + ')',
    '  Condition qualified_inquiries >= 10: ' + (step.condition.satisfied ? 'met' : 'unmet'),
    '  Decision: approved; review: ' + (step.review ? step.review.owner + ' / ' + step.review.state : 'none'),
    '  Company B: ID/keyword ' + step.companyB.id.cards.length + ' permitted local cards (same as missing); evidence ' + step.companyB.evidence + '; handoff ' + step.companyB.handoff,
    '  Recall: ' + step.recall.text,
  ].join('\n')).join('\n') + '\nHistorical revision 1: 12; interpretation: proposed; correction replays: 2';
}
