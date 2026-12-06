import { describe, expect, it, vi } from 'vitest';
import { ProductSearchSessionExpiredError } from '~/api/search/application/product-search-session-expired.error.js';
import { ProductSearchUnavailableError } from '~/api/search/application/product-search-unavailable.error.js';
import { ProductSearchBackendRequest } from '~/api/search/application/product-search.port.js';
import { canonicalizeProductSearchInput } from '~/api/search/domain/product-search.query.js';
import { OpenSearchProductSearchAdapter } from '~/api/search/infrastructure/opensearch-product-search.adapter.js';
import { OpenSearchHttpError } from '~/infra/opensearch/opensearch-http.error.js';
import { OpenSearchHttpClient } from '~/infra/opensearch/opensearch.client.js';
import { OpenSearchConfig } from '~/infra/opensearch/opensearch.config.js';

describe('OpenSearch 상품 검색 adapter', () => {
    it('검색이 비활성이면 OpenSearch를 호출하지 않는다', async () => {
        const request = vi.fn();
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: false } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(adapter.search(searchRequest())).rejects.toMatchObject({
            code: 'SEARCH_DISABLED',
            message: 'Product search is disabled',
        });
        expect(request).not.toHaveBeenCalled();
    });

    it('PIT를 열고 쿼리를 변환한 뒤 검색 hit를 파싱한다', async () => {
        const request = vi
            .fn()
            .mockResolvedValueOnce({ pit_id: 'pit-1' })
            .mockResolvedValueOnce({
                pit_id: 'pit-2',
                hits: {
                    hits: [
                        {
                            _source: { productId: '1', slug: 'keyboard', name: '키보드' },
                            sort: ['1'],
                            inner_hits: {
                                selected_item: {
                                    hits: {
                                        hits: [
                                            {
                                                _source: { itemId: '11', name: '검정', totalPrice: 1234.5 },
                                            },
                                        ],
                                    },
                                },
                            },
                        },
                    ],
                },
            });
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(adapter.search(searchRequest())).resolves.toEqual({
            sessionId: 'pit-2',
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
            hasNextPage: false,
            nextSortValues: null,
        });
        expect(request).toHaveBeenNthCalledWith(1, 'POST', '/catalog-products-read/_search/point_in_time', {
            query: { keep_alive: '1m' },
        });
        expect(request).toHaveBeenNthCalledWith(
            2,
            'POST',
            '/_search',
            expect.objectContaining({
                query: { allow_partial_search_results: false },
                body: expect.objectContaining({ pit: { id: 'pit-1', keep_alive: '1m' } }),
            })
        );
    });

    it.each([
        ['시간 초과', { timed_out: true }],
        ['실패한 shard', { _shards: { failed: 1 } }],
    ])('%s 응답을 거부하고 갱신된 PIT를 닫는다', async (_, incomplete) => {
        const request = vi
            .fn()
            .mockResolvedValueOnce({ pit_id: 'pit-1' })
            .mockResolvedValueOnce({ pit_id: 'pit-2', hits: { hits: [] }, ...incomplete })
            .mockResolvedValueOnce(null);
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(adapter.search(searchRequest())).rejects.toMatchObject({ code: 'SEARCH_UNAVAILABLE' });
        expect(request).toHaveBeenLastCalledWith('DELETE', '/_search/point_in_time', { body: { pit_id: 'pit-2' } });
    });

    it('불완전한 응답 뒤에도 호출자가 소유한 PIT를 계속 사용할 수 있게 둔다', async () => {
        const request = vi.fn().mockResolvedValue({ timed_out: true, hits: { hits: [] } });
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(adapter.search({ ...searchRequest(), sessionId: 'cursor-pit' })).rejects.toMatchObject({
            code: 'SEARCH_UNAVAILABLE',
        });
        expect(request).toHaveBeenCalledTimes(1);
    });

    it('사용할 수 없는 backend 오류를 application port 오류로 변환한다', async () => {
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request: vi.fn().mockRejectedValue(new Error('offline')) } as unknown as OpenSearchHttpClient
        );

        await expect(adapter.search(searchRequest())).rejects.toBeInstanceOf(ProductSearchUnavailableError);
    });

    it('검색 요청이 실패하면 새로 연 PIT를 닫는다', async () => {
        const request = vi
            .fn()
            .mockResolvedValueOnce({ pit_id: 'pit-1' })
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce(null);
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(adapter.search(searchRequest())).rejects.toBeInstanceOf(ProductSearchUnavailableError);
        expect(request).toHaveBeenLastCalledWith('DELETE', '/_search/point_in_time', { body: { pit_id: 'pit-1' } });
    });

    it('응답 디코딩이 실패하면 가장 최근에 새로 연 PIT를 닫는다', async () => {
        const request = vi
            .fn()
            .mockResolvedValueOnce({ pit_id: 'pit-1' })
            .mockResolvedValueOnce({ pit_id: 'pit-2', hits: { hits: [{ _source: { productId: 1 } }] } })
            .mockResolvedValueOnce(null);
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(adapter.search(searchRequest())).rejects.toBeInstanceOf(ProductSearchUnavailableError);
        expect(request).toHaveBeenLastCalledWith('DELETE', '/_search/point_in_time', { body: { pit_id: 'pit-2' } });
    });

    it('만료된 호출자 소유 PIT는 닫지 않고 만료된 세션으로 보고한다', async () => {
        const request = vi.fn().mockRejectedValue(
            new OpenSearchHttpError({
                status: 404,
                responseBody: { error: { type: 'search_context_missing_exception' } },
                message: 'expired',
            })
        );
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(adapter.search({ ...searchRequest(), sessionId: 'cursor-pit' })).rejects.toBeInstanceOf(
            ProductSearchSessionExpiredError
        );
        expect(request).toHaveBeenCalledTimes(1);
    });

    it('재시도할 수 있는 검색 실패 뒤에는 호출자 소유 PIT를 닫지 않는다', async () => {
        const request = vi.fn().mockRejectedValue(new Error('offline'));
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(adapter.search({ ...searchRequest(), sessionId: 'cursor-pit' })).rejects.toBeInstanceOf(
            ProductSearchUnavailableError
        );
        expect(request).toHaveBeenCalledTimes(1);
    });

    it('ID를 반환하기 전에 디코딩이 실패하면 갱신된 continuation PIT를 닫는다', async () => {
        const request = vi
            .fn()
            .mockResolvedValueOnce({ pit_id: 'rotated-pit', hits: { hits: [{ _source: { productId: 1 } }] } })
            .mockResolvedValueOnce(null);
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(adapter.search({ ...searchRequest(), sessionId: 'cursor-pit' })).rejects.toBeInstanceOf(
            ProductSearchUnavailableError
        );
        expect(request).toHaveBeenLastCalledWith('DELETE', '/_search/point_in_time', {
            body: { pit_id: 'rotated-pit' },
        });
    });

    it('추가 sentinel hit는 파싱하지 않는다', async () => {
        const request = vi
            .fn()
            .mockResolvedValueOnce({ pit_id: 'pit-1' })
            .mockResolvedValueOnce({
                hits: {
                    hits: [productHit({ productId: '1', itemId: '11', sort: ['1'] }), { _source: { productId: 2 } }],
                },
            });
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(
            adapter.search({ ...searchRequest(), input: canonicalizeProductSearchInput({ first: 1 }) })
        ).resolves.toMatchObject({
            nodes: [expect.objectContaining({ productId: '1' })],
            hasNextPage: true,
            nextSortValues: ['1'],
        });
    });
});

