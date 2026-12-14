/**
 * A course or topic just created in the web app used to vanish on *any*
 * refresh. The autosave effect debounces for 1s and then waits for an idle,
 * input-quiet moment before it ever calls saveState() — nothing flushed that
 * pending write early, so a refresh (or closing the tab) a moment after
 * creating something lost it outright. See src/test/highlights.test.tsx's
 * "survives a reload" test, which only passes because it manually waits past
 * that whole window before reloading — exactly the wait a real refresh never
 * gives.
 *
 * The fix flushes the latest state synchronously on 'pagehide',
 * 'beforeunload' and the tab going hidden, so a refresh can never land in
 * that gap.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';

vi.mock('../utils/supabase', async () => {
  const actual = await vi.importActual<typeof import('../utils/supabase')>('../utils/supabase');
  return {
    ...actual,
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: null } }),
        getUser: async () => ({ data: { user: null } }),
        signOut: async () => ({ error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      },
      from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: null, error: {} }) }) }) }),
    },
  };
});

import { AppProvider, useApp } from '../context/AppContext';
import type { Course, Student, Topic } from '../types';

const STUDENT: Student = {
  id: 'student-1',
  name: 'Ama',
  university: 'UCC',
  level: '300',
  program: 'Pharmacy',
  semester: '1st',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const COURSE: Course = {
  id: 'course-1',
  studentId: 'student-1',
  courseCode: 'PHM 301',
  courseName: 'Chemical Pathology II',
  lecturerName: '',
  semester: '1',
  creditHours: 3,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const TOPIC: Topic = {
  id: 'topic-1',
  courseId: 'course-1',
  topicName: 'Enzymology',
  orderIndex: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const Probe: React.FC = () => {
  const { state, dispatch } = useApp();
  return (
    <div>
      <span data-testid="has-student">{String(state.student !== null)}</span>
      <span data-testid="courses">{state.courses.length}</span>
      <span data-testid="topics">{state.topics.length}</span>
      <button
        onClick={() => {
          dispatch({ type: 'SET_STUDENT', payload: STUDENT });
          dispatch({ type: 'ADD_COURSE', payload: COURSE });
          dispatch({ type: 'ADD_TOPIC', payload: TOPIC });
        }}
      >
        add
      </button>
    </div>
  );
};

const renderApp = () => render(<AppProvider><Probe /></AppProvider>);

const setVisibility = (value: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { value, configurable: true });
};

describe('unload flush', () => {
  it('saves a freshly created course and topic to localStorage before the debounce timer would normally fire', async () => {
    const first = renderApp();
    await act(async () => { screen.getByText('add').click(); });

    // No waiting for the 1s debounce or the idle/quiet window: a refresh can
    // happen the instant after creating something.
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });

    const raw = localStorage.getItem('pharmatrack_state');
    expect(raw).toBeTruthy();
    const saved = JSON.parse(raw!);
    expect(saved.courses).toHaveLength(1);
    expect(saved.courses[0].courseCode).toBe('PHM 301');
    expect(saved.topics).toHaveLength(1);
    expect(saved.topics[0].topicName).toBe('Enzymology');

    first.unmount();
    const second = renderApp();
    expect(await screen.findByTestId('courses')).toHaveTextContent('1');
    expect(screen.getByTestId('topics')).toHaveTextContent('1');
    second.unmount();
  });

  it('keeps a just-onboarded student signed in locally after an immediate refresh (never bounces back to onboarding)', async () => {
    const first = renderApp();
    await act(async () => { screen.getByText('add').click(); });
    expect(screen.getByTestId('has-student')).toHaveTextContent('true');

    // Same instant refresh, no wait — this is the "local login" that must
    // survive: App.tsx sends the student to Onboarding whenever
    // state.student is null, so losing it here is indistinguishable from
    // being logged out.
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });

    first.unmount();
    const second = renderApp();
    expect(await screen.findByTestId('has-student')).toHaveTextContent('true');
    second.unmount();
  });

  it('also flushes when the tab is backgrounded, not just on pagehide', async () => {
    renderApp();
    await act(async () => { screen.getByText('add').click(); });

    setVisibility('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });

    const raw = localStorage.getItem('pharmatrack_state');
    const saved = JSON.parse(raw!);
    expect(saved.courses).toHaveLength(1);
  });

  it('does not write anything for a still-empty workspace', async () => {
    renderApp();
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(localStorage.getItem('pharmatrack_state')).toBeNull();
  });
});
