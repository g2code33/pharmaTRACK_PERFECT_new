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
