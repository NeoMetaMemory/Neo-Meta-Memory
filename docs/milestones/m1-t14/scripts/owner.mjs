// T14 owner-side steps (not the agent under test). Usage:
//   node --expose-gc --experimental-wasm-modules owner.mjs <dataDir> <step>
// step: seed  -> capture 12, record approval >= 10 with one alternative, correct to 11
//       nine  -> correct to 9, replay the correction twice
//       state -> print reviews and decisions (no tokens)
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = 'C:/Users/Neo/Desktop/NeoMetaHarness-org/Neo-Meta-Memory';
const { createMemoryRuntime } = await import(pathToFileURL(join(repo, 'apps/server/dist/index.js')).href);
const [dataDir, step] = process.argv.slice(2);
const fixture = name => JSON.parse(readFileSync(join(repo, 'fixtures', name + '.json'), 'utf8'));
const token = readFileSync(join(dataDir, 'owner.token'), 'utf8').trim();
const statePath = join(dataDir, 't14-owner-state.json');
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
const input = (report, requestKey, previous) => ({ requestKey, sourceKind: report.sourceKind, payload: report.payload, ...(previous ? { previous } : {}) });

const runtime = await createMemoryRuntime({ dataDir });
const { service } = runtime;
try {
  if (step === 'seed') {
    const a = fixture('company-a-april');
    const first = await service.capture(token, input(a, 't14-seed'));
    const recall = await service.recall(token, { task: 'qualified inquiries campaign-a' });
    const m = recall.text.match(/"revision":\{"id":"([a-f0-9-]+)","revision":(\d+)\},"evidenceRevision"/);
    const decision = await service.recordDecision(token, {
      owner: 'campaign-owner', action: 'Repeat campaign-a in May', alternatives: ['Pause campaign-a and reallocate budget'],
      evidenceRefs: [{ id: m[1], revision: Number(m[2]) }],
      condition: { metric: 'qualified_inquiries', subject: 'campaign-a', operator: '>=', value: 10, units: 'count',
        period: a.payload.validPeriod, aggregation: 'latest' },
    });
    await service.recordWork(token, { done: ['Approved repeating campaign-a if April qualified inquiries stay at or above 10'],
      open: ['Is the April lead quality consistent with March?'], nextSessionNotes: ['Check the corrected April count before acting'], referencedRecords: [first.ref] });
    const eleven = await service.correct(token, input(fixture('company-a-april-correction-11'), 't14-eleven', first.ref));
    Object.assign(state, { first: first.ref, eleven: eleven.ref, decision: { id: decision.id, revision: decision.revision } });
  } else if (step === 'nine') {
    const nine = input(fixture('company-a-april-correction-9'), 't14-nine', state.eleven);
    const result = await service.correct(token, nine);
    for (let i = 0; i < 2; i++) await service.correct(token, nine);
    state.nine = result.ref;
  }
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  const reviews = await service.listReviews(token, {});
  const handoff = await service.handoff(token, {});
  console.log(JSON.stringify({ step, state,
    reviews: reviews.map(r => ({ id: r.id, decisionId: r.decisionId, owner: r.owner, state: r.state, entries: r.entries.length })),
    decisions: handoff.decisions.map(d => ({ id: d.id, revision: d.revision, status: d.status, owner: d.owner })),
    workLog: handoff.workLog.length }, null, 2));
} finally {
  await runtime.close();
}
