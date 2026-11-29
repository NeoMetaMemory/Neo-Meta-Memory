import { readFileSync } from 'node:fs';

const data = JSON.parse(readFileSync(new URL('../machine/readiness.json', import.meta.url), 'utf8'));
const statuses = new Set(['done', 'in_progress', 'review', 'not_started', 'dropped']);
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

assert(typeof data.updated === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.updated) && !Number.isNaN(Date.parse(data.updated)), 'Invalid readiness date');
assert(data.milestones && typeof data.milestones === 'object' && !Array.isArray(data.milestones), 'Missing milestones');
for (const [id, status] of Object.entries(data.milestones)) {
  assert(/^M\d+[a-z]?$/.test(id) && statuses.has(status), `Invalid milestone: ${id}`);
}
assert(Array.isArray(data.tickets), 'Missing tickets');
const ids = new Set();
for (const ticket of data.tickets) {
  assert(typeof ticket.id === 'string' && /^NMM-\d+$/.test(ticket.id) && !ids.has(ticket.id), `Invalid or duplicate ticket: ${ticket.id}`);
  ids.add(ticket.id);
  assert(Object.hasOwn(data.milestones, ticket.milestone), `Unknown milestone for ${ticket.id}`);
  assert(typeof ticket.title === 'string' && ticket.title.trim().length > 0, `Missing title for ${ticket.id}`);
  assert(statuses.has(ticket.status), `Invalid status for ${ticket.id}`);
}
console.log(`Readiness validated: ${Object.keys(data.milestones).length} milestones, ${ids.size} tickets`);
