import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetRecord, Env } from '../../cloudflare/worker/src/index';
import { worker } from '../../cloudflare/worker/src/index';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
const EVIL_ORIGIN = 'https://evil.example';

class FakeR2 {
  objects = new Map<string, { bytes: Uint8Array; contentType: string; etag: string }>();
  put = vi.fn(async (key: string, value: BodyInit, options?: { httpMetadata?: { contentType?: string } }) => {
    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    this.objects.set(key, {
      bytes,
      contentType: options?.httpMetadata?.contentType || 'application/octet-stream',
      etag: `"${key.length}-${bytes.length}"`,
    });
    return {};
  });
  get = vi.fn(async (key: string) => {
    const item = this.objects.get(key);
    if (!item) return null;
    return {
      body: item.bytes,
      httpEtag: item.etag,
      httpMetadata: { contentType: item.contentType },
      writeHttpMetadata(headers: Headers) {
        headers.set('Content-Type', item.contentType);
      },
    };
  });
  delete = vi.fn(async (key: string) => { this.objects.delete(key); });
  createMultipartUpload = vi.fn();
  resumeMultipartUpload = vi.fn();
}

function makeEnvironment(r2: FakeR2, records: Map<string, AssetRecord>): Env {
  const auth = (request: Request): Response => {
    const token = request.headers.get('Authorization');
    if (token === 'Bearer valid-user-token') {
      return Response.json({ id: USER_ID });
    }
    if (token === 'Bearer other-user-token') {
      return Response.json({ id: OTHER_USER_ID });
    }
    return new Response(JSON.stringify({ error: 'invalid token' }), { status: 401 });
  };

  const metadata = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/auth/v1/user')) return auth(request);

    if (url.pathname.endsWith('/rest/v1/storage_objects')) {
      if (request.method === 'POST') {
        const record = await request.json() as AssetRecord;
        records.set(record.id, record);
        return new Response(null, { status: 201 });
      }
      const id = url.searchParams.get('id')?.replace(/^eq\./, '');
      const accountId = url.searchParams.get('account_id')?.replace(/^eq\./, '');
      const record = id ? records.get(id) : undefined;
      const matched = record && (!accountId || record.account_id === accountId) ? record : undefined;
      if (request.method === 'GET') return Response.json(matched ? [matched] : []);
      if (request.method === 'PATCH' && matched) {
        Object.assign(matched, await request.json());
        return new Response(null, { status: 204 });
      }
      if (request.method === 'DELETE' && matched) {
        records.delete(matched.id);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  };

  return {
    ASSETS: { fetch: async () => new Response('static app') },
    R2_OBJECTS: r2 as unknown as Env['R2_OBJECTS'],
    SUPABASE_URL: 'https://supabase.example.test',
    SUPABASE_ANON_KEY: 'publishable-test-key',
    CORS_ORIGINS: 'http://localhost:5173',
    ENVIRONMENT: 'test',
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    // The Worker deliberately uses the platform fetch for Supabase and never
    // exposes this function to browser code.
    __fetch: metadata,
  } as Env & { __fetch: typeof metadata };
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`https://worker.example.test${path}`, {
    ...init,
    headers: new Headers({ Origin: 'http://localhost:5173', ...(init.headers || {}) }),
  });
}

const pdf = new Uint8Array([...new TextEncoder().encode('%PDF-1.7\nPharmaTRACK')]);

