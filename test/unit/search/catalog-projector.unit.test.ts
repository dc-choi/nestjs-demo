import { describe, expect, it } from 'vitest';
import { CatalogProjectionError } from '~/api/search/domain/catalog-projection.error.js';
import { projectCatalogProduct } from '~/api/search/domain/catalog-projector.js';
import { CatalogProductProjectionSource } from '~/api/search/domain/product-search.document.js';

describe('카탈로그 projector', () => {
    it('판매 가능한 live Item과 결정적인 카탈로그 관계만 projection한다', () => {
        const source = createSource();
        source.items.push({ ...source.items[0], id: 12n, saleStatus: 'DENY', totalPrice: '1.000' });
        source.categories.push({
            id: 21n,
            name: '키보드',
            slug: 'keyboards',
            sequence: 0,
            ancestors: [visible('electronics'), visible('keyboards')],
            isActive: true,
            deletedAt: null,
        });
        source.tags.push({ value: '무선', sequence: 0 }, { value: '키보드', sequence: 1 });
        source.media.push(
            {
                id: 32n,
                role: 'THUMBNAIL',
                storageKey: 'later.webp',
                altText: null,
                sequence: 1,
            },
            {
                id: 31n,
                role: 'THUMBNAIL',
                storageKey: 'first.webp',
                altText: '대표 이미지',
                sequence: 0,
            }
        );

        expect(projectCatalogProduct(source)).toEqual({
            schemaVersion: 1,
            productId: '1',
            productRevision: 7,
            sellerId: '2',
            slug: 'wireless-keyboard',
            updatedAt: '2026-08-12T10:00:00.000Z',
            name: '무선 키보드',
            description: '저소음 키보드',
            tags: ['무선', '키보드'],
            categoryIds: ['21'],
            categorySlugs: ['keyboards'],
            categoryNames: ['키보드'],
            categoryAncestorSlugs: ['electronics', 'keyboards'],
            thumbnail: { storageKey: 'first.webp', altText: '대표 이미지' },
            minPrice: 89000,
            maxPrice: 89000,
            items: [
                {
                    itemId: '11',
                    sku: 'sku-1',
                    name: '검정, 적축',
                    sequence: 0,
                    totalPrice: 89000,
                    isTaxFree: false,
                    optionTokens: ['color:black', 'switch:red'],
                },
            ],
        });
    });

    it('숨겨진 조상은 모두 제외하고 숨겨진 중간 카테고리 위의 보이는 조상은 유지한다', () => {
        const source = createSource();
        source.categories.push(
            {
                id: 21n,
                name: '키보드',
                slug: 'keyboards',
                sequence: 0,
                ancestors: [
                    visible('electronics'),
                    { slug: 'computer-accessories', isActive: false, deletedAt: null },
                    { slug: 'input-devices', isActive: true, deletedAt: new Date('2026-08-01T00:00:00.000Z') },
                    visible('keyboards'),
                ],
                isActive: true,
                deletedAt: null,
            },
            {
                id: 22n,
                name: '숨김 분류',
                slug: 'hidden',
                sequence: 1,
                ancestors: [visible('outlet'), { slug: 'hidden', isActive: false, deletedAt: null }],
                isActive: false,
                deletedAt: null,
            }
        );

        expect(projectCatalogProduct(source)).toMatchObject({
            categoryIds: ['21'],
            categorySlugs: ['keyboards'],
            categoryAncestorSlugs: ['electronics', 'keyboards'],
        });
    });

    it('판매 가능한 live Item이 없는 상품은 null을 반환한다', () => {
        const source = createSource();
        source.items[0].deletedAt = new Date();
        expect(projectCatalogProduct(source)).toBeNull();
    });

    it('검색 가능한 Item이 100개를 넘으면 자르지 않고 거부한다', () => {
        const source = createSource();
        source.items = Array.from({ length: 101 }, (_, index) => ({
            ...source.items[0],
            id: BigInt(index + 1),
            sequence: index,
        }));
        expect(() => projectCatalogProduct(source)).toThrow(CatalogProjectionError);
    });

    it('모호하지 않은 token을 만들 수 없는 option code를 거부한다', () => {
        const source = createSource();
        source.items[0].options[0].optionCode = 'Color';
        expect(() => projectCatalogProduct(source)).toThrow('invalid option code');
    });
});

const visible = (slug: string) => {
    return { slug, isActive: true, deletedAt: null };
};

const createSource = (): CatalogProductProjectionSource => {
    return {
        id: 1n,
        revision: 7,
        sellerId: 2n,
        slug: 'wireless-keyboard',
        name: '무선 키보드',
        description: '저소음 키보드',
        status: 'ACTIVE',
        updatedAt: new Date('2026-08-12T10:00:00.000Z'),
        deletedAt: null,
        items: [
            {
                id: 11n,
                sku: 'sku-1',
                name: '검정, 적축',
                totalPrice: '89000.000',
                isTaxFree: false,
                saleStatus: 'ALLOW',
                sequence: 0,
                deletedAt: null,
                options: [
                    { optionCode: 'color', valueCode: 'black', sequence: 0 },
                    { optionCode: 'switch', valueCode: 'red', sequence: 1 },
                ],
            },
        ],
        categories: [],
        tags: [],
        media: [],
    };
};
