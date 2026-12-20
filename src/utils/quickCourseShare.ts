/**
 * Sharing a whole course as a set of topic quizzes.
 *
 * The topic button shares one quiz and drops the recipient straight into it.
 * The course button is different on purpose: it shares the course, and the
 * recipient lands on a page listing every topic so they can pick one, do it,
 * come back, and do another whenever they like.
 *
 * A course link does NOT carry the questions. Each topic is uploaded as its
 * own ordinary quick quiz (the same short links the topic button creates), and
 * the course link carries only the topic names and their codes. That keeps the
 * link short no matter how big the course is, lets each topic be opened,
 * resumed and submitted by the existing quiz page with no special cases, and
 * needs nothing new from the server.
 */
import { compressToEncodedURIComponent, decompressFromEncodedURIComponent } from 'lz-string';
import type { ExamQuestion } from '../types';
import {
  INLINE_LINK_MAX_LENGTH,
  RETRYABLE_STATUS,
  apiBase,
  buildQuickQuizPack,
  buildShareHashUrl,
  createShortQuickQuizCode,
  encodeQuickQuizPack,
  type QuickQuizPack,
} from './quickQuizShare';

export const QUICK_COURSE_FORMAT = 'pharmatrack-quick-course';

/** One topic inside a shared course: either a short code or an offline pack. */
export interface QuickCourseEntry {
  name: string;
  questionCount: number;
  /** Short link code, when the quiz could be uploaded. */
  code?: string;
  /** Encoded inline pack, used when a short link could not be created. */
  pack?: string;
}

export interface QuickCoursePack {
  format: typeof QUICK_COURSE_FORMAT;
  version: 1;
  title: string;
  course?: { code?: string; name?: string };
  /** Applies to every topic quiz in the course. */
  timeLimitMinutes?: number;
  entries: QuickCourseEntry[];
}

/** A course's topics, before any of them have been turned into links. */
export interface QuickCourseTopicInput {
  name: string;
  questions: ExamQuestion[];
}

type TinyEntry = [name: string, count: number, value: string, isInline: 0 | 1];

type TinyCourse = {
  f: 'cq1';
  t: string;
  c?: [code: string, name: string];
  tm?: number;
  s: TinyEntry[];
};

function normalizeMinutes(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(24 * 60, Math.max(1, Math.round(n)));
}

export function encodeQuickCoursePack(pack: QuickCoursePack): string {
  const tiny: TinyCourse = {
    f: 'cq1',
    t: pack.title,
    c: pack.course ? [pack.course.code || '', pack.course.name || ''] : undefined,
    tm: normalizeMinutes(pack.timeLimitMinutes),
    s: pack.entries.map((entry): TinyEntry => [
      entry.name,
      entry.questionCount,
      entry.code || entry.pack || '',
      entry.code ? 0 : 1,
    ]),
  };
  return `z${compressToEncodedURIComponent(JSON.stringify(tiny)).replace(/\+/g, '~')}`;
}

export function decodeQuickCoursePack(encoded: string): QuickCoursePack {
  const value = (encoded || '').trim();
  if (!value.startsWith('z')) throw new Error('This course link is invalid or empty.');
  const json = decompressFromEncodedURIComponent(value.slice(1).replace(/~/g, '+'));
  if (!json) throw new Error('This course link is invalid or empty.');
  const tiny = JSON.parse(json) as TinyCourse;
  if (!tiny || tiny.f !== 'cq1' || !Array.isArray(tiny.s) || tiny.s.length === 0) {
    throw new Error('This course link is invalid or empty.');
  }
  return {
    format: QUICK_COURSE_FORMAT,
    version: 1,
    title: tiny.t || 'Shared PharmaTRACK Course',
    course: tiny.c ? { code: tiny.c[0] || undefined, name: tiny.c[1] || undefined } : undefined,
    timeLimitMinutes: normalizeMinutes(tiny.tm),
    entries: tiny.s
      .filter((entry) => Array.isArray(entry) && entry[2])
      .map((entry) => ({
        name: entry[0] || 'Topic',
        questionCount: Number(entry[1]) || 0,
        ...(entry[3] === 1 ? { pack: entry[2] } : { code: entry[2] }),
      })),
  };
}

export function quickCourseUrl(
  pack: QuickCoursePack,
  href: string = window.location.href,
): string {
  return buildShareHashUrl(`/quick-course?p=${encodeURIComponent(encodeQuickCoursePack(pack))}`, href);
}

export function quickCourseCodeUrl(code: string, href: string = window.location.href): string {
  return buildShareHashUrl(`/qc/${encodeURIComponent(code.trim())}`, href);
}

