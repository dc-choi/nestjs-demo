import { describe, expect, it, vi } from 'vitest';
import { CatalogMaintenanceService } from '~/api/search/application/catalog-maintenance.service.js';
import { CatalogProductSynchronizer } from '~/api/search/application/catalog-product.synchronizer.js';
import { CatalogWriteConflictError } from '~/api/search/application/catalog-write-conflict.error.js';
import { CatalogProductProjectionSource } from '~/api/search/domain/product-search.document.js';
import { CatalogIndexManager } from '~/api/search/infrastructure/catalog-index.manager.js';
import { CatalogProjectionReader } from '~/api/search/infrastructure/catalog-projection.reader.js';
import { OpenSearchHttpClient } from '~/infra/opensearch/opensearch.client.js';
import { OpenSearchConfig } from '~/infra/opensearch/opensearch.config.js';

const target = { indexName: 'catalog-v1', writeAlias: 'catalog-v1-projection' };

describe('카탈로그 검색 worker', () => {
    it('오래된 이벤트도 기본 DB의 현재 revision을 다시 읽어 색인한다', async () => {
        const source = createSource({ revision: 2 });
        const { worker, indexManager } = createWorker(source);

        await worker.synchronize(source.id, 1);

        expect(indexManager.writeExternal).toHaveBeenCalledWith(
            expect.objectContaining({ productId: '1', productRevision: 2, name: '현재 상품' }),
            target
        );
    });

    it('기본 DB 상태보다 앞선 이벤트 revision은 거부한다', async () => {
        const source = createSource({ revision: 2 });
        const { worker, indexManager } = createWorker(source);

        await expect(worker.synchronize(source.id, 3)).rejects.toThrow('ahead of product');
        expect(indexManager.writeExternal).not.toHaveBeenCalled();
    });

    it('이미 없는 문서를 다시 삭제하면 수렴한 것으로 본다', async () => {
        const source = createSource({ revision: 3, status: 'CLOSED' });
        const { worker, indexManager } = createWorker(source);
        indexManager.deleteExternal.mockRejectedValue(new CatalogWriteConflictError());
        indexManager.getDocument.mockResolvedValue(null);

        await expect(worker.synchronize(source.id, 3)).resolves.toBeUndefined();
        expect(indexManager.deleteExternal).toHaveBeenCalledWith('1', 3, target);
        expect(indexManager.getDocument).toHaveBeenCalledWith(target.indexName, '1');
    });

    it('충돌이 아닌 쓰기 실패는 수렴 확인 없이 다시 던진다', async () => {
        const source = createSource();
        const { worker, indexManager } = createWorker(source);
        indexManager.writeExternal.mockRejectedValue(new Error('mapping rejected'));

        await expect(worker.synchronize(source.id, source.revision)).rejects.toThrow('mapping rejected');
        expect(indexManager.getDocument).not.toHaveBeenCalled();
    });

    it('실제 manager를 거친 Bulk 삭제에서 문서가 없는 응답을 허용한다', async () => {
        const request = vi.fn().mockResolvedValue({
            errors: false,
            items: [{ delete: { _id: '1', status: 404, result: 'not_found' } }],
        });
        const manager = new CatalogIndexManager({ request } as unknown as OpenSearchHttpClient, {} as OpenSearchConfig);
        const worker = new CatalogProductSynchronizer(
            {
                findById: vi.fn(async () => createSource({ revision: 3, status: 'CLOSED' })),
            } as unknown as CatalogProjectionReader,
            manager,
            maintenance
        );

        await expect(worker.synchronize(1n, 3, target)).resolves.toBeUndefined();
        expect(request).toHaveBeenCalledOnce();
        expect(request).toHaveBeenCalledWith(
            'POST',
            '/_bulk',
            expect.objectContaining({
                query: { require_alias: true },
            })
        );
    });

    it('cutover 중 낡을 수 있는 revision을 읽기 전에 대상을 고정한다', async () => {
        const source = createSource();
        const { worker, reader, indexManager } = createWorker(source);
        reader.findById.mockImplementation(async () => {
            indexManager.resolveWriteTarget.mockResolvedValue({
                indexName: 'catalog-v2',
                writeAlias: 'catalog-v2-projection',
            });
            return source;
        });

        await worker.synchronize(source.id, source.revision);

        expect(indexManager.resolveWriteTarget).toHaveBeenCalledTimes(1);
        expect(indexManager.writeExternal).toHaveBeenCalledWith(expect.anything(), target);
    });

    it('대상을 확인하는 중 admission lock을 잃으면 읽기와 쓰기를 하지 않는다', async () => {
        const { reader, indexManager } = createWorker(createSource());
        const assertOwnership = vi.fn().mockRejectedValue(new Error('lock connection lost'));
        const worker = new CatalogProductSynchronizer(
            reader as unknown as CatalogProjectionReader,
            indexManager as unknown as CatalogIndexManager,
            {
                withProjection: (work: (assert: () => Promise<void>) => Promise<void>) => work(assertOwnership),
            } as CatalogMaintenanceService
        );

        await expect(worker.synchronize(1n, 1)).rejects.toThrow('lock connection lost');
        expect(reader.findById).not.toHaveBeenCalled();
        expect(indexManager.writeExternal).not.toHaveBeenCalled();
    });
});

const createWorker = (source: CatalogProductProjectionSource) => {
    const reader = { findById: vi.fn(async () => source) };
    const indexManager = {
        resolveWriteTarget: vi.fn(async () => target),
        writeExternal: vi.fn(async () => undefined),
        deleteExternal: vi.fn(async () => undefined),
        getDocument: vi.fn(async () => null),
    };
    const worker = new CatalogProductSynchronizer(
        reader as unknown as CatalogProjectionReader,
        indexManager as unknown as CatalogIndexManager,
        maintenance
    );
    return { worker, reader, indexManager };
};

const createSource = (
    overrides: Partial<Pick<CatalogProductProjectionSource, 'revision' | 'status'>> = {}
): CatalogProductProjectionSource => {
    return {
        id: 1n,
        revision: 1,
        sellerId: 2n,
        slug: 'current-product',
        name: '현재 상품',
        description: null,
        status: 'ACTIVE',
        updatedAt: new Date('2026-09-04T00:00:00.000Z'),
        deletedAt: null,
        items: [
            {
                id: 11n,
                sku: 'sku-1',
                name: '기본',
                totalPrice: '1000.000',
                isTaxFree: false,
                saleStatus: 'ALLOW',
                sequence: 0,
                deletedAt: null,
                options: [],
            },
        ],
        categories: [],
        tags: [],
        media: [],
        ...overrides,
    };
};

const maintenance = {
    withProjection: async <T>(work: (assert: () => Promise<void>) => Promise<T>) => work(async () => undefined),
    rebuild: async <T>(work: () => Promise<T>) => work(),
} as CatalogMaintenanceService;
