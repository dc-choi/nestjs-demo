import { type Mock, describe, expect, it, vi } from 'vitest';
import { CatalogBulkError } from '~/api/search/application/catalog-bulk.error.js';
import { CatalogWriteConflictError } from '~/api/search/application/catalog-write-conflict.error.js';
import {
    catalogIndexDefinition,
    catalogNoriIndexDefinition,
} from '~/api/search/infrastructure/catalog-index.definition.js';
import { CatalogIndexManager } from '~/api/search/infrastructure/catalog-index.manager.js';
import { OpenSearchHttpError } from '~/infra/opensearch/opensearch-http.error.js';
import { OpenSearchHttpClient } from '~/infra/opensearch/opensearch.client.js';
import { OpenSearchConfig } from '~/infra/opensearch/opensearch.config.js';

describe('카탈로그 index manager', () => {
    it('root와 item mapping은 strict로 유지하고 이름 붙은 analyzer 구현만 바꾼다', () => {
        expect(catalogIndexDefinition.mappings.dynamic).toBe('strict');
        expect(catalogIndexDefinition.mappings.properties.items.dynamic).toBe('strict');
        expect(catalogIndexDefinition.mappings.properties.items.type).toBe('nested');
        expect(catalogIndexDefinition.mappings.properties.minPrice.scaling_factor).toBe(1000);
        expect(catalogNoriIndexDefinition.settings.analysis.analyzer.catalog_text_index.tokenizer).toBe(
            'catalog_nori_tokenizer'
        );
    });

    it('외부 상품 revision을 사용하고 Bulk 항목을 모두 검증한다', async () => {
        const request = vi.fn().mockResolvedValue({
            errors: true,
            items: [
                { index: { _id: '1', status: 201 } },
                { index: { _id: '2', status: 400, error: { type: 'strict_dynamic_mapping_exception' } } },
            ],
        });
        const manager = createManager(request);

        await expect(
            manager.bulkIndex('catalog-products-v001-build', [createDocument('1'), createDocument('2')])
        ).rejects.toBeInstanceOf(CatalogBulkError);
        const options = request.mock.calls[0][2] as { ndjson: string; query?: unknown };
        expect(options.query).toBeUndefined();
        expect(options.ndjson).toContain('"version":3');
        expect(options.ndjson).toContain('"version_type":"external"');
    });

    it('현재 대상을 확인한 뒤 두 alias를 원자적인 aliases 요청 하나로 옮긴다', async () => {
        const request = vi
            .fn()
            .mockResolvedValueOnce({ old: { aliases: { 'catalog-products-read': {} } } })
            .mockResolvedValueOnce({ old: { aliases: { 'catalog-products-write': { is_write_index: true } } } })
            .mockResolvedValueOnce({ acknowledged: true });
        const manager = createManager(request);

        await manager.cutOverAliases('new-index');

        expect(request).toHaveBeenLastCalledWith('POST', '/_aliases', {
            body: {
                actions: [
                    { remove: { index: 'old', alias: 'catalog-products-read', must_exist: true } },
                    { remove: { index: 'old', alias: 'catalog-products-write', must_exist: true } },
                    { add: { index: 'new-index', alias: 'catalog-products-read' } },
                    { add: { index: 'new-index', alias: 'catalog-products-write', is_write_index: true } },
                ],
            },
        });
    });

    it('캡처한 대상으로 rebuild를 마칠 때 후속 alias를 채택하지 않는다', async () => {
        const request = vi.fn().mockRejectedValue(new Error('expected alias no longer exists'));
        const manager = createManager(request);

        await expect(manager.cutOverAliases('stale-index', { read: ['old'], write: ['old'] })).rejects.toThrow(
            'expected alias no longer exists'
        );
        expect(request).toHaveBeenCalledTimes(1);
        expect(request.mock.calls[0].slice(0, 2)).toEqual(['POST', '/_aliases']);
    });

    it('버전이 같은 repair를 명시한 경우에만 external_gte를 사용한다', async () => {
        const request = vi.fn().mockResolvedValue({
            errors: false,
            items: [{ index: { _id: '1', status: 200 } }],
        });
        const manager = createManager(request);

        await manager.repairExternal(createDocument('1'), { indexName: 'old-index', writeAlias: 'old-projection' });

        const options = request.mock.calls[0][2] as { ndjson: string; query: unknown };
        expect(options.query).toEqual({ require_alias: true });
        expect(options.ndjson).toContain('"version_type":"external_gte"');
        expect(options.ndjson).toContain('"_index":"old-projection"');
    });

    it('결과가 not_found여도 delete 오류는 Bulk 실패로 유지한다', async () => {
        const request = vi.fn().mockResolvedValue({
            errors: true,
            items: [
                {
                    delete: {
                        _id: '1',
                        status: 404,
                        result: 'not_found',
                        error: { type: 'index_not_found_exception' },
                    },
                },
            ],
        });
        const manager = createManager(request);

        const error = await manager
            .deleteExternal('1', 3, { indexName: 'old-index', writeAlias: 'old-projection' })
            .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(CatalogWriteConflictError);
        expect((error as Error).cause).toMatchObject({
            failures: [{ documentId: '1', status: 404, error: { type: 'index_not_found_exception' } }],
        });
    });

    it('외부 쓰기의 버전 충돌과 대상 누락만 수렴 후보로 보고한다', async () => {
        const target = { indexName: 'old-index', writeAlias: 'old-projection' };
        const request = vi
            .fn()
            .mockResolvedValueOnce({
                errors: true,
                items: [{ index: { _id: '1', status: 409, error: { type: 'version_conflict_engine_exception' } } }],
            })
            .mockResolvedValueOnce({
                errors: true,
                items: [{ index: { _id: '1', status: 400, error: { type: 'strict_dynamic_mapping_exception' } } }],
            });
        const manager = createManager(request);

        await expect(manager.writeExternal(createDocument('1'), target)).rejects.toBeInstanceOf(
            CatalogWriteConflictError
        );
        await expect(manager.writeExternal(createDocument('1'), target)).rejects.toBeInstanceOf(CatalogBulkError);
    });

    it('불완전한 queryability 응답을 거부한다', async () => {
        const request = vi.fn().mockResolvedValue({ timed_out: true, hits: { hits: [] } });
        const manager = createManager(request);

        await expect(manager.verifyQueryable('candidate')).rejects.toThrow('incomplete');
        expect(request).toHaveBeenCalledWith(
            'POST',
            '/candidate/_search',
            expect.objectContaining({
                query: { allow_partial_search_results: false },
            })
        );
    });

    it('scan 응답에 실패한 shard가 있으면 갱신된 PIT를 닫는다', async () => {
        const request = vi
            .fn()
            .mockResolvedValueOnce({ pit_id: 'pit-1' })
            .mockResolvedValueOnce({ pit_id: 'pit-2', _shards: { failed: 1 }, hits: { hits: [] } })
            .mockResolvedValueOnce(null);
        const manager = createManager(request);

        await expect(manager.scanDocuments('catalog-products-read').next()).rejects.toThrow('incomplete');
        expect(request).toHaveBeenNthCalledWith(
            2,
            'POST',
            '/_search',
            expect.objectContaining({
                query: { allow_partial_search_results: false },
            })
        );
        expect(request).toHaveBeenLastCalledWith('DELETE', '/_search/point_in_time', { body: { pit_id: 'pit-2' } });
    });

    it('세대별 write alias를 만들고 이전 index를 alias를 옮기지 않고 채택한다', async () => {
        const request = vi.fn().mockResolvedValue({ acknowledged: true });
        const manager = createManager(request);
        await manager.createIndex('old-index');
        const body = request.mock.calls[0][2].body as { aliases: Record<string, unknown> };
        const writeAlias = Object.keys(body.aliases)[0];
        expect(body.aliases[writeAlias]).toEqual({ is_write_index: true });
        request.mockReset();
        request
            .mockResolvedValueOnce({ 'old-index': {} })
            .mockRejectedValueOnce(new OpenSearchHttpError({ status: 404, responseBody: {}, message: 'missing' }))
            .mockResolvedValueOnce({ acknowledged: true });

        await expect(manager.resolveWriteTarget()).resolves.toEqual({ indexName: 'old-index', writeAlias });
        expect(request).toHaveBeenLastCalledWith('POST', '/_aliases', {
            body: { actions: [{ add: { index: 'old-index', alias: writeAlias, is_write_index: true } }] },
        });
    });

    it('활성 대상이 없거나 모호한 경우와 충돌하는 projection alias를 거부한다', async () => {
        const request = vi.fn();
        const manager = createManager(request);
        request.mockResolvedValueOnce({});
        await expect(manager.resolveWriteTarget()).rejects.toThrow('exactly one index');
        request.mockResolvedValueOnce({ first: {}, second: {} });
        await expect(manager.resolveWriteTarget()).rejects.toThrow('exactly one index');
        request.mockResolvedValueOnce({ first: {} }).mockResolvedValueOnce({ second: {} });
        await expect(manager.resolveWriteTarget()).rejects.toThrow('does not match');
        expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    });
});

const createManager = (request: Mock): CatalogIndexManager => {
    const client = { request } as unknown as OpenSearchHttpClient;
    const config = {
        readAlias: 'catalog-products-read',
        writeAlias: 'catalog-products-write',
    } as OpenSearchConfig;
    return new CatalogIndexManager(client, config);
};

const createDocument = (productId: string) => {
    return {
        schemaVersion: 1 as const,
        productId,
        productRevision: 3,
        sellerId: '10',
        slug: `product-${productId}`,
        updatedAt: '2026-08-12T10:00:00.000Z',
        name: '상품',
        description: '',
        tags: [],
        categoryIds: [],
        categorySlugs: [],
        categoryNames: [],
        categoryAncestorSlugs: [],
        thumbnail: null,
        minPrice: 1,
        maxPrice: 1,
        items: [
            {
                itemId: productId,
                sku: `sku-${productId}`,
                name: '기본',
                sequence: 0,
                totalPrice: 1,
                isTaxFree: false,
                optionTokens: [],
            },
        ],
    };
};
