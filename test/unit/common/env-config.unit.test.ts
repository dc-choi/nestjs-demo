import { ConfigService } from '@nestjs/config';

import { describe, expect, it } from 'vitest';
import type { EnvConfig } from '~/global/config/env/env.config.js';
import { envValidationSchema } from '~/global/config/env/env.validation.js';
import { resolveJwtSecret } from '~/global/jwt/jwt-secret.js';

const requiredEnv = {
    MYSQL_HOST: '127.0.0.1',
    MYSQL_PORT: '3306',
    MYSQL_USER: 'user',
    MYSQL_PASSWORD: 'password',
    MYSQL_DATABASE: 'database',
    MYSQL_READ_REPLICA_HOST: '127.0.0.1',
    MYSQL_READ_REPLICA_PORT: '3306',
    MYSQL_READ_REPLICA_USER: 'user',
    MYSQL_READ_REPLICA_PASSWORD: 'password',
    MYSQL_READ_REPLICA_DATABASE: 'database',
    SECRET: 'legacy-secret',
    ENV: 'test',
    MAIL_USER: 'mail@example.com',
    MAIL_PASSWORD: 'mail-password',
    MAIL_SIGNUP_ALERT_USER: 'mail@example.com',
    REDIS_URL: 'redis://127.0.0.1:6379',
};

describe('애플리케이션 환경 변수 검증', () => {
    it('기본값에서는 req.ip가 TCP peer 주소로 남도록 TRUST_PROXY를 설정하지 않는다', () => {
        const { error, value } = envValidationSchema.validate(requiredEnv);

        expect(error).toBeUndefined();
        expect(value).not.toHaveProperty('TRUST_PROXY');
    });

    it.each([
        ['1', 1],
        ['loopback, 10.0.0.0/8', 'loopback, 10.0.0.0/8'],
    ])('TRUST_PROXY=%s 입력은 Express 설정 %j 값으로 변환한다', (raw, expected) => {
        const { error, value } = envValidationSchema.validate({ ...requiredEnv, TRUST_PROXY: raw });

        expect(error).toBeUndefined();
        expect(value?.TRUST_PROXY).toBe(expected);
    });

    it.each(['true', 'FALSE'])(
        'TRUST_PROXY=%s 입력은 전부 신뢰하면 클라이언트가 IP를 위조할 수 있으므로 거부한다',
        (raw) => {
            expect(envValidationSchema.validate({ ...requiredEnv, TRUST_PROXY: raw }).error?.message).toContain(
                'TRUST_PROXY'
            );
        }
    );

    it('전용 JWT_SECRET은 32자 이상이어야 한다', () => {
        expect(envValidationSchema.validate({ ...requiredEnv, JWT_SECRET: 'short' }).error?.message).toContain(
            'JWT_SECRET'
        );
    });
});

describe('resolveJwtSecret', () => {
    it('JWT_SECRET을 우선하고 없으면 레거시 SECRET으로 대체한다', () => {
        const jwtSecret = 'dedicated-jwt-secret-with-32-characters';

        expect(resolveJwtSecret(config({ JWT_SECRET: jwtSecret, SECRET: 'legacy-secret' }))).toBe(jwtSecret);
        expect(resolveJwtSecret(config({ SECRET: 'legacy-secret' }))).toBe('legacy-secret');
    });
});

const config = (values: Record<string, unknown>): ConfigService<EnvConfig, true> => {
    // Explicit nulls keep the shell environment out of ConfigService; `??` still treats them as missing.
    return new ConfigService({ JWT_SECRET: null, SECRET: null, ...values }) as unknown as ConfigService<
        EnvConfig,
        true
    >;
};
