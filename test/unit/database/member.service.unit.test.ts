import { type EntityRepository, UniqueConstraintViolationException } from '@mikro-orm/core';
import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { EventBus } from '@nestjs/cqrs';

import { describe, expect, it, vi } from 'vitest';
import { SignupEvent } from '~/api/member/application/event/signup.event.js';
import { MemberService } from '~/api/member/application/member.service.js';
import { PasswordKdfSaturatedError } from '~/api/member/application/password-kdf-saturated.error.js';
import { PasswordService } from '~/api/member/application/password.service.js';
import { MemberRole } from '~/api/member/domain/entity/member-role.js';
import { MemberEntity } from '~/api/member/domain/entity/member.entity.js';

describe('MemberService', () => {
    const command = {
        name: '신규회원',
        email: 'member@example.com',
        password: 'password',
        phone: '01012345678',
    };
    const createService = (insert: ReturnType<typeof vi.fn>, passwordService: PasswordService, find = vi.fn()) => {
        const repository = {
            insert,
            find,
        } as unknown as EntityRepository<MemberEntity>;
        const eventBus = {
            publish: vi.fn(),
        } as unknown as EventBus;

        return {
            service: new MemberService(repository, passwordService, eventBus),
            eventBus,
            find,
        };
    };

    it('회원 생성 후 가입 이벤트와 CUSTOMER 응답을 반환한다', async () => {
        const insert = vi.fn<() => Promise<bigint>>().mockResolvedValue(1n);
        const passwordService = { hash: vi.fn().mockResolvedValue('scrypt-v1$test') } as unknown as PasswordService;
        const { service, eventBus } = createService(insert, passwordService);

        const result = await service.signup(command);

        expect(insert).toHaveBeenCalledWith({
            name: command.name,
            email: command.email,
            hashedPassword: 'scrypt-v1$test',
            phone: command.phone,
            role: MemberRole.CUSTOMER,
        });
        expect(eventBus.publish).toHaveBeenCalledWith(new SignupEvent(command.email, command.name, command.phone));
        expect(result).toEqual({
            name: command.name,
            email: command.email,
            phone: command.phone,
            role: MemberRole.CUSTOMER,
        });
    });

    it('DB 이메일 unique 제약 오류를 EXISTING_MEMBER ConflictException으로 변환한다', async () => {
        const error = new UniqueConstraintViolationException(new Error('Duplicate entry'));
        const insert = vi.fn<() => Promise<bigint>>().mockRejectedValue(error);
        const passwordService = { hash: vi.fn().mockResolvedValue('scrypt-v1$test') } as unknown as PasswordService;
        const { service, eventBus } = createService(insert, passwordService);

        const signup = service.signup(command);

        await expect(signup).rejects.toBeInstanceOf(ConflictException);
        await expect(signup).rejects.toMatchObject({
            response: {
                message: '존재하는 사용자입니다.',
                type: 'EXISTING_MEMBER',
            },
        });
        expect(eventBus.publish).not.toHaveBeenCalled();
    });

    it('KDF 동시 처리 한도 초과를 ServiceUnavailable으로 반환한다', async () => {
        const passwordService = {
            hash: vi.fn().mockRejectedValue(new PasswordKdfSaturatedError()),
        } as unknown as PasswordService;
        const { service, eventBus } = createService(vi.fn(), passwordService);

        await expect(service.signup(command)).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(eventBus.publish).not.toHaveBeenCalled();
    });

    it('로그인에서 검증한 hash가 남아 있는 활성 회원 행만 현재 정책 hash로 갱신한다', async () => {
        const nativeUpdate = vi.fn<() => Promise<number>>().mockResolvedValue(1);
        const repository = { nativeUpdate } as unknown as EntityRepository<MemberEntity>;
        const passwordService = { hash: vi.fn().mockResolvedValue('scrypt-v1$new-hash') } as unknown as PasswordService;
        const service = new MemberService(repository, passwordService, {} as EventBus);

        await service.upgradePasswordHash(1n, 'legacy-hash', 'password');

        expect(passwordService.hash).toHaveBeenCalledWith('password');
        expect(nativeUpdate).toHaveBeenCalledWith(
            { id: 1n, hashedPassword: 'legacy-hash', deletedAt: null },
            { hashedPassword: 'scrypt-v1$new-hash' }
        );
    });

    it('활성 회원 목록을 replica에서 조회한다', async () => {
        const members = [
            {
                id: 9007199254740993n,
                name: command.name,
                email: command.email,
                phone: command.phone,
                role: MemberRole.CUSTOMER,
                lastLoginAt: null,
                createdAt: new Date('2026-08-13T00:00:00.000Z'),
            },
        ];
        const find = vi.fn<() => Promise<typeof members>>().mockResolvedValue(members);
        const { service } = createService(vi.fn(), {} as PasswordService, find);

        await expect(service.findAll()).resolves.toEqual(members);
        expect(find).toHaveBeenCalledWith(
            { deletedAt: null },
            expect.objectContaining({ connectionType: 'read', disableIdentityMap: true })
        );
    });
});