beforeEach(() => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const environment = (globalThis as typeof globalThis & { __cloudflareTestEnv?: Env & { __fetch: (request: Request) => Promise<Response> } }).__cloudflareTestEnv;
    return environment!.__fetch(new Request(input, init));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Cloudflare Worker storage boundary', () => {
  it('serves a health check without exposing storage or auth data', async () => {
    const environment = makeEnvironment(new FakeR2(), new Map());
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;
    const response = await worker.fetch(request('/api/healthz'), environment);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, service: 'pharmatrack-web' });
  });

  it('creates and reads public short quick-quiz links without requiring sign-in', async () => {
    const r2 = new FakeR2();
    const environment = makeEnvironment(r2, new Map());
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;
    const pack = {
      format: 'pharmatrack-quick-quiz',
      version: 1,
      title: 'Short share test',
      exportedAt: '2026-09-29T00:00:00.000Z',
      timeLimitMinutes: 20,
      questionCount: 1,
      questions: [{
        questionText: 'Which storage condition is correct?',
        questionType: 'mcq',
        difficulty: 'medium',
        options: ['Room temperature for all medicines', 'As specified by the medicine label'],
        correctOption: 1,
        correctAnswer: 'As specified by the medicine label',
      }],
    };

    const create = await worker.fetch(request('/api/v1/quick-quizzes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pack }),
    }), environment);
    expect(create.status).toBe(201);
    const created = await create.json() as { code: string };
    expect(created.code).toMatch(/^[A-Za-z0-9_-]{8,32}$/);
    expect(r2.put).toHaveBeenCalledTimes(1);

    const read = await worker.fetch(request(`/api/v1/quick-quizzes/${created.code}`), environment);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ pack: { title: 'Short share test', timeLimitMinutes: 20, questionCount: 1 } });
  });

  it('creates and reads public short course links without requiring sign-in', async () => {
    const r2 = new FakeR2();
    const environment = makeEnvironment(r2, new Map());
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;
    const pack = {
      format: 'pharmatrack-quick-course',
      version: 1,
      title: 'PHA 301: Pharmacology',
      course: { code: 'PHA 301', name: 'Pharmacology' },
      timeLimitMinutes: 15,
      entries: [
        { name: 'Autonomic drugs', questionCount: 12, code: 'abcd1234ef' },
        { name: 'Antibiotics', questionCount: 8, code: 'ghij5678kl' },
      ],
    };

    const create = await worker.fetch(request('/api/v1/quick-courses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pack }),
    }), environment);
    expect(create.status).toBe(201);
    const created = await create.json() as { code: string };
    expect(created.code).toMatch(/^[A-Za-z0-9_-]{8,32}$/);
    expect(r2.put).toHaveBeenCalledTimes(1);

    const read = await worker.fetch(request(`/api/v1/quick-courses/${created.code}`), environment);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      pack: {
        title: 'PHA 301: Pharmacology',
        timeLimitMinutes: 15,
        entries: [
          { name: 'Autonomic drugs', questionCount: 12, code: 'abcd1234ef' },
          { name: 'Antibiotics', questionCount: 8, code: 'ghij5678kl' },
        ],
      },
    });
  });

  it('rejects a course upload that carries no usable topic reference', async () => {
    const r2 = new FakeR2();
    const environment = makeEnvironment(r2, new Map());
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;

    const response = await worker.fetch(request('/api/v1/quick-courses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pack: { title: 'Course', entries: [{ name: 'No link topic', questionCount: 2 }] } }),
    }), environment);
    expect(response.status).toBe(400);
  });

  it('returns 404 for an unknown course code without exposing storage details', async () => {
    const r2 = new FakeR2();
    const environment = makeEnvironment(r2, new Map());
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;

    const response = await worker.fetch(request('/api/v1/quick-courses/doesnotexist1'), environment);
    expect(response.status).toBe(404);
  });

  it('allows the Windows/Tauri desktop origin to create short quick-quiz links', async () => {
    const r2 = new FakeR2();
    const environment = makeEnvironment(r2, new Map());
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;
    const response = await worker.fetch(new Request('https://worker.example.test/api/v1/quick-quizzes', {
      method: 'OPTIONS',
      headers: { Origin: 'tauri://localhost', 'Access-Control-Request-Method': 'POST' },
    }), environment);
    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('tauri://localhost');
  });

  it('rejects missing authentication before touching private object storage', async () => {
    const r2 = new FakeR2();
    const environment = makeEnvironment(r2, new Map());
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;
    const response = await worker.fetch(request('/api/v1/objects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'X-PharmaTrack-File-Name': 'notes.pdf' },
      body: pdf,
    }), environment);
    expect(response.status).toBe(401);
    expect(r2.put).not.toHaveBeenCalled();
  });

  it('rejects an origin outside the explicit CORS allowlist', async () => {
    const environment = makeEnvironment(new FakeR2(), new Map());
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;
    const response = await worker.fetch(new Request('https://worker.example.test/api/v1/objects', {
      method: 'OPTIONS',
      headers: { Origin: EVIL_ORIGIN, 'Access-Control-Request-Method': 'POST' },
    }), environment);
    expect(response.status).toBe(403);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('rejects invalid file signatures and never writes the R2 object', async () => {
    const r2 = new FakeR2();
    const records = new Map<string, AssetRecord>();
    const environment = makeEnvironment(r2, records);
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;
    const response = await worker.fetch(request('/api/v1/objects', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-user-token',
        'Content-Type': 'application/pdf',
        'X-PharmaTrack-File-Name': 'not-really-a-pdf.pdf',
      },
      body: new TextEncoder().encode('plain text'),
    }), environment);
    expect(response.status).toBe(415);
    expect((await response.json() as { error: string }).error).toBe('invalid_file_signature');
    expect(r2.put).not.toHaveBeenCalled();
    expect(records.size).toBe(0);
  });

  it('authenticates, uploads to R2, records metadata, and retrieves the private object', async () => {
    const r2 = new FakeR2();
    const records = new Map<string, AssetRecord>();
    const environment = makeEnvironment(r2, records);
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;

    const upload = await worker.fetch(request('/api/v1/objects', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-user-token',
        'Content-Type': 'application/pdf',
        'X-PharmaTrack-File-Name': 'semester-notes.pdf',
        'Content-Length': String(pdf.byteLength),
      },
      body: pdf,
    }), environment);
    expect(upload.status).toBe(201);
    const uploaded = await upload.json() as { object: AssetRecord };
    expect(uploaded.object.account_id).toBeUndefined();
    expect(uploaded.object.object_key).toBeUndefined();
    expect(uploaded.object.asset_kind).toBe('pdf');
    expect(r2.put).toHaveBeenCalledTimes(1);
    expect(records.size).toBe(1);

    const object = await worker.fetch(request(`/api/v1/objects/${uploaded.object.id}`, {
      headers: { Authorization: 'Bearer valid-user-token' },
    }), environment);
    expect(object.status).toBe(200);
    expect(object.headers.get('Cache-Control')).toBe('private, no-store');
    expect(new Uint8Array(await object.arrayBuffer())).toEqual(pdf);

    const metadata = await worker.fetch(request(`/api/v1/objects/${uploaded.object.id}/metadata`, {
      headers: { Authorization: 'Bearer valid-user-token' },
    }), environment);
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({ object: { id: uploaded.object.id, size_bytes: pdf.byteLength } });
  });

  it('rate-limits authenticated storage operations', async () => {
    const environment = makeEnvironment(new FakeR2(), new Map());
    environment.RATE_LIMITER = { limit: async () => ({ success: false }) };
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;
    const response = await worker.fetch(request('/api/v1/objects', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-user-token',
        'Content-Type': 'application/pdf',
        'X-PharmaTrack-File-Name': 'notes.pdf',
      },
      body: pdf,
    }), environment);
    expect(response.status).toBe(429);
  });

  it('strictly enforces cross-user isolation: User B cannot access User A objects', async () => {
    const r2 = new FakeR2();
    const records = new Map<string, AssetRecord>();
    const environment = makeEnvironment(r2, records);
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;

    // User A uploads an object
    const upload = await worker.fetch(request('/api/v1/objects', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-user-token',
        'Content-Type': 'application/pdf',
        'X-PharmaTrack-File-Name': 'user-a-secret.pdf',
        'Content-Length': String(pdf.byteLength),
      },
      body: pdf,
    }), environment);
    expect(upload.status).toBe(201);
    const uploaded = await upload.json() as { object: AssetRecord };

    // User B attempts to read User A's object
    const getRes = await worker.fetch(request(`/api/v1/objects/${uploaded.object.id}`, {
      headers: { Authorization: 'Bearer other-user-token' },
    }), environment);
    expect(getRes.status).toBe(404);

    // User B attempts to inspect User A's object metadata
    const metaRes = await worker.fetch(request(`/api/v1/objects/${uploaded.object.id}/metadata`, {
      headers: { Authorization: 'Bearer other-user-token' },
    }), environment);
    expect(metaRes.status).toBe(404);

    // User B attempts to delete User A's object
    const delRes = await worker.fetch(request(`/api/v1/objects/${uploaded.object.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer other-user-token' },
    }), environment);
    expect(delRes.status).toBe(404);

    // User A can still access their object
    const ownRes = await worker.fetch(request(`/api/v1/objects/${uploaded.object.id}`, {
      headers: { Authorization: 'Bearer valid-user-token' },
    }), environment);
    expect(ownRes.status).toBe(200);
  });

  it('rejects path traversal attempts and non-UUID object identities', async () => {
    const environment = makeEnvironment(new FakeR2(), new Map());
    (globalThis as typeof globalThis & { __cloudflareTestEnv?: unknown }).__cloudflareTestEnv = environment;

    const badPaths = [
      '/api/v1/objects/..%2F..%2Fsecret.pdf',
      '/api/v1/objects/not-a-valid-uuid',
      '/api/v1/objects/11111111-1111-1111-1111-111111111111%2Fextra',
    ];

    for (const badPath of badPaths) {
      const response = await worker.fetch(request(badPath, {
        headers: { Authorization: 'Bearer valid-user-token' },
      }), environment);
      expect(response.status).toBeGreaterThanOrEqual(400);
    }
  });
});
