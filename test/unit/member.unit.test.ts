import { ConfigService } from '@nestjs/config';

import { createHmac, randomBytes, scrypt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PasswordKdfSaturatedError } from '~/api/member/application/password-kdf-saturated.error.js';
import { PasswordKdfAdmission } from '~/api/member/application/password-kdf.admission.js';
import { PasswordService } from '~/api/member/application/password.service.js';
import { EnvConfig } from '~/global/config/env/env.config.js';

describe('PasswordService', () => {
    it('비밀번호 생성과 로그인 검증이 KDF 슬롯 하나를 함께 쓴다', async () => {
        const admission = new PasswordKdfAdmission();
        const passwordService = createPasswordService(admission);
        const loginPasswordService = createPasswordService(admission);
        const hashing = passwordService.hash('password');
        await expect(loginPasswordService.verify('password', null)).rejects.toBeInstanceOf(PasswordKdfSaturatedError);
        const storedHash = await hashing;
        await expect(passwordService.verify('password', storedHash)).resolves.toEqual({
            isValid: true,
            needsRehash: false,
        });
    });

    it('버전이 붙은 scrypt 해시를 고유한 salt로 저장하고 검증한다', async () => {
        const passwordService = createPasswordService();
        const firstHash = await passwordService.hash('password');
        const secondHash = await passwordService.hash('password');

        expect(firstHash).toMatch(/^scrypt-v1\$131072\$8\$1\$/);
        expect(firstHash).not.toBe(secondHash);
        await expect(passwordService.verify('password', firstHash)).resolves.toEqual({
            isValid: true,
            needsRehash: false,
        });
        await expect(passwordService.verify('wrong-password', firstHash)).resolves.toEqual({
            isValid: false,
            needsRehash: false,
        });
    }, 30_000);

    it('유효한 레거시 HMAC은 호출자가 업그레이드하도록 하는 용도로만 허용한다', async () => {
        const passwordService = createPasswordService();
        const legacyHash = createHmac('sha256', 'legacy-secret').update('password').digest('base64');

        await expect(passwordService.verify('password', legacyHash)).resolves.toEqual({
            isValid: true,
            needsRehash: true,
        });
        await expect(passwordService.verify('wrong-password', legacyHash)).resolves.toEqual({
            isValid: false,
            needsRehash: false,
        });
    });

    it('지원하는 이전 scrypt 정책의 해시는 허용하고 재해시를 요청한다', async () => {
        const passwordService = createPasswordService();
        const historicalHash = await hashWithHistoricalPolicy('password');

        await expect(passwordService.verify('password', historicalHash)).resolves.toEqual({
            isValid: true,
            needsRehash: true,
        });
        await expect(passwordService.verify('wrong-password', historicalHash)).resolves.toEqual({
            isValid: false,
            needsRehash: false,
        });
    });

    it('형식이 잘못되었거나 지원하지 않는 scrypt 해시는 레거시 HMAC으로 취급하지 않고 거부한다', async () => {
        const passwordService = createPasswordService();

        await expect(passwordService.verify('password', 'scrypt-v1$1048576$8$1$bad$hash')).resolves.toEqual({
            isValid: false,
            needsRehash: false,
        });
        await expect(passwordService.verify('password', 'scrypt-v1$131072$8$1$bad$hash')).resolves.toEqual({
            isValid: false,
            needsRehash: false,
        });
        await expect(passwordService.verify('password', 'scrypt-v1$131072$8$1$bad$hash$extra')).resolves.toEqual({
            isValid: false,
            needsRehash: false,
        });
    });
});

const createPasswordService = (admission = new PasswordKdfAdmission()): PasswordService => {
    const config = { get: () => 'legacy-secret' } as unknown as ConfigService<EnvConfig, true>;
    return new PasswordService(config, admission);
};

const hashWithHistoricalPolicy = async (password: string): Promise<string> => {
    const salt = randomBytes(16);
    const derivedKey = await new Promise<Buffer>((resolve, reject) => {
        scrypt(password, salt, 32, { N: 1 << 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }, (error, result) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(result);
        });
    });

    return ['scrypt-v1', 1 << 16, 8, 1, salt.toString('base64url'), derivedKey.toString('base64url')].join('$');
};
