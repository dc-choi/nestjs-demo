import { describe, expect, it, vi } from 'vitest';
import { ProductSearchSessionExpiredError } from '~/api/search/application/product-search-session-expired.error.js';
import type { ProductSearchNode } from '~/api/search/application/product-search.port.js';
import { ProductSearchService } from '~/api/search/application/product-search.service.js';

describe('상품 검색 서비스', () => {
    it('요청을 검증하기 전에 비활성 검색을 보고한다', async () => {
        const search = vi.fn();
        const service = new ProductSearchService({ isAvailable: () => false, search, close: vi.fn() }, 'test-secret');

        await expect(service.search({ first: 0 })).rejects.toMatchObject({ code: 'SEARCH_DISABLED' });
        expect(search).not.toHaveBeenCalled();
    });

    it('port가 검색 결과를 제공하는 동안 마지막 페이지의 cursor 생명주기를 직접 관리한다', async () => {
        const search = vi.fn().mockResolvedValue({
            sessionId: 'session-2',
            nodes: [node('1', '11')],
            hasNextPage: false,
            nextSortValues: null,
        });
        const close = vi.fn().mockResolvedValue(undefined);
        const service = new ProductSearchService({ isAvailable: () => true, search, close }, 'test-secret');

        await expect(service.search({ first: 2 })).resolves.toEqual({
            nodes: [
                {
                    productId: '1',
                    slug: 'keyboard',
                    name: '키보드',
                    itemId: '11',
                    itemName: '검정',
                    price: 1234.5,
                },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
        });
        expect(search).toHaveBeenCalledWith(
            expect.objectContaining({
                sessionId: null,
                searchAfter: null,
                input: expect.objectContaining({ first: 2 }),
            })
        );
        expect(close).toHaveBeenCalledWith('session-2');
    });

    it('port의 PIT와 정렬 값으로 다음 cursor를 서명한다', async () => {
        const search = vi.fn().mockResolvedValue({
            sessionId: 'session-1',
            nodes: [node('1', '11'), node('2', '12')],
            hasNextPage: true,
            nextSortValues: ['1'],
        });
        const close = vi.fn();
        const service = new ProductSearchService({ isAvailable: () => true, search, close }, 'test-secret');

        const result = await service.search({ first: 1 });

        expect(result.pageInfo).toMatchObject({ hasNextPage: true, endCursor: expect.any(String) });
        expect(close).not.toHaveBeenCalled();
    });

    it('유효한 cursor 뒤의 만료된 검색 세션을 SEARCH_CURSOR_EXPIRED로 보고한다', async () => {
        const search = vi
            .fn()
            .mockResolvedValueOnce({
                sessionId: 'session-1',
                nodes: [node('1', '11')],
                hasNextPage: true,
                nextSortValues: ['1'],
            })
            .mockRejectedValueOnce(new ProductSearchSessionExpiredError());
        const service = new ProductSearchService({ isAvailable: () => true, search, close: vi.fn() }, 'test-secret');
        const firstPage = await service.search({ first: 1 });

        await expect(service.search({ first: 1, after: firstPage.pageInfo.endCursor })).rejects.toMatchObject({
            code: 'SEARCH_CURSOR_EXPIRED',
            message: 'Search cursor has expired',
        });
        expect(search).toHaveBeenLastCalledWith(
            expect.objectContaining({ sessionId: 'session-1', searchAfter: ['1'] })
        );
    });

    it('잘못된 continuation이 cursor가 되지 못하면 반환된 PIT를 닫는다', async () => {
        const close = vi.fn().mockResolvedValue(undefined);
        const search = vi.fn().mockResolvedValue({
            sessionId: 'session-1',
            nodes: [node('1', '11')],
            hasNextPage: true,
            nextSortValues: null,
        });
        const service = new ProductSearchService({ isAvailable: () => true, search, close }, 'test-secret');

        await expect(service.search({ first: 1 })).rejects.toBeInstanceOf(TypeError);
        expect(close).toHaveBeenCalledWith('session-1');
    });
});

const node = (productId: string, itemId: string): ProductSearchNode => {
    return {
        productId,
        slug: 'keyboard',
        name: '키보드',
        itemId,
        itemName: '검정',
        price: 1234.5,
    };
};