/**
 * A short code prefixed this way, used as the "from" / back-reference value,
 * is told apart from an inline encoded pack (which always starts with "z")
 * so QuickQuiz's "back to course" link can rebuild either kind of course URL.
 */
const COURSE_CODE_BACK_PREFIX = 'c:';

export function isShortCourseBackReference(value: string): boolean {
  return value.startsWith(COURSE_CODE_BACK_PREFIX);
}

export function courseBackReferenceFromCode(code: string): string {
  return `${COURSE_CODE_BACK_PREFIX}${code}`;
}

export function courseCodeFromBackReference(value: string): string {
  return value.slice(COURSE_CODE_BACK_PREFIX.length);
}

/** Builds whichever course route a back-reference value points at. */
export function quickCourseRouteFromBackReference(value: string): string {
  if (isShortCourseBackReference(value)) {
    return `/qc/${encodeURIComponent(courseCodeFromBackReference(value))}`;
  }
  return `/quick-course?p=${encodeURIComponent(value)}`;
}

/**
 * Where the "Start" button for one topic goes. Short-code topics reuse the
 * ordinary /q/:code route and offline ones the inline route, so the quiz page
 * needs no knowledge of courses beyond the link back.
 */
export function quickCourseTopicRoute(entry: QuickCourseEntry, courseParam: string): string {
  const back = `from=${encodeURIComponent(courseParam)}`;
  if (entry.code) return `/q/${encodeURIComponent(entry.code)}?${back}`;
  return `/quick-quiz?p=${encodeURIComponent(entry.pack || '')}&${back}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ShortQuickCourseCodeResult {
  code: string | null;
}

/**
 * Uploads the course pack itself (topic names, question counts and their own
 * short codes — never any question content) so the course link can be a
 * short code too, the same way each topic's quiz already is. A course with
 * many topics used to still produce a link with one entry per topic baked
 * in; this keeps it to a single short code no matter how many topics it has.
 */
export async function createShortQuickCourseCode(pack: QuickCoursePack): Promise<ShortQuickCourseCodeResult> {
  const base = apiBase();
  if (base === null || typeof fetch !== 'function') return { code: null };
  const body = JSON.stringify({ pack });
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/v1/quick-courses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      if (response.ok) {
        const payload = await response.json() as { code?: string };
        return { code: payload.code || null };
      }
      if (!RETRYABLE_STATUS.has(response.status)) return { code: null };
      if (attempt === attempts) return { code: null };
    } catch {
      if (attempt === attempts) return { code: null };
    }
    await delay(350 * attempt);
  }
  return { code: null };
}

export async function fetchQuickCoursePackByCode(code: string): Promise<QuickCoursePack> {
  const base = apiBase();
  if (base === null || typeof fetch !== 'function') {
    throw new Error('Short course links need the online PharmaTRACK web app.');
  }
  const safeCode = code.trim();
  const response = await fetch(`${base}/api/v1/quick-courses/${encodeURIComponent(safeCode)}`);
  if (!response.ok) {
    throw new Error(response.status === 404 ? 'This course link has expired or was not found.' : 'This course link could not be loaded.');
  }
  const payload = await response.json() as { pack?: unknown };
  const pack = payload.pack;
  if (!pack || typeof pack !== 'object') throw new Error('This course link could not be loaded.');
  const candidate = pack as Partial<QuickCoursePack>;
  if (!Array.isArray(candidate.entries) || !candidate.entries.length) {
    throw new Error('This course link could not be loaded.');
  }
  return {
    format: QUICK_COURSE_FORMAT,
    version: 1,
    title: candidate.title || 'Shared PharmaTRACK Course',
    course: candidate.course,
    timeLimitMinutes: normalizeMinutes(candidate.timeLimitMinutes),
    entries: candidate.entries,
  };
}

export interface QuickCourseShareProgress {
  /** 1-based index of the topic currently being uploaded. */
  current: number;
  total: number;
  name: string;
}

export interface QuickCourseShareResult {
  url: string;
  pack: QuickCoursePack;
  /** Topics that had to fall back to an offline link. */
  offlineTopics: string[];
  /**
   * Topics that could not be shared at all this time — too big to pack
   * inline without risking the link, or rejected outright even after
   * retries. The rest of the course still shares successfully; these are
   * reported so the student can retry just the ones that are missing.
   */
  failedTopics: string[];
  /**
   * Subset of failedTopics the server permanently rejected (as opposed to a
   * network/connectivity problem) — content that could not be made to fit
   * even after client-side trimming. Retrying immediately will not help
   * these; the course page still links straight back to them.
   */
  rejectedTopics: string[];
}

/**
 * A single topic's own inline fallback is never allowed to blow the whole
 * course link's budget by itself — that used to be exactly how one big topic
 * could sink the entire course share. Anything past this share of the budget
 * is dropped from the link (not from the topic's own short-link attempt) and
 * reported as a failed topic instead.
 */
const MAX_INLINE_TOPIC_LENGTH = Math.floor(INLINE_LINK_MAX_LENGTH * 0.6);

/**
 * Turns a course's topics into one shareable link.
 *
 * Each topic is uploaded on its own so one failure does not lose the rest; a
 * topic that cannot be uploaded falls back to an offline link carried inside
 * the course link itself when that is small enough to stay safe, and is
 * otherwise left out of the link and reported back — a course share never
 * fails outright just because of its size, no matter how many topics or
 * questions it holds.
 */
export async function createQuickCourseShare(
  topics: QuickCourseTopicInput[],
  meta: {
    title: string;
    course?: { code?: string; name?: string };
    timeLimitMinutes?: number;
  },
  options: {
    href?: string;
    onProgress?: (progress: QuickCourseShareProgress) => void;
  } = {},
): Promise<QuickCourseShareResult> {
  const usable = topics.filter((topic) => topic.questions.some((q) => q.questionText.trim()));
  if (!usable.length) {
    throw new Error('This course has no questions to share yet.');
  }

  const timeLimitMinutes = normalizeMinutes(meta.timeLimitMinutes);
  const entries: QuickCourseEntry[] = [];
  const offlineTopics: string[] = [];
  const failedTopics: string[] = [];
  const rejectedTopics: string[] = [];

  for (let index = 0; index < usable.length; index += 1) {
    const topic = usable[index];
    options.onProgress?.({ current: index + 1, total: usable.length, name: topic.name });

    const quizPack: QuickQuizPack | null = buildQuickQuizPack(topic.questions, {
      title: topic.name,
      course: meta.course,
      topic: { name: topic.name },
      timeLimitMinutes,
    });
    if (!quizPack) continue;

    const { code, rejected } = await createShortQuickQuizCode(quizPack);
    if (code) {
      entries.push({ name: topic.name, questionCount: quizPack.questionCount, code });
      continue;
    }

    // The short link could not be created even after retries. Only fall
    // back to packing the topic into the course link when that cannot, on
    // its own, make the whole link unsafe; otherwise leave it out and
    // report it so the student can retry just that topic.
    const encodedPack = encodeQuickQuizPack(quizPack);
    if (encodedPack.length <= MAX_INLINE_TOPIC_LENGTH) {
      offlineTopics.push(topic.name);
      entries.push({ name: topic.name, questionCount: quizPack.questionCount, pack: encodedPack });
    } else {
      failedTopics.push(topic.name);
      if (rejected) rejectedTopics.push(topic.name);
    }
  }

  if (!entries.length) {
    throw new Error(
      'None of the topics in this course could be shared. Check your internet connection and try again.',
    );
  }

  const pack: QuickCoursePack = {
    format: QUICK_COURSE_FORMAT,
    version: 1,
    title: meta.title.trim() || 'Shared PharmaTRACK Course',
    course: meta.course,
    timeLimitMinutes,
    entries,
  };

  const href = options.href ?? window.location.href;

  // The course pack itself (topic names, counts and their own short codes —
  // never any question content) can be uploaded for a short code too, just
  // like each topic's own quiz. That keeps the course link itself tiny
  // (one code) instead of growing with every topic the course holds.
  const { code: courseCode } = await createShortQuickCourseCode(pack);
  let url = courseCode ? quickCourseCodeUrl(courseCode, href) : quickCourseUrl(pack, href);

  // However many topics fell back to an inline pack, the course link must
  // never fail outright on size: drop the heaviest inline entries (moving
  // them to "failed", not fatal) until it fits. Short-code entries are a
  // handful of bytes each and are never dropped. This only applies to the
  // inline fallback link — a short course code is already tiny.
  while (!courseCode && url.length > INLINE_LINK_MAX_LENGTH) {
    let heaviestIndex = -1;
    let heaviestLength = -1;
    pack.entries.forEach((entry, entryIndex) => {
      if (entry.pack && entry.pack.length > heaviestLength) {
        heaviestLength = entry.pack.length;
        heaviestIndex = entryIndex;
      }
    });
    if (heaviestIndex === -1) break;
    const [removed] = pack.entries.splice(heaviestIndex, 1);
    const offlineIndex = offlineTopics.indexOf(removed.name);
    if (offlineIndex !== -1) offlineTopics.splice(offlineIndex, 1);
    failedTopics.push(removed.name);
    url = quickCourseUrl(pack, href);
  }

  if (!pack.entries.length) {
    throw new Error(
      'None of the topics in this course could be shared. Check your internet connection and try again.',
    );
  }

  return { url, pack, offlineTopics, failedTopics, rejectedTopics };
}
