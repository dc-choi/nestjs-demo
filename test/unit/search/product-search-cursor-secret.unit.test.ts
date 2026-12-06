import { ConfigService } from '@nestjs/config';

import { describe, expect, it } from 'vitest';
import { resolveProductSearchCursorSecret } from '~/api/search/application/product-search-cursor-secret.js';

describe('상품 검색 cursor secret', () => {
    it('애플리케이션 secret보다 전용 cursor secret을 먼저 사용한다', () => {
        expect(
            resolveProductSearchCursorSecret(
                config({
                    OPENSEARCH_ENABLED: true,
                    OPENSEARCH_CURSOR_SECRET: 'dedicated-cursor-secret-at-least-32',
                    SECRET: 'application-secret-at-least-32-char',
                })
            )
        ).toBe('dedicated-cursor-secret-at-least-32');
    });

    it('애플리케이션 secret으로 대체한다', () => {
        expect(
            resolveProductSearchCursorSecret(
                config({ OPENSEARCH_ENABLED: true, SECRET: 'application-secret-at-least-32-char' })
            )
        ).toBe('application-secret-at-least-32-char');
    });

    it('검색이 활성일 때만 충분히 긴 secret을 요구한다', () => {
        expect(() => resolveProductSearchCursorSecret(config({ OPENSEARCH_ENABLED: true }))).toThrow(
            'OPENSEARCH_CURSOR_SECRET or SECRET'
        );
        expect(resolveProductSearchCursorSecret(config({ OPENSEARCH_ENABLED: false }))).toBe('search-disabled');
        expect(resolveProductSearchCursorSecret(config({ OPENSEARCH_ENABLED: false, SECRET: 'short' }))).toBe('short');
    });
});

const config = (values: Record<string, unknown>): ConfigService => {
    return new ConfigService({
        OPENSEARCH_ENABLED: null,
        OPENSEARCH_CURSOR_SECRET: null,
        SECRET: null,
        ...values,
    });
};
