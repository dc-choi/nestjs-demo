import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { LoginInput } from '~/api/auth/presentation/login.input.js';
import { SignupInput } from '~/api/member/presentation/signup.input.js';

const validEmails = ['alice+shop@example.com', 'alice@example.technology'];
const invalidEmails = ['alice..shop@example.com', 'alice@-example.com'];

describe('이메일 입력 검증', () => {
    for (const [inputName, createInput] of Object.entries({
        login: (email: string) => Object.assign(new LoginInput(), { email, password: 'password' }),
        signup: (email: string) =>
            Object.assign(new SignupInput(), {
                name: 'member',
                email,
                password: 'password123',
                phone: '01012345678',
            }),
    })) {
        it.each(validEmails)(`${inputName} 입력은 %s 이메일을 허용한다`, (email) => {
            expect(validateSync(createInput(email))).toEqual([]);
        });

        it.each(invalidEmails)(`${inputName} 입력은 %s 이메일을 거부한다`, (email) => {
            expect(validateSync(createInput(email)).some(({ property }) => property === 'email')).toBe(true);
        });
    }
});
