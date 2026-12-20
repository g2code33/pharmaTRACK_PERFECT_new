import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildQuickQuizPack,
  createShortQuickQuizCode,
  decodeQuickQuizPack,
  encodeLegacyQuickQuizPack,
  encodeQuickQuizPack,
  quickQuizCodeUrl,
  quickQuizShareUrl,
  quickQuizUrl,
} from '../utils/quickQuizShare';
import type { ExamQuestion } from '../types';

const question = (id: string): ExamQuestion => ({
  id,
  courseId: 'course-1',
  topicId: 'topic-1',
  semester: '1',
  questionText: `Question ${id}?`,
  questionType: 'mcq',
  marksAllocation: 1,
  difficulty: 'medium',
  probability: 'medium',
  modelAnswer: 'Because it is correct.'.repeat(20),
  explanation: 'Because it is correct.'.repeat(20),
  correctAnswer: 'Answer B',
  tags: ['manual'],
  isPracticed: false,
  needsReview: false,
  isSaved: true,
  createdAt: '2026-09-29T00:00:00.000Z',
  options: ['Answer A', 'Answer B', 'Answer C'],
  correctOption: 1,
});

describe('quick quiz sharing', () => {
  it('encodes a small question set into a compressed URL-safe payload and decodes it back', () => {
    const pack = buildQuickQuizPack([question('1'), question('2')], {
      title: 'Test quick quiz',
      course: { code: 'PHAR 101', name: 'Pharmacology' },
      topic: { name: 'Glycosides' },
      timeLimitMinutes: 25,
    });

    expect(pack).not.toBeNull();
    const encoded = encodeQuickQuizPack(pack!);
    expect(encoded).toMatch(/^z/);
    expect(encoded).not.toMatch(/[+/=]/);
    expect(encoded.length).toBeLessThan(encodeLegacyQuickQuizPack(pack!).length / 2);

    const decoded = decodeQuickQuizPack(encoded);
    expect(decoded.title).toBe('Test quick quiz');
    expect(decoded.timeLimitMinutes).toBe(25);
    expect(decodeQuickQuizPack(encodeLegacyQuickQuizPack(pack!)).timeLimitMinutes).toBe(25);
    expect(decoded.questionCount).toBe(2);
    expect(decoded.questions[0].questionText).toBe('Question 1?');
    expect(decoded.questions[0].options).toEqual(['Answer A', 'Answer B', 'Answer C']);
    expect(decoded.questions[0].correctOption).toBe(1);
  });

  it('builds a short hash-router fallback link that opens the standalone quick quiz route', () => {
    const pack = buildQuickQuizPack([question('1')], { title: 'One question' })!;
    const url = quickQuizUrl(pack, 'https://example.com/app/index.html#/questions');

    expect(url).toContain('https://example.com/app/index.html#/quick-quiz?p=');
    const encoded = new URL(url).hash.split('p=')[1];
    expect(decodeQuickQuizPack(decodeURIComponent(encoded)).questions).toHaveLength(1);
  });

  it('builds the very short code URL used when the web share API is available', () => {
    const url = quickQuizCodeUrl('AbC234xyz9', 'https://example.com/app/index.html#/questions');
    expect(url).toBe('https://example.com/app/index.html#/q/AbC234xyz9');
  });

  it('keeps the chosen share timing in the generated link', async () => {
    vi.stubEnv('VITE_CLOUDFLARE_API_BASE_URL', '');
    try {
      const pack = buildQuickQuizPack([question('1')], { title: 'Timed copy' })!;
      const timed = { ...pack, timeLimitMinutes: 15 };
      const { url, mode } = await quickQuizShareUrl(timed, 'https://example.com/#/questions');
      const encoded = new URL(url).hash.split('p=')[1];

      expect(mode).toBe('inline');
      expect(decodeQuickQuizPack(decodeURIComponent(encoded)).timeLimitMinutes).toBe(15);

      const untimed = await quickQuizShareUrl(
        { ...pack, timeLimitMinutes: undefined },
        'https://example.com/#/questions',
      );
      const untimedEncoded = new URL(untimed.url).hash.split('p=')[1];
      expect(
        decodeQuickQuizPack(decodeURIComponent(untimedEncoded)).timeLimitMinutes,
      ).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('never asks the runtime for a native prompt, alert or share dialog', () => {
    const source = readFileSync(resolve(__dirname, '../utils/quickQuizShare.ts'), 'utf8');
    expect(source).not.toContain('window.prompt');
    expect(source).not.toContain('window.alert');
    expect(source).not.toContain('navigator.share');
  });

  it('keeps the explanation exactly as provided, even when a correct answer is also set', async () => {
    vi.stubEnv('VITE_CLOUDFLARE_API_BASE_URL', 'https://api.example.test');
    const originalFetch = globalThis.fetch;
    let posted: any;
    globalThis.fetch = (async (_input, init) => {
      posted = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ code: 'short0' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const withExplanation = question('explained');
      withExplanation.explanation = 'This is the detailed rationale from the source JSON, kept verbatim.';
      const pack = buildQuickQuizPack([withExplanation], { title: 'Explained quiz' })!;
      const result = await createShortQuickQuizCode(pack);

      expect(result.code).toBe('short0');
      const sent = posted.pack.questions[0];
      // The explanation must travel through untouched — a prior regression
      // only ever read it as a last-resort fallback for the correct answer
      // and never put it on the outgoing question at all, so a shared
      // quiz/course silently lost every explanation provided in the source
      // JSON whenever a correct answer was already set too.
      expect(sent.explanation).toBe('This is the detailed rationale from the source JSON, kept verbatim.');
      expect(sent.correctAnswer).toBe('Answer B');
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllEnvs();
    }
  });

  it('shortens oversized fields instead of letting the server reject the whole upload', async () => {
    vi.stubEnv('VITE_CLOUDFLARE_API_BASE_URL', 'https://api.example.test');
    const originalFetch = globalThis.fetch;
    let posted: any;
    globalThis.fetch = (async (_input, init) => {
      posted = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ code: 'short1' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const huge = question('huge');
      huge.questionText = 'Q '.repeat(1500); // well past the server's 2000-char cap
      huge.options = ['Answer A '.repeat(100), 'Answer B', 'Answer C'];
      huge.correctAnswer = 'Because '.repeat(400);
      const pack = buildQuickQuizPack([huge], { title: 'Long questions' })!;
      const result = await createShortQuickQuizCode(pack);

      expect(result.code).toBe('short1');
      const sent = posted.pack.questions[0];
      expect(sent.questionText.length).toBeLessThanOrEqual(2000);
      expect(sent.options.every((o: string) => o.length <= 700)).toBe(true);
      expect(sent.correctAnswer.length).toBeLessThanOrEqual(1500);
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllEnvs();
    }
  });

  it('falls back a question to short-answer when trimming leaves it with too few options, keeping its answer', async () => {
    vi.stubEnv('VITE_CLOUDFLARE_API_BASE_URL', 'https://api.example.test');
    const originalFetch = globalThis.fetch;
    let posted: any;
    globalThis.fetch = (async (_input, init) => {
      posted = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ code: 'short2' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const sparse = question('sparse');
      sparse.options = ['Only one real option', '', '   '];
      sparse.correctOption = 0;
      sparse.correctAnswer = '';
      const pack = buildQuickQuizPack([sparse], { title: 'Sparse options' })!;
      const result = await createShortQuickQuizCode(pack);

      expect(result.code).toBe('short2');
      const sent = posted.pack.questions[0];
      expect(sent.questionType).toBe('short_answer');
      expect(sent.options).toBeUndefined();
      expect(sent.correctAnswer).toBe('Only one real option');
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllEnvs();
    }
  });

  it('drops a genuinely unanswered question instead of letting it sink every other question in the topic', async () => {
    vi.stubEnv('VITE_CLOUDFLARE_API_BASE_URL', 'https://api.example.test');
    const originalFetch = globalThis.fetch;
    let posted: any;
    globalThis.fetch = (async (_input, init) => {
      posted = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ code: 'short3' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const unanswered = question('blank');
      unanswered.options = undefined;
      unanswered.correctOption = undefined;
      unanswered.correctAnswer = '';
      unanswered.explanation = '';
      unanswered.modelAnswer = '';
      unanswered.questionType = 'short_answer';
      const good = question('good');
      const pack = buildQuickQuizPack([unanswered, good], { title: 'Mixed quality' })!;
      const result = await createShortQuickQuizCode(pack);

      expect(result.code).toBe('short3');
      expect(posted.pack.questions).toHaveLength(1);
      expect(posted.pack.questions[0].questionText).toBe('Question good?');
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllEnvs();
    }
  });

  it('reports a permanent server rejection separately from a retryable failure', async () => {
    vi.stubEnv('VITE_CLOUDFLARE_API_BASE_URL', 'https://api.example.test');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(null, { status: 400 })) as typeof fetch;
    try {
      const pack = buildQuickQuizPack([question('1')], { title: 'Rejected' })!;
      const result = await createShortQuickQuizCode(pack);
      expect(result).toEqual({ code: null, rejected: true });
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllEnvs();
    }
  });

  it('never shares native tauri://localhost links outside the desktop app', async () => {
    vi.stubEnv('VITE_CLOUDFLARE_API_BASE_URL', 'https://api.example.test');
    const originalFetch = globalThis.fetch;
    let postedBody: any;
    globalThis.fetch = (async (_input, init) => {
      postedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ code: 'WinShort42' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const pack = buildQuickQuizPack([question('1')], { title: 'Native share', timeLimitMinutes: 12 })!;
      const result = await quickQuizShareUrl(pack, 'tauri://localhost#/questions');
      expect(result).toEqual({
        mode: 'short-code',
        url: 'https://pharmatrack-web.pages.dev/#/q/WinShort42',
      });
      expect(postedBody.pack.timeLimitMinutes).toBe(12);
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllEnvs();
    }
  });
});
