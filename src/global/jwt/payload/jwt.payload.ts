import type { MemberRole } from '~/api/member/domain/entity/member-role.js';

export interface JwtClaims {
    readonly memberId: string;
    readonly role: MemberRole;
}

export interface JwtPayload {
    readonly memberId: bigint;
    readonly role: MemberRole;
}
