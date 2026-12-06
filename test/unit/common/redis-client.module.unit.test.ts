import { afterEach, describe, expect, it, vi } from 'vitest';
import { REDIS_QUIT_TIMEOUT_MS, RedisConnectionLifecycle } from '~/infra/redis/redis-connection.lifecycle.js';

describe('RedisConnectionLifecycle', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('Redis가 응답하면 정상적으로 quit한다', async () => {
        const redis = {
            quit: vi.fn().mockResolvedValue('OK'),
            disconnect: vi.fn(),
        };

        await new RedisConnectionLifecycle(redis).onApplicationShutdown();

        expect(redis.quit).toHaveBeenCalledTimes(1);
        expect(redis.disconnect).not.toHaveBeenCalled();
    });

    it('Redis 정상 종료가 실패하면 연결을 끊는다', async () => {
        const redis = {
            quit: vi.fn().mockRejectedValue(new Error('offline')),
            disconnect: vi.fn(),
        };

        await new RedisConnectionLifecycle(redis).onApplicationShutdown();

        expect(redis.disconnect).toHaveBeenCalledTimes(1);
    });

    it('Redis 정상 종료가 시간 초과되면 연결을 끊는다', async () => {
        vi.useFakeTimers();
        const redis = {
            quit: vi.fn(() => new Promise<'OK'>(() => undefined)),
            disconnect: vi.fn(),
        };

        const shutdown = new RedisConnectionLifecycle(redis).onApplicationShutdown();
        await vi.advanceTimersByTimeAsync(REDIS_QUIT_TIMEOUT_MS);
        await shutdown;

        expect(redis.disconnect).toHaveBeenCalledTimes(1);
    });
});