describe('관련도 평가를 위한 OpenSearch 상품 ID 검색', () => {
    it('명시한 alias에서 부분 결과 없이 상위 상품 ID를 읽고 PIT를 닫는다', async () => {
        const request = vi
            .fn()
            .mockResolvedValueOnce({ pit_id: 'pit-1' })
            .mockResolvedValueOnce({ pit_id: 'pit-2', hits: { hits: [{ _id: '3' }, { _id: '1' }] } })
            .mockResolvedValueOnce(null);
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(
            adapter.searchProductIds('candidate-alias', canonicalizeProductSearchInput({ query: '키보드', first: 10 }))
        ).resolves.toEqual(['3', '1']);
        expect(request).toHaveBeenNthCalledWith(1, 'POST', '/candidate-alias/_search/point_in_time', {
            query: { keep_alive: '1m' },
        });
        expect(request).toHaveBeenNthCalledWith(
            2,
            'POST',
            '/_search',
            expect.objectContaining({
                query: { allow_partial_search_results: false },
                body: expect.objectContaining({ size: 10, _source: false, pit: { id: 'pit-1', keep_alive: '1m' } }),
            })
        );
        expect(request).toHaveBeenLastCalledWith('DELETE', '/_search/point_in_time', { body: { pit_id: 'pit-2' } });
    });

    it.each([
        ['시간 초과', { timed_out: true }],
        ['실패한 shard', { _shards: { failed: 1 } }],
    ])('%s 응답을 거부하고 갱신된 PIT를 닫는다', async (_, incomplete) => {
        const request = vi
            .fn()
            .mockResolvedValueOnce({ pit_id: 'pit-1' })
            .mockResolvedValueOnce({ pit_id: 'pit-2', hits: { hits: [{ _id: '1' }] }, ...incomplete })
            .mockResolvedValueOnce(null);
        const adapter = new OpenSearchProductSearchAdapter(
            { enabled: true, readAlias: 'catalog-products-read' } as OpenSearchConfig,
            { request } as unknown as OpenSearchHttpClient
        );

        await expect(
            adapter.searchProductIds('candidate-alias', canonicalizeProductSearchInput({ first: 10 }))
        ).rejects.toThrow('incomplete');
        expect(request).toHaveBeenLastCalledWith('DELETE', '/_search/point_in_time', { body: { pit_id: 'pit-2' } });
    });
});

const productHit = ({
    productId,
    itemId,
    sort,
}: {
    readonly productId: string;
    readonly itemId: string;
    readonly sort: readonly string[];
}) => {
    return {
        _source: { productId, slug: 'keyboard', name: '키보드' },
        sort,
        inner_hits: {
            selected_item: {
                hits: {
                    hits: [{ _source: { itemId, name: '검정', totalPrice: 1234.5 } }],
                },
            },
        },
    };
};

const searchRequest = (): ProductSearchBackendRequest => {
    return {
        input: canonicalizeProductSearchInput({ first: 2 }),
        sessionId: null,
        searchAfter: null,
    };
};
