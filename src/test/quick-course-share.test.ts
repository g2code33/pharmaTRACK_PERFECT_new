/**
 * The Question Bank has two share buttons and they must not do the same thing.
 *
 *  - The TOPIC button shares one quiz and drops the recipient straight into it.
 *    Unchanged.
 *  - The COURSE button shares the course: the recipient lands on a page listing
 *    every topic, picks one, does it, and can come back for the rest later.
 *
 * A course link carries no questions. Each topic is uploaded as its own
 * ordinary quick quiz and the course link only carries names and codes, so the
 * link stays short however big the course is and every topic is opened by the
 * existing quiz page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { ExamQuestion } from '../types';
import {
  QUICK_COURSE_FORMAT,
  createQuickCourseShare,
  decodeQuickCoursePack,
  encodeQuickCoursePack,
  quickCourseTopicRoute,
  quickCourseUrl,
  type QuickCoursePack,
} from '../utils/quickCourseShare';
import {
  quickCourseEntryKey,
  quickCourseEntryProgress,
  quickQuizPackKey,
  rememberQuickCourseEntryPack,
  savePausedQuickQuiz,
  saveQuickCourseResult,
} from '../utils/quickQuizAttempts';

const root = path.resolve(process.cwd());
const read = (relative: string) => fs.readFileSync(path.join(root, relative), 'utf8');

const question = (text: string, index: number): ExamQuestion => ({
  id: `q-${index}`,
  courseId: 'course-1',
  topicId: 'topic-1',
  questionText: text,
  questionType: 'mcq',
  marksAllocation: 1,
  difficulty: 'medium',
  probability: 'medium',
  modelAnswer: '',
  options: ['Alpha', 'Beta', 'Gamma', 'Delta'],
  correctOption: 1,
  correctAnswer: 'Beta',
  isPracticed: false,
  needsReview: false,
  isSaved: true,
  tags: [],
  createdAt: '2026-01-01T00:00:00.000Z',
});

const topicInput = (name: string, count: number) => ({
  name,
  questions: Array.from({ length: count }, (_, index) => question(`${name} question ${index + 1}`, index)),
});

const HREF = 'https://pharmatrack.example.com/';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
});

describe('course pack encoding', () => {
  const pack: QuickCoursePack = {
    format: QUICK_COURSE_FORMAT,
    version: 1,
    title: 'PHA 301: Pharmacology',
    course: { code: 'PHA 301', name: 'Pharmacology' },
    timeLimitMinutes: 15,
    entries: [
      { name: 'Autonomic drugs', questionCount: 12, code: 'abcd1234ef' },
      { name: 'Antibiotics', questionCount: 8, code: 'ghij5678kl' },
    ],
  };

  it('round-trips through the link', () => {
    const decoded = decodeQuickCoursePack(encodeQuickCoursePack(pack));
    expect(decoded.title).toBe('PHA 301: Pharmacology');
    expect(decoded.course).toEqual({ code: 'PHA 301', name: 'Pharmacology' });
    expect(decoded.timeLimitMinutes).toBe(15);
    expect(decoded.entries).toEqual(pack.entries);
  });

  it('stays short regardless of how many questions the course holds', () => {
    const big: QuickCoursePack = {
      ...pack,
      entries: Array.from({ length: 20 }, (_, index) => ({
        name: `Topic number ${index + 1}`,
        questionCount: 40,
        code: `code${index}abcdef`,
      })),
    };
    const url = quickCourseUrl(big, HREF);
    expect(url.length).toBeLessThan(900);
    expect(url).toContain('#/quick-course?p=');
  });

  it('refuses a link that carries nothing', () => {
    expect(() => decodeQuickCoursePack('')).toThrow();
    expect(() => decodeQuickCoursePack('not-a-course')).toThrow();
  });

  it('sends each topic to the route that can open it', () => {
    expect(quickCourseTopicRoute({ name: 'A', questionCount: 2, code: 'abc123' }, 'zPACK')).toBe(
      '/q/abc123?from=zPACK',
    );
    const inline = quickCourseTopicRoute({ name: 'A', questionCount: 2, pack: 'zTINY' }, 'zPACK');
    expect(inline).toBe('/quick-quiz?p=zTINY&from=zPACK');
  });
});

describe('creating a course share', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { ...window, location: { href: HREF } });
    // Short links need a configured API; without one the share falls straight
    // back to packing every topic into the link.
    vi.stubEnv('VITE_CLOUDFLARE_API_BASE_URL', 'https://api.pharmatrack.example.com');
  });

  it('uploads one quiz per topic and keeps only their codes in the link', async () => {
    const bodies: string[] = [];
    let counter = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(String(init?.body || ''));
        counter += 1;
        return {
          ok: true,
          json: async () => ({ code: `code${counter}xxxxx` }),
        } as unknown as Response;
      }),
    );

    const result = await createQuickCourseShare(
      [topicInput('Autonomic drugs', 3), topicInput('Antibiotics', 2)],
      { title: 'PHA 301: Pharmacology', course: { code: 'PHA 301', name: 'Pharmacology' } },
      { href: HREF },
    );

    // Two topic uploads plus one upload of the course pack itself, so the
    // course link can be a short code too.
    expect(bodies).toHaveLength(3);
    expect(result.offlineTopics).toEqual([]);
    expect(result.pack.entries.map((entry) => entry.code)).toEqual(['code1xxxxx', 'code2xxxxx']);
    expect(result.pack.entries.map((entry) => entry.name)).toEqual([
      'Autonomic drugs',
      'Antibiotics',
    ]);
    expect(result.pack.entries.map((entry) => entry.questionCount)).toEqual([3, 2]);
    // The questions travel to the server, never inside the link.
    expect(result.url).not.toContain('Autonomic drugs question 1');
    expect(result.url).toContain('#/qc/code3xxxxx');
    expect(result.url.length).toBeLessThan(400);
  });

  it('applies the chosen time limit to every topic quiz', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(String(init?.body || ''));
        return { ok: true, json: async () => ({ code: 'abcdefghij' }) } as unknown as Response;
      }),
    );

    const result = await createQuickCourseShare(
      [topicInput('One', 2), topicInput('Two', 2)],
      { title: 'Course', timeLimitMinutes: 20 },
      { href: HREF },
    );

    expect(result.pack.timeLimitMinutes).toBe(20);
    for (const body of bodies) {
      expect(JSON.parse(body).pack.timeLimitMinutes).toBe(20);
    }
  });

  it('reports progress so a big course does not look frozen', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ code: 'abcdefghij' }) }) as unknown as Response),
    );
    const seen: string[] = [];
    await createQuickCourseShare(
      [topicInput('One', 1), topicInput('Two', 1), topicInput('Three', 1)],
      { title: 'Course' },
      { href: HREF, onProgress: ({ current, total, name }) => seen.push(`${current}/${total} ${name}`) },
    );
    expect(seen).toEqual(['1/3 One', '2/3 Two', '3/3 Three']);
  });

  it('keeps a topic the server permanently rejected by packing it into the link', async () => {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call += 1;
        // 400 is a permanent rejection (the pack itself was invalid), so it
        // must not be retried — the very next call belongs to the next topic.
        if (call === 1) return { ok: false, status: 400 } as unknown as Response;
        return { ok: true, json: async () => ({ code: 'abcdefghij' }) } as unknown as Response;
      }),
    );

    const result = await createQuickCourseShare(
      [topicInput('Offline topic', 2), topicInput('Online topic', 2)],
      { title: 'Course' },
      { href: HREF },
    );

    expect(result.offlineTopics).toEqual(['Offline topic']);
    expect(result.failedTopics).toEqual([]);
    expect(result.pack.entries[0].pack).toBeTruthy();
    expect(result.pack.entries[0].code).toBeUndefined();
    expect(result.pack.entries[1].code).toBe('abcdefghij');
  });

  it('retries a topic through a transient server error instead of giving up immediately', async () => {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call += 1;
        // The first two attempts look like a blip (server error); the short
        // link should still be used once the retry succeeds.
        if (call <= 2) return { ok: false, status: 500 } as unknown as Response;
        return { ok: true, json: async () => ({ code: 'retriedcode1' }) } as unknown as Response;
      }),
    );

    const result = await createQuickCourseShare(
      [topicInput('Flaky topic', 2)],
      { title: 'Course' },
      { href: HREF },
    );

    // 2 failed attempts + 1 success for the topic, then 1 more call to
    // upload the course pack itself for its own short code.
    expect(call).toBe(4);
    expect(result.offlineTopics).toEqual([]);
    expect(result.failedTopics).toEqual([]);
    expect(result.pack.entries[0].code).toBe('retriedcode1');
  });

  it('marks a topic that was permanently rejected and too big to inline as rejected, not just failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 400 }) as unknown as Response),
    );

    // The big topic is too large to absorb through the inline fallback, so
    // it lands in failedTopics — and because every attempt came back 400 (a
    // permanent rejection, not a network blip), it should also be reported
    // in rejectedTopics so the student knows retrying right away will not
    // help. The small topic keeps the course link itself alive by falling
    // back to an inline pack.
    const result = await createQuickCourseShare(
      [topicInput('Rejected topic', 400), topicInput('Small topic', 2)],
      { title: 'Course' },
      { href: HREF },
    );

    expect(result.failedTopics).toEqual(['Rejected topic']);
    expect(result.rejectedTopics).toEqual(['Rejected topic']);
    expect(result.pack.entries.some((entry) => entry.name === 'Small topic' && entry.pack)).toBe(true);
  });

  it('never fails the whole course on size: a topic too big even to inline is left out, not fatal', async () => {
    // No API configured, so every topic falls back to its own inline pack.
    vi.stubEnv('VITE_CLOUDFLARE_API_BASE_URL', '');
    const huge = topicInput('Huge topic', 400);
    const small = topicInput('Small topic', 2);

    const result = await createQuickCourseShare([huge, small], { title: 'Course' }, { href: HREF });

    // The course link still comes back successfully …
    expect(result.url.length).toBeLessThan(1800);
    // … the small topic that fits is kept inline …
    expect(result.pack.entries.some((entry) => entry.name === 'Small topic' && entry.pack)).toBe(
      true,
    );
    // … and the huge one that could not fit safely is reported, not thrown.
    expect(result.failedTopics).toEqual(['Huge topic']);
  });

  it('refuses a course with nothing in it', async () => {
    await expect(
      createQuickCourseShare([{ name: 'Empty', questions: [] }], { title: 'Course' }, { href: HREF }),
    ).rejects.toThrow(/no questions/i);
  });
});

describe('per-topic progress on the course page', () => {
  const entry = { name: 'Autonomic drugs', questionCount: 3, code: 'abcd1234ef' };

  it('starts out as not started', () => {
    expect(quickCourseEntryProgress(quickCourseEntryKey(entry)).status).toBe('not-started');
  });

  it('shows a saved score once the topic has been submitted', () => {
    const key = quickCourseEntryKey(entry);
    saveQuickCourseResult(key, {
      percent: 67,
      correct: 2,
      total: 3,
      completedAt: '2026-02-01T10:00:00.000Z',
    });
    const progress = quickCourseEntryProgress(key);
    expect(progress).toMatchObject({ status: 'done', percent: 67, correct: 2, total: 3 });
  });

  it('shows an unfinished attempt as in progress', () => {
    const key = quickCourseEntryKey(entry);
    const packKey = quickQuizPackKey({
      format: 'pharmatrack-quick-quiz',
      version: 1,
      title: 'Autonomic drugs',
      exportedAt: '2026-01-01T00:00:00.000Z',
      questionCount: 3,
      questions: [],
    });
    rememberQuickCourseEntryPack(key, packKey);
    savePausedQuickQuiz({
      version: 1,
      reason: 'auto',
      savedAt: '2026-02-01T10:00:00.000Z',
      packKey,
      answers: { a: '1', b: '', c: '2' },
      currentIndex: 1,
      timeRemainingSeconds: null,
      timeExpired: false,
    });
    expect(quickCourseEntryProgress(key)).toMatchObject({ status: 'in-progress', answered: 2 });
  });

  it("keeps each topic's progress separate", () => {
    const first = quickCourseEntryKey({ code: 'aaaa1111bb' });
    const second = quickCourseEntryKey({ code: 'cccc2222dd' });
    expect(first).not.toBe(second);
    saveQuickCourseResult(first, {
      percent: 100,
      correct: 3,
      total: 3,
      completedAt: '2026-02-01T10:00:00.000Z',
    });
    expect(quickCourseEntryProgress(first).status).toBe('done');
    expect(quickCourseEntryProgress(second).status).toBe('not-started');
  });

  it('identifies offline topics by their pack, so reopening the link keeps progress', () => {
    const key = quickCourseEntryKey({ pack: 'zSOMETHING' });
    expect(key).toBe(quickCourseEntryKey({ pack: 'zSOMETHING' }));
    expect(key).not.toBe(quickCourseEntryKey({ pack: 'zOTHER' }));
  });
});

describe('the two buttons stay different', () => {
  it('the course button shares the course and the topic button shares one quiz', () => {
    const page = read('src/pages/QuestionBank.tsx');
    expect(page).toContain('shareQuickCourse(course, e)');
    expect(page).toContain('Share course');
    // The topic button is untouched: still one pack, straight into the quiz.
    expect(page).toContain('void shareQuickQuiz(topic.questions');
    expect(page).toContain('Quick Start');
    // The course button no longer flattens every topic into a single quiz.
    expect(page).not.toContain('course.topics.flatMap((t) => t.questions)');
  });

  it('routes the course page and treats its link as an app link', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('lazyRoute(\'/quick-course\'');
    expect(app).toContain('<Route path="/quick-course" element={<QuickCourse />} />');

    const links = read('src/utils/appLinks.ts');
    expect(links).toContain("'/quick-course'");
  });

  it('lets a student go back to the topic list from inside a topic', () => {
    const quiz = read('src/pages/QuickQuiz.tsx');
    expect(quiz).toContain("params.get('from')");
    // The actual route (short-code /qc/:code or inline /quick-course?p=) is
    // built by quickCourseRouteFromBackReference, so either kind of course
    // link works from inside a shared topic.
    expect(quiz).toContain('quickCourseRouteFromBackReference(courseParam)');
    expect(quiz).toContain('quick-quiz-back-to-course');
    expect(quiz).toContain('Choose another topic');
    // Submitting reports the score back so the list can show it.
    expect(quiz).toContain('saveQuickCourseResult(courseEntryKey');
  });

  it('builds the course back-route for both a short code and an inline pack', () => {
    const page = read('src/utils/quickCourseShare.ts');
    expect(page).toContain('export function quickCourseRouteFromBackReference');
    expect(page).toContain("/qc/${encodeURIComponent(courseCodeFromBackReference(value))}");
    expect(page).toContain('/quick-course?p=${encodeURIComponent(value)}');
  });

  it('shows every topic with its own start control on the course page', () => {
    const page = read('src/pages/QuickCourse.tsx');
    expect(page).toContain('quick-course-topics');
    expect(page).toContain('quickCourseTopicRoute(entry, courseBackReference)');
    expect(page).toContain('Resit');
    expect(page).toContain('Resume');
    expect(page).toContain('topics done');
  });

  it('opens a short course link (/qc/:code) the same way a short quiz link opens', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('<Route path="/qc/:code" element={<QuickCourse />} />');
    const page = read('src/pages/QuickCourse.tsx');
    expect(page).toContain('fetchQuickCoursePackByCode');
    expect(page).toContain("useParams<{ code?: string }>()");
  });

  it('pins the "works best in the app" banner to the top with position:fixed, so it can never scroll away', () => {
    const page = read('src/pages/QuickCourse.tsx');
    // `fixed`, not `sticky` — fixed is immune to any ancestor's scroll
    // container, so the banner genuinely never moves no matter what.
    expect(page).toContain('fixed inset-x-0 top-0 z-[400]');
    expect(page).toContain('Works best in the PharmaTRACK app');
    // A matching-height spacer keeps the fixed bar from covering the header.
    expect(page).toContain('<div className="h-7" aria-hidden="true" />');
  });
});
