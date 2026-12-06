import { describe, expect, it } from 'vitest';
import { PasswordKdfSaturatedError } from '~/api/member/application/password-kdf-saturated.error.js';
import { PasswordKdfAdmission } from '~/api/member/application/password-kdf.admission.js';

describe('PasswordKdfAdmission', () => {
    it('슬롯이 가득 차면 즉시 실패하고 실행 중인 KDF가 끝나면 작업을 받아들인다', async () => {
        const admission = new PasswordKdfAdmission(1);
        let release!: () => void;
        const running = admission.run(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve;
                })
        );

        await expect(admission.run(async () => undefined)).rejects.toBeInstanceOf(PasswordKdfSaturatedError);

        release();
        await running;

        await expect(admission.run(async () => 'available')).resolves.toBe('available');
    });

    it('KDF가 실패하면 슬롯을 반환한다', async () => {
        const admission = new PasswordKdfAdmission(1);

        await expect(
            admission.run(async () => {
                throw new Error('KDF failed');
            })
        ).rejects.toThrow('KDF failed');

        await expect(admission.run(async () => 'available')).resolves.toBe('available');
    });
});
