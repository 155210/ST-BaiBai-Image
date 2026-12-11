import { describe, expect, it, vi } from 'vitest';

import { saveChatSurely } from '@/st/saveChat';

describe('saveChatSurely', () => {
  it('存得快就只存一次', async () => {
    const saveChat = vi.fn(async () => undefined);
    await saveChatSurely({ saveChat }, () => 0);
    expect(saveChat).toHaveBeenCalledTimes(1);
  });

  it('等满 1 秒(可能被酒馆放弃)就再存一次', async () => {
    let clock = 0;
    const waits = [1000, 20];
    const saveChat = vi.fn(async () => {
      clock += waits.shift() ?? 0;
    });
    await saveChatSurely({ saveChat }, () => clock);
    expect(saveChat).toHaveBeenCalledTimes(2);
  });

  it('一直等满也只试有限次', async () => {
    let clock = 0;
    const saveChat = vi.fn(async () => {
      clock += 1000;
    });
    await saveChatSurely({ saveChat }, () => clock);
    expect(saveChat).toHaveBeenCalledTimes(3);
  });
});
