import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import {
    RequestContextMiddleware,
    getCurrentRequestId,
    runWithRequestContext,
} from '~/global/common/context/request-context.middleware.js';

describe('요청 컨텍스트', () => {
    it('동시에 비동기로 실행되는 요청 ID를 서로 격리한다', async () => {
        const readAfterYield = (requestId: string) =>
            runWithRequestContext(requestId, async () => {
                await Promise.resolve();
                return getCurrentRequestId();
            });

        await expect(Promise.all([readAfterYield('request-a'), readAfterYield('request-b')])).resolves.toEqual([
            'request-a',
            'request-b',
        ]);
        expect(getCurrentRequestId()).toBeUndefined();
    });

    it('상위에서 받은 요청 ID를 응답과 핸들러까지 이어 준다', () => {
        const headers = new Map<string, unknown>();
        const request = { header: () => 'upstream-request' } as unknown as Request;
        const response = {
            setHeader: (name: string, value: unknown) => headers.set(name, value),
        } as unknown as Response;
        let nextCalls = 0;
        const next: NextFunction = () => {
            nextCalls += 1;
            expect(getCurrentRequestId()).toBe('upstream-request');
        };

        new RequestContextMiddleware().use(request, response, next);

        expect(headers.get('x-request-id')).toBe('upstream-request');
        expect(nextCalls).toBe(1);
    });

    it('상위 헤더가 없으면 요청 ID를 새로 만든다', () => {
        const headers = new Map<string, unknown>();
        const request = { header: () => undefined } as unknown as Request;
        const response = {
            setHeader: (name: string, value: unknown) => headers.set(name, value),
        } as unknown as Response;
        let nextCalls = 0;
        const next: NextFunction = () => {
            nextCalls += 1;
        };

        new RequestContextMiddleware().use(request, response, next);

        expect(headers.get('x-request-id')).toEqual(expect.any(String));
        expect(nextCalls).toBe(1);
    });
});
