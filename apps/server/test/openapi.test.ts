import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryError } from '@nmm/contracts';
import { HTTP_STATUS_BY_CODE, toPublicError } from '../src/errors.js';
import { HTTP_METHOD, HTTP_ROUTES, startHttpServer } from '../src/http.js';
import type { MemoryService } from '../src/service.js';
import { openapiUrl, renderOpenApi } from '../scripts/openapi.mjs';

const committed = readFileSync(openapiUrl, 'utf8');
const document = JSON.parse(committed);

function resolveRef(ref: string) {
  expect(ref).toMatch(/^#\//);
  return ref.slice(2).split('/').reduce((value, segment) => value?.[segment.replace(/~1/g, '/').replace(/~0/g, '~')], document);
}

function resolveSchema(schema: any): any {
  return schema.$ref ? resolveSchema(resolveRef(schema.$ref)) : schema;
}

function walk(value: unknown, visit: (node: Record<string, unknown>) => void) {
  if (value === null || typeof value !== 'object') return;
  visit(value as Record<string, unknown>);
  for (const child of Object.values(value)) walk(child, visit);
}

describe('versioned HTTP OpenAPI contract', () => {
  it('matches the generated document byte for byte', () => {
    expect(committed).toBe(renderOpenApi());
  });

  it('describes exactly the paths and methods from the HTTP router', async () => {
    const expected = Object.fromEntries(Object.entries(HTTP_ROUTES).map(([operation, path]) => [
      path, { [HTTP_METHOD.toLowerCase()]: operation },
    ]));
    const documented = Object.fromEntries(Object.entries(document.paths).map(([path, methods]) => [
      path, Object.fromEntries(Object.entries(methods as Record<string, { operationId: string }>).map(([method, spec]) => [method, spec.operationId])),
    ]));
    expect(documented).toEqual(expected);

    // Exercise the actual request dispatcher with an isolated service, without opening any storage.
    const service = { ...Object.fromEntries(Object.keys(HTTP_ROUTES).map(operation => [operation, async () => ({ operation })])),
      authenticates: async () => true } as unknown as MemoryService;
    const server = await startHttpServer(service, 0);
    try {
      for (const [path, methods] of Object.entries(documented)) {
        for (const [method, operation] of Object.entries(methods)) {
          const response = await fetch(server.baseUrl + path, {
            method: method.toUpperCase(),
            headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
            body: '{}',
          });
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual({ operation });
        }
      }
    } finally {
      await server.close();
    }
  });

  it('uses valid local references and OpenAPI 3.1 tuple syntax', () => {
    expect(document.openapi).toBe('3.1.0');
    walk(document, node => {
      if (typeof node.$ref === 'string') expect(resolveRef(node.$ref)).toBeDefined();
      expect(Array.isArray(node.items)).toBe(false);
      expect(node).not.toHaveProperty('additionalItems');
    });
    const schemas = document.components.schemas;
    const payload = resolveSchema(schemas.CaptureRequest.properties.payload);
    expect(schemas.CaptureRequest.required).toContain('payload');
    expect(payload.anyOf).toContainEqual({ type: 'array', items: { $ref: '#/components/schemas/JsonValue' } });
    expect(payload.anyOf).toContainEqual({ type: 'object', additionalProperties: { $ref: '#/components/schemas/JsonValue' } });
    const condition = resolveSchema(schemas.RecordDecisionRequest.properties.condition);
    const tuple = condition.properties.value.anyOf.find((schema: { type: string }) => schema.type === 'array');
    expect(tuple).toMatchObject({ minItems: 2, maxItems: 2, prefixItems: [{ type: 'number' }, { type: 'number' }], items: false });
  });

  it('documents strict requests, public errors and the HTTP response shapes', () => {
    for (const path of Object.values(HTTP_ROUTES)) {
      const operation = document.paths[path][HTTP_METHOD.toLowerCase()];
      expect(operation.requestBody.required).toBe(true);
      expect(resolveSchema(operation.requestBody.content['application/json'].schema).additionalProperties).toBe(false);
      expect(operation.responses[200].content['application/json'].schema).toBeDefined();
      const errors = Object.keys(HTTP_STATUS_BY_CODE).map(code => toPublicError(new MemoryError(code as keyof typeof HTTP_STATUS_BY_CODE)));
      errors.push(toPublicError(new Error()), { status: 413, body: { error: { code: 'INVALID', message: 'Request body too large' } } });
      for (const { status, body } of errors) {
        const schema = resolveSchema(operation.responses[status].content['application/json'].schema);
        expect(schema.additionalProperties).toBe(false);
        expect(schema.required).toEqual(['error']);
        const error = resolveSchema(schema.properties.error);
        expect(error.required).toEqual(['code', 'message']);
        expect(error.additionalProperties).toBe(false);
        expect(resolveSchema(error.properties.code).const).toBe(body.error.code);
        expect(resolveSchema(error.properties.message).type).toBe('string');
      }
    }
    const response = (operation: keyof typeof HTTP_ROUTES) => resolveSchema(document.paths[HTTP_ROUTES[operation]][HTTP_METHOD.toLowerCase()].responses[200].content['application/json'].schema);
    expect(response('listReviews').anyOf).toHaveLength(2);
    expect(response('listReviews').anyOf.some((variant: any) => resolveSchema(variant).type === 'array')).toBe(true);
    const queueVariant = response('listReviews').anyOf.map(resolveSchema).find((variant: any) => variant.type === 'object');
    expect(queueVariant.properties).toHaveProperty('reviews');
    expect(queueVariant.properties).toHaveProperty('pendingPremises');
    expect(response('confirmClaim').properties).toHaveProperty('trustStatus');
    expect(response('recall').properties).toHaveProperty('text');
    expect(response('recall').properties).not.toHaveProperty('context');
    expect(response('cite').properties).toHaveProperty('contentKind');
    expect(response('cite').properties).not.toHaveProperty('payload');
  });
});
