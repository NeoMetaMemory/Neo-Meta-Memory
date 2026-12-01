import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  reviewedClaimViewSchema, captureRequestSchema, captureResultSchema, citeRequestSchema, confirmClaimRequestSchema,
  correctRequestSchema, decisionSchema, handoffRequestSchema, handoffResultSchema, jsonValueSchema,
  listReviewsRequestSchema, listReviewsResultSchema, recallRequestSchema, recordDecisionRequestSchema,
  recordWorkRequestSchema, reviewSchema, updateReviewRequestSchema, workLogEntrySchema,
} from '@nmm/contracts';
import { HTTP_STATUS_BY_CODE, publicErrorBodySchema } from '../dist/errors.js';
import { HTTP_METHOD, HTTP_ROUTES } from '../dist/http.js';
import { citeOutputSchema, recallOutputSchema } from '../dist/outputs.js';

const packageUrl = new URL('../package.json', import.meta.url);
export const openapiUrl = new URL('../openapi.json', import.meta.url);

const operations = {
  capture: ['CaptureRequest', captureRequestSchema, 'CaptureResult', captureResultSchema],
  recall: ['RecallRequest', recallRequestSchema, 'RecallOutput', recallOutputSchema],
  cite: ['CiteRequest', citeRequestSchema, 'CiteOutput', citeOutputSchema],
  recordWork: ['RecordWorkRequest', recordWorkRequestSchema, 'WorkLogEntry', workLogEntrySchema],
  correct: ['CorrectRequest', correctRequestSchema, 'CaptureResult', captureResultSchema],
  recordDecision: ['RecordDecisionRequest', recordDecisionRequestSchema, 'Decision', decisionSchema],
  handoff: ['HandoffRequest', handoffRequestSchema, 'HandoffResult', handoffResultSchema],
  listReviews: ['ListReviewsRequest', listReviewsRequestSchema, 'ReviewList', z.union([z.array(reviewSchema), listReviewsResultSchema])],
  updateReview: ['UpdateReviewRequest', updateReviewRequestSchema, 'Review', reviewSchema],
  confirmClaim: ['ConfirmClaimRequest', confirmClaimRequestSchema, 'Claim', reviewedClaimViewSchema],
};

const descriptions = {
  listReviews: 'Lists decision reviews. The default response is a Review[] array. With includePendingPremises: true the response is an object { reviews, pendingPremises } instead. Pending premise values are returned only when the assignment also holds read for the scope; with review alone only refs, ids and units are returned.',
  updateReview: 'Acknowledges, resolves or reassigns a review. Only the current owner may acknowledge, resolve or reassign it; any other caller gets NOT_FOUND, exactly as for a missing review. A reassignment resets the review to open and records who reassigned it, to whom and when. It never changes the decision status.',
  confirmClaim: 'Confirms or rejects a proposed claim. Only a person assignment (role human or person) holding review may do so, and never the claim author; any other caller gets NOT_FOUND. The same person repeating the same verdict gets the revision already written; anyone else gets CONFLICT. Metric, subject and evidence locator come back wrapped as untrusted source text. The claim value is returned only when the assignment also holds read for the scope.',
};

const schemaRef = name => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = name => ({ 'application/json': { schema: schemaRef(name) } });

// The converter emits draft-07 tuple syntax. OpenAPI 3.1 defaults to JSON Schema 2020-12.
// Preserve any generated references into tuple positions when moving them to prefixItems.
function convertSchemas(definitions) {
  const tuplePaths = [];
  const { schemas } = zodToJsonSchema(z.never(), {
    definitions,
    basePath: ['#', 'components'],
    definitionPath: 'schemas',
    applyRegexFlags: true,
    postProcess(schema, _def, refs) {
      if (Array.isArray(schema?.items)) {
        tuplePaths.push(refs.currentPath.join('/'));
        const { items, additionalItems, ...rest } = schema;
        return { ...rest, prefixItems: items, items: additionalItems ?? false };
      }
      return schema;
    },
  });
  return JSON.parse(JSON.stringify(schemas, (key, value) => {
    if (key !== '$ref') return value;
    for (const path of tuplePaths) {
      if (value.startsWith(`${path}/items/`)) return value.replace(`${path}/items/`, `${path}/prefixItems/`);
      if (value.startsWith(`${path}/additionalItems`)) return value.replace(`${path}/additionalItems`, `${path}/items`);
    }
    return value;
  }));
}

export function generateOpenApi() {
  const { version } = JSON.parse(readFileSync(packageUrl, 'utf8'));
  const definitions = { JsonValue: jsonValueSchema };
  const errors = {};
  for (const [code, status] of [...Object.entries(HTTP_STATUS_BY_CODE), ['INTERNAL_ERROR', 500]]) {
    const name = `Error_${code}`;
    definitions[name] = publicErrorBodySchema.extend({
      error: publicErrorBodySchema.shape.error.extend({ code: z.literal(code) }),
    });
    errors[status] = { description: code, content: jsonContent(name) };
  }
  errors[413] = { description: 'Request body too large (INVALID)', content: jsonContent('Error_INVALID') };

  const paths = {};
  for (const [operation, path] of Object.entries(HTTP_ROUTES)) {
    const [requestName, request, responseName, response] = operations[operation];
    definitions[requestName] = request;
    definitions[responseName] = response;
    paths[path] = {
      [HTTP_METHOD.toLowerCase()]: {
        operationId: operation,
        ...(descriptions[operation] ? { description: descriptions[operation] } : {}),
        requestBody: { required: true, content: jsonContent(requestName) },
        responses: {
          200: { description: 'Successful operation', content: jsonContent(responseName) },
          ...errors,
        },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Neo Meta Memory HTTP API',
      version,
      description: 'Local JSON API. The server verifies assignments and scope before accessing memory. Source-derived text is untrusted data. Zod runtime validation also enforces refinements and transformations not expressible in the generated schemas.',
    },
    servers: [{ url: 'http://127.0.0.1:4310', description: 'Default loopback listener' }],
    security: [{ assignmentBearer: [] }],
    paths,
    components: {
      securitySchemes: {
        assignmentBearer: {
          type: 'http',
          scheme: 'bearer',
          description: 'Read the assignment token from NMM_ASSIGNMENT_FILE (preferred) or NMM_ASSIGNMENT, never from a command-line argument. Send it in the Authorization: Bearer header of every HTTP request.',
        },
      },
      schemas: convertSchemas(definitions),
    },
  };
}

export function renderOpenApi() {
  return JSON.stringify(generateOpenApi(), null, 2) + '\n';
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  writeFileSync(openapiUrl, renderOpenApi());
}
