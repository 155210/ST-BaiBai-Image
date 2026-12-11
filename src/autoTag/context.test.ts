import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchWorldInfo } from '@/autoTag/context';
import type { STMessage } from '@/st/context';

afterEach(() => vi.unstubAllGlobals());

const msg = (name: string, mes: string, is_user = false): STMessage => ({ name, is_user, is_system: false, mes });

describe('fetchWorldInfo 的扫描顺序', () => {
  it('传给酒馆的数组第 0 条是目标楼(最新),与主对话的倒序口径一致', async () => {
    const getWorldInfoPrompt = vi.fn(async () => ({ worldInfoBefore: '', worldInfoAfter: '' }));
    vi.stubGlobal('window', { SillyTavern: { getContext: () => ({ getWorldInfoPrompt }) } });
    const chat = [msg('Char', 'OLD'), msg('User', 'ASK', true), msg('Char', 'TARGET')];

    await fetchWorldInfo(chat, [0, 1, 2], 'User', 'Char');

    const scan = (getWorldInfoPrompt.mock.calls[0] as unknown[])[0] as string[];
    expect(scan).toHaveLength(3);
    expect(scan[0]).toContain('TARGET');
    expect(scan[2]).toContain('OLD');
  });
});
