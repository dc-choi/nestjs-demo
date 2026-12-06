import { HttpException } from '@nestjs/common';

import { describe, expect, it, vi } from 'vitest';
import { LoginRateLimiter } from '~/api/auth/infrastructure/login-rate.limiter.js';

describe('LoginRateLimiter', () => {
    it('해시한 계정 키와 클라이언트 키를 만료 시간과 함께 증가시킨다', async () => {
        const redis = { eval: vi.fn().mockResolvedValue(1) };
        const limiter = new LoginRateLimiter(redis);

        await expect(limiter.assertAllowed('Member@example.com', '198.51.100.10')).resolves.toBeUndefined();

        expect(redis.eval).toHaveBeenCalledTimes(2);
        for (const [script, keys, key, ttl] of redis.eval.mock.calls) {
            expect(script).toContain("redis.call('INCR'");
            expect(script).toContain("redis.call('EXPIRE'");
            expect(keys).toBe(1);
            expect(key).not.toContain('Member@example.com');
            expect(key).not.toContain('198.51.100.10');
            expect(ttl).toBe(60);
        }
    });

    it.each([
        ['계정', 6, 1],
        ['클라이언트', 1, 11],
    ])('%s 시도 한도를 넘으면 거부한다', async (_scope, accountAttempts, clientAttempts) => {
        const redis = {
            eval: vi.fn().mockResolvedValueOnce(accountAttempts).mockResolvedValueOnce(clientAttempts),
        };
        const limiter = new LoginRateLimiter(redis);

        await expect(limiter.assertAllowed('member@example.com', '198.51.100.10')).rejects.toBeInstanceOf(
            HttpException
        );
    });
});
