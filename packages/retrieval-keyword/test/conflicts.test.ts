import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { ActiveClaim, MemoryViewStorage, OperationContext, SourceRevision } from '@nmm/contracts';
import { createKeywordProvider, createWikiProvider } from '../src/provider.js';

it('renders competing measurements atomically in company precedence order', async () => {
  const scope = { level: 'project' as const, companyId: randomUUID(), teamId: randomUUID(), projectId: randomUUID() };
  const context = { scope } as OperationContext;
  const author = { kind: 'person' as const, subject: 'owner', assignmentId: randomUUID() };
  const validPeriod = { start: '2026-04-01T00:00:00Z', end: '2026-05-01T00:00:00Z' };
  function measurement(value: number, sourceKind: string, recordedAt: string, sourceScope = scope) {
    const source: SourceRevision = { id: randomUUID(), revision: 1, scope: sourceScope, author, sourceKind, recordedAt, hash: 'hash', payload: { value } };
    const claim: ActiveClaim = { id: randomUUID(), revision: 1, scope: sourceScope, author, recordedAt, validPeriod, type: 'outcome', metric: 'inquiries', subject: 'campaign', units: 'count', value, trustStatus: 'confirmed', conflicted: true, evidence: { id: source.id, revision: 1, locator: '$.value' } };
    return { claim, source };
  }
  const first = measurement(14, 'system', '2026-05-02T09:00:00Z');
  const second = measurement(13, 'manual', '2026-05-06T09:00:00Z');
  const foreign = measurement(99, 'system', '2026-05-07T09:00:00Z', { ...scope, companyId: randomUUID() });
  const items = [second, foreign, first];
  const storage = { queryClaims: async () => items.map(i => i.claim), listSources: async () => items.map(i => i.source) } as unknown as MemoryViewStorage;
  async function recall(precedence: string[], budget = 2000) {
    const policy = (companyId: string) => { expect(companyId).toBe(scope.companyId); return precedence; };
    const matches = await createKeywordProvider(storage, policy).retrieve(context, { task: 'inquiries campaign' });
    return createWikiProvider(storage, (text, source) => `<source ${source.id}>${text}</source>`, policy).recall(context, matches, budget);
  }
  for (const [precedence, preferred, alternate] of [[['system', 'manual'], 14, 13], [['manual', 'system'], 13, 14], [[], 13, 14]] as const) {
    const result = await recall([...precedence]);
    expect(result.context).toContain(`"value":${preferred},"preferred":true`);
    expect(result.context).toContain(`"value":${alternate},"units":"count","trustStatus":"confirmed","preferred":false`);
    expect(result.context).toContain('Conflicting sources');
    expect(result.context).not.toContain(foreign.source.id);
    expect(result.cards.flatMap(card => card.evidenceRefs)).toEqual(expect.arrayContaining([first.claim.evidence, second.claim.evidence]));
  }
  const proposed = measurement(99, 'system', '2026-05-08T09:00:00Z');
  proposed.claim.trustStatus = 'proposed';
  proposed.source.author = proposed.claim.author = { kind: 'agent', subject: 'worker', assignmentId: randomUUID() };
  items.push(proposed);
  const trusted = await recall(['system', 'manual']);
  expect(trusted.context).toContain('"value":14,"preferred":true');
  expect(trusted.context).toContain('"value":99,"units":"count","trustStatus":"proposed","preferred":false');
  const short = await recall(['system'], 1);
  expect(short.context).toBe('');
  expect(short.omittedRefs).toEqual(expect.arrayContaining([first.claim.evidence, second.claim.evidence]));
});
