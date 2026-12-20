/**
 * QuickQuiz.tsx gets two usability additions on top of its existing take/review flow:
 *
 *  - While taking the quiz, a student who picked an MCQ option (or typed a
 *    short answer) can clear it back to "unanswered" instead of being stuck
 *    choosing between options forever.
 *  - After submitting, the review screen can show either just the correct
 *    answer text (the original behaviour) or every option with the correct
 *    one (and the student's own wrong pick) highlighted.
 *
 * QuickQuiz is a large, route-level page wired to app context, routing and
 * storage; the rest of the suite already asserts its structural contract via
 * source inspection (see "the two buttons stay different" in
 * quick-course-share.test.ts) rather than a full render harness, so this
 * file follows the same convention.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(__dirname, '../pages/QuickQuiz.tsx'), 'utf8');

describe('QuickQuiz — clearing an answer while taking the quiz', () => {
  it('defines a clearAnswer helper that removes the stored answer entirely, not just blanks it', () => {
    expect(source).toContain('const clearAnswer = (id: string)');
    expect(source).toContain('delete next[id]');
  });

  it('shows a Clear answer control once a question has been answered', () => {
    expect(source).toContain('Clear answer');
    expect(source).toMatch(/\{answered &&[\s\S]{0,120}clearAnswer\(question\.id\)/);
  });
});

describe('QuickQuiz — review screen answer detail toggle', () => {
  it('has a two-way toggle between right-answer-only and all-options-plus-right-answer', () => {
    expect(source).toContain('reviewShowAllOptions');
    expect(source).toContain('Right answer only');
    expect(source).toContain('All options + right answer');
  });

  it('renders every option with the correct one and the picked one distinguished when the toggle is on', () => {
    expect(source).toContain('showOptionBreakdown');
    expect(source).toContain('isCorrectOption');
    expect(source).toContain('isPicked');
  });

  it('still shows the explanation exactly as provided, independent of the toggle', () => {
    expect(source).toContain('(q.explanation || q.modelAnswer) && (');
  });
});

describe('QuickQuiz — "using PharmaTRACK in a browser" banner stays compact and fixed', () => {
  it('pins the web-app banner to the top of the viewport instead of letting it scroll away', () => {
    expect(source).toContain("sticky top-0 z-[400] shrink-0 bg-emerald-950");
  });

  it('shrinks the banner (smaller text/padding, no subtitle line) compared to the old roomy version', () => {
    const bannerStart = source.indexOf('Using PharmaTRACK in a browser');
    expect(bannerStart).toBeGreaterThan(-1);
    const bannerSlice = source.slice(bannerStart - 400, bannerStart + 600);
    expect(bannerSlice).not.toContain('Open the full app or install PharmaTRACK so your quiz history stays easy to revisit.');
  });
});

describe('QuickQuiz — reviewing answers is available any time, not just once at submit', () => {
  it('has a persistent header "Review" control, separate from the gated Finish button', () => {
    expect(source).toContain('quick-quiz-review-open');
    expect(source).toContain("onClick={() => setSubmitReviewOpen(true)}");
  });

  it('lets the review dialog be opened before the last question, with a safe way back instead of submitting early', () => {
    expect(source).toContain("isOnLastQuestion ? 'Corrections' : 'Back to quiz'");
    expect(source).toContain('Go to last question');
  });
});
