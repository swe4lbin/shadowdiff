import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EndpointGroupSchema, ProjectConfigSchema } from '@shadowdiff/core';
import { importHar } from './har.js';
import { importPostman } from './postman.js';
import { importOpenApi } from './openapi.js';
import { detectFormat, importAuto } from './index.js';
import type { ImportResult } from './types.js';

const FIXTURES = join(import.meta.dir, '__fixtures__');

function loadJson(file: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, file), 'utf-8')) as unknown;
}

/** Assert that an ImportResult is fully schema-valid. */
function assertValid(result: ImportResult): void {
  const config = ProjectConfigSchema.safeParse(result.config);
  expect(config.success).toBe(true);
  for (const group of result.groups) {
    const parsed = EndpointGroupSchema.safeParse(group);
    expect(parsed.success).toBe(true);
  }
  // config.groups must list exactly the group ids we produced.
  expect(result.config.groups.sort()).toEqual(result.groups.map((g) => g.id).sort());
}

function countEndpoints(result: ImportResult): number {
  return result.groups.reduce((n, g) => n + g.endpoints.length, 0);
}

describe('HAR importer', () => {
  const result = importHar(loadJson('sample.har'), { name: 'har-test' });

  test('produces a schema-valid config', () => {
    assertValid(result);
  });

  test('dedups identical method+path and groups by first segment', () => {
    // GET /users (x2 → 1) + POST /users + GET /orders/42 = 3 endpoints, 2 groups.
    expect(countEndpoints(result)).toBe(3);
    expect(result.groups.length).toBe(2);
    expect(result.groups.map((g) => g.id).sort()).toEqual(['orders', 'users']);
  });

  test('splits url into baseUrl + path and parses JSON body', () => {
    expect(result.config.environments[0]?.baseUrl).toBe('https://api.example.com');
    const users = result.groups.find((g) => g.id === 'users');
    const post = users?.endpoints.find((e) => e.method === 'POST');
    expect(post?.body).toEqual({ name: 'Ada', email: 'a@b.c' });
    expect(post?.expectedStatusCode).toBe(201);
  });

  test('flags auth headers in warnings', () => {
    expect(result.warnings.some((w) => w.includes('Authorization'))).toBe(true);
  });
});

describe('Postman importer', () => {
  const result = importPostman(loadJson('sample.postman.json'), { name: 'postman-test' });

  test('produces a schema-valid config', () => {
    assertValid(result);
  });

  test('uses folder names as groups', () => {
    expect(countEndpoints(result)).toBe(3);
    expect(result.groups.map((g) => g.id).sort()).toEqual(['health', 'users']);
  });

  test('rewrites {{var}} to {{runtime.var}}', () => {
    const users = result.groups.find((g) => g.id === 'users');
    const post = users?.endpoints.find((e) => e.method === 'POST');
    expect(post?.body).toEqual({ name: '{{runtime.userName}}' });
    expect(result.warnings.some((w) => w.includes('runtime.'))).toBe(true);
  });
});

describe('OpenAPI importer', () => {
  const result = importOpenApi(loadJson('sample.openapi.json'), { name: 'openapi-test' });

  test('produces a schema-valid config', () => {
    assertValid(result);
  });

  test('groups by tag, else first path segment', () => {
    expect(countEndpoints(result)).toBe(4);
    expect(result.groups.map((g) => g.id).sort()).toEqual(['health', 'users']);
  });

  test('captures first 2xx status, path params and body example', () => {
    const users = result.groups.find((g) => g.id === 'users');
    const post = users?.endpoints.find((e) => e.method === 'POST');
    expect(post?.expectedStatusCode).toBe(201);
    expect(post?.body).toEqual({ name: 'Ada', email: 'a@b.c' });
    const byId = users?.endpoints.find((e) => e.path === '/users/{id}');
    expect(byId?.pathParameters).toEqual({ id: '<id>' });
    expect(result.config.environments[0]?.baseUrl).toBe('https://api.example.com');
  });
});

describe('format detector', () => {
  test('detects each format', () => {
    expect(detectFormat(loadJson('sample.har'))).toBe('har');
    expect(detectFormat(loadJson('sample.postman.json'))).toBe('postman');
    expect(detectFormat(loadJson('sample.openapi.json'))).toBe('openapi');
    expect(detectFormat({ random: true })).toBeUndefined();
  });

  test('importAuto dispatches correctly', () => {
    const result = importAuto(loadJson('sample.openapi.json'));
    assertValid(result);
    expect(countEndpoints(result)).toBe(4);
  });
});
