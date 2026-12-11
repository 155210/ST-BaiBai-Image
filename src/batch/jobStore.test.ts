import { beforeEach, describe, expect, it, vi } from 'vitest';

import { clearJob, createJob, loadJob, saveJob } from '@/batch/jobStore';

let stored: Map<string, string>;

beforeEach(() => {
  stored = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      stored.set(key, value);
    },
  });
});

describe('batch job store', () => {
  it('keeps one job per chat', () => {
    saveJob({ ...createJob('tag', 'a', [1, 2]), cursor: 1 });
    saveJob(createJob('tag', 'b', [5]));
    expect(loadJob('tag', 'a')?.cursor).toBe(1);
    expect(loadJob('tag', 'b')?.floors).toEqual([5]);
    clearJob('tag', 'a');
    expect(loadJob('tag', 'a')).toBeNull();
    expect(loadJob('tag', 'b')).not.toBeNull();
  });

  it('treats unreadable storage as no record instead of throwing', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('disabled');
      },
      setItem: () => {
        throw new Error('disabled');
      },
    });
    expect(() => saveJob(createJob('tag', 'a', [1]))).not.toThrow();
    expect(loadJob('tag', 'a')).toBeNull();
  });

  it('keeps tag and image jobs apart', () => {
    saveJob(createJob('tag', 'a', [1]));
    saveJob(createJob('image', 'a', [2, 3]));
    expect(loadJob('tag', 'a')?.floors).toEqual([1]);
    expect(loadJob('image', 'a')?.floors).toEqual([2, 3]);
  });

  it('reads records saved before jobs had a kind', () => {
    stored.set('bbi_batch_tag_jobs_v1', JSON.stringify({ a: { ...createJob('tag', 'a', [4]), kind: undefined } }));
    expect(loadJob('tag', 'a')?.kind).toBe('tag');
  });

  it('ignores corrupt data', () => {
    stored.set('bbi_batch_tag_jobs_v1', '{not json');
    expect(loadJob('tag', 'a')).toBeNull();
  });
});

describe('realignFloors', () => {
  const chat = (dates: string[]) => dates.map(send_date => ({ send_date }));

  it('前面删了一楼:剩下的楼号跟着前移,已经跑过的不动', async () => {
    const { createJob, realignFloors } = await import('@/batch/jobStore');
    const job = createJob('tag', 'c', [1, 3, 4]);
    job.stamps = ['b', 'd', 'e'];
    job.cursor = 1;
    // 原来 a b c d e,删掉 a
    expect(realignFloors(job, chat(['b', 'c', 'd', 'e']))).toEqual({ moved: 2, lost: 0 });
    expect(job.floors).toEqual([1, 2, 3]);
  });

  it('要跑的楼被删了:记成 -1', async () => {
    const { createJob, realignFloors } = await import('@/batch/jobStore');
    const job = createJob('tag', 'c', [0, 2]);
    job.stamps = ['a', 'c'];
    expect(realignFloors(job, chat(['a', 'b']))).toEqual({ moved: 0, lost: 1 });
    expect(job.floors).toEqual([0, -1]);
  });

  it('旧记录没有时间戳:不动', async () => {
    const { createJob, realignFloors } = await import('@/batch/jobStore');
    const job = createJob('tag', 'c', [5]);
    expect(realignFloors(job, chat(['a']))).toEqual({ moved: 0, lost: 0 });
    expect(job.floors).toEqual([5]);
  });
});
