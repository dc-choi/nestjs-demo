import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RecommendationCandidateService } from '~/api/recommendation/application/recommendation-candidate.service.js';
import { RecommendationProfileReader } from '~/api/recommendation/infrastructure/recommendation-profile.reader.js';
import { ProductSearchDocument } from '~/api/search/domain/product-search.document.js';
import { createCatalogIndexName } from '~/api/search/infrastructure/catalog-index.definition.js';
import { CatalogIndexManager } from '~/api/search/infrastructure/catalog-index.manager.js';
import { OpenSearchHttpClient } from '~/infra/opensearch/opensearch.client.js';
import { OpenSearchConfig } from '~/infra/opensearch/opensearch.config.js';

const describeOpenSearch = process.env.OPENSEARCH_INTEGRATION === '1' ? describe : describe.skip;

describeOpenSearch('OpenSearch 추천 후보', () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const indexName = createCatalogIndexName(`recommend-${suffix}`);
    const config = {
        enabled: true,
        nodeUrl: new URL(process.env.OPENSEARCH_NODE_URL ?? 'http://127.0.0.1:9200'),
        readAlias: indexName,
        writeAlias: `catalog-products-write-${suffix}`,
        requestTimeoutMs: 5_000,
    } as OpenSearchConfig;
    const client = new OpenSearchHttpClient(config);
    const manager = new CatalogIndexManager(client, config);

    beforeAll(async () => {
        await manager.createIndex(indexName);
        await manager.bulkIndex(indexName, [
            createDocument({ productId: '1', slug: 'b-1', categoryId: '5', tags: ['premium', 'brand-01'] }),
            createDocument({ productId: '2', slug: 'a-2', categoryId: '5', tags: ['budget', 'brand-01'] }),
            createDocument({ productId: '3', slug: 'a-3', categoryId: '6', tags: ['premium', 'brand-02'] }),
            createDocument({ productId: '4', slug: 'a-4', categoryId: '5', tags: ['premium', 'brand-01'] }),
            createDocument({ productId: '5', slug: 'a-5', categoryId: '6', tags: ['budget', 'brand-02'] }),
            createDocument({ productId: '6', slug: 'a-1', categoryId: '5', tags: ['standard', 'brand-01'] }),
        ]);
        await manager.refresh(indexName);
    });

    afterAll(async () => {
        await manager.deleteIndex(indexName);
    });

    it('정규화한 선호도로 관심 점수를 매기고 구매한 상품을 제외하며 인기 상품이 존재하는지 확인한다', async () => {
        const popularity = ['4', '5', '404', '1'].map((productId, index) => ({
            productId,
            popularityRank: index + 1,
            buyerCount: 10 - index,
        }));
        const reader = {
            load: async () => ({
                version: 'v1',
                cutoff: '2026-04-01T00:00:00Z',
                popularityCutoff: '2026-04-01T00:00:00Z',
                categories: [{ categoryId: '5', score: 10 }],
                tags: [
                    { tag: 'premium', score: 4 },
                    { tag: 'brand-01', score: 2 },
                ],
                purchasedProductIds: ['4'],
            }),
            readPopularPage: async (_version: string, afterRank: number, limit: number) =>
                popularity.filter(({ popularityRank }) => popularityRank > afterRank).slice(0, limit),
            readPopularity: async (_version: string, productIds: readonly string[]) =>
                popularity.filter(({ productId }) => productIds.includes(productId)),
        } as unknown as RecommendationProfileReader;

        const result = await new RecommendationCandidateService(reader, config, client).findCandidates('7');

        // 1: category + premium + brand-01. 6 and 2 tie at 1.5 and follow the slug. 5 matches nothing.
        // Popular: 4 is purchased, 1 is already an interest candidate and 404 is not in the index.
        expect(
            result.candidates.map(({ productId, source, searchScore, popularityRank }) => [
                productId,
                source,
                searchScore,
                popularityRank,
            ])
        ).toEqual([
            ['1', 'INTEREST', 2.5, 4],
            ['6', 'INTEREST', 1.5, null],
            ['2', 'INTEREST', 1.5, null],
            ['3', 'INTEREST', 1, null],
            ['5', 'POPULAR', null, 2],
        ]);
        expect(result.diagnostics).toMatchObject({
            purchasedExcluded: 1,
            popularPurchasedSkipped: 1,
            popularDuplicatesSkipped: 1,
            popularNotSearchable: 1,
            popularityReads: 1,
            shortage: true,
            openSearchRequests: 2,
        });
    });
});

interface DocumentParams {
    readonly productId: string;
    readonly slug: string;
    readonly categoryId: string;
    readonly tags: readonly string[];
}

const createDocument = ({ productId, slug, categoryId, tags }: DocumentParams): ProductSearchDocument => {
    return {
        schemaVersion: 1,
        productId,
        productRevision: 1,
        sellerId: '2',
        slug,
        updatedAt: '2026-08-12T10:00:00.000Z',
        name: `상품 ${productId}`,
        description: '',
        tags: [...tags],
        categoryIds: [categoryId],
        categorySlugs: [`category-${categoryId}`],
        categoryNames: [`분류 ${categoryId}`],
        categoryAncestorSlugs: [`category-${categoryId}`],
        thumbnail: null,
        minPrice: 1000,
        maxPrice: 1000,
        items: [
            {
                itemId: productId,
                sku: `sku-${productId}`,
                name: '기본',
                sequence: 0,
                totalPrice: 1000,
                isTaxFree: false,
                optionTokens: [],
            },
        ],
    };
};
