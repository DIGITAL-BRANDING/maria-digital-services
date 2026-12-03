import { describe, expect, it, vi } from 'vitest';

const broadcastUpdate = vi.fn().mockResolvedValue({ id: 'b1', showAsPopup: false });
const notificationUpdateMany = vi.fn().mockResolvedValue({ count: 3 });
vi.mock('../../lib/prisma.js', () => ({
  prisma: {
    notificationBroadcast: { update: broadcastUpdate },
    notification: { updateMany: notificationUpdateMany }
  }
}));

const { stopBroadcastPopup } = await import('../notification.service.js');

describe('stopBroadcastPopup', () => {
  it('turns the popup off on the broadcast and on every per-user copy, without touching read state or deleting anything', async () => {
    const result = await stopBroadcastPopup('b1');

    expect(broadcastUpdate).toHaveBeenCalledWith({ where: { id: 'b1' }, data: { showAsPopup: false } });
    expect(notificationUpdateMany).toHaveBeenCalledWith({ where: { broadcastId: 'b1' }, data: { showAsPopup: false } });
    expect(result.affected).toBe(3);
  });
});
