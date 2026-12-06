import { describe, expect, it } from 'vitest';
import { CatalogGraph } from '~/api/catalog/domain/catalog-graph.js';
import { ItemSaleStatus } from '~/api/catalog/domain/entity/item-sale-status.js';
import {
    assertSearchCursorFingerprint,
    decodeSearchCursor,
    encodeSearchCursor,
} from '~/api/search/application/product-search-cursor.js';
import { ProductSearchInputError } from '~/api/search/domain/product-search-input.error.js';
import { ProductSearchSort } from '~/api/search/domain/product-search-sort.js';
import {
    canonicalizeProductSearchInput,
    fingerprintProductSearchInput,
} from '~/api/search/domain/product-search.query.js';
import { buildOpenSearchProductRequest } from '~/api/search/infrastructure/product-search-query.compiler.js';

describe('상품 검색 쿼리 계약', () => {
    it('fingerprint를 만들기 전에 공백, 소수, option 순서를 정규화한다', () => {
        const first = canonicalizeProductSearchInput({
            query: '  무선   키보드 ',
            minPrice: '1.2',
            options: [
                { optionCode: 'switch', valueCode: 'red' },
                { optionCode: 'color', valueCode: 'black' },
            ],
        });
        const second = canonicalizeProductSearchInput({
            query: '무선 키보드',
            minPrice: '1.200',
            options: [
                { optionCode: 'color', valueCode: 'black' },
                { optionCode: 'switch', valueCode: 'red' },
            ],
            sort: ProductSearchSort.RELEVANCE,
            first: 20,
        });

        expect(first.minPrice).toBe('1.200');
        expect(first.options[0].optionCode).toBe('color');
        expect(fingerprintProductSearchInput(first)).toBe(fingerprintProductSearchInput(second));
    });

    it('의미상 잘못된 입력을 거부한다', () => {
        expect(() => canonicalizeProductSearchInput({ minPrice: '2', maxPrice: '1' })).toThrow(
            expect.objectContaining({ code: 'INVALID_SEARCH_INPUT' })
        );
        expect(() =>
            canonicalizeProductSearchInput({
                options: [
                    { optionCode: 'color', valueCode: 'black' },
                    { optionCode: 'color', valueCode: 'white' },
                ],
            })
        ).toThrow('Duplicate optionCode');
    });

    it.each(['SKU/BLACK', '한글-001', 'SKU BLACK'])('카탈로그 쓰기가 허용하는 SKU를 검색한다 (%s)', (sku) => {
        const graph = CatalogGraph.fromInput({
            options: [],
            items: [
                {
                    sku,
                    name: 'Item',
                    supplyPrice: '1000',
                    vat: '0',
                    isTaxFree: true,
                    saleStatus: ItemSaleStatus.ALLOW,
                    selectedOptions: [],
                },
            ],
            categoryIds: [],
            tags: [],
        });
        expect(canonicalizeProductSearchInput({ sku: ` ${sku} ` }).sku).toBe(graph.items[0].sku);
    });

    it('공백이거나 너무 길거나 문자열이 아닌 SKU 검색 입력을 거부한다', () => {
        for (const sku of [' ', 'x'.repeat(256), 1 as unknown as string]) {
            expect(() => canonicalizeProductSearchInput({ sku })).toThrow(ProductSearchInputError);
        }
    });

    it('가격과 option 조건을 하나의 nested item 쿼리와 정렬 안에 유지한다', () => {
        const input = canonicalizeProductSearchInput({
            categorySlug: 'keyboards',
            minPrice: '10',
            maxPrice: '20',
            options: [{ optionCode: 'color', valueCode: 'black' }],
            sort: ProductSearchSort.PRICE_ASC,
            first: 5,
        });
        const request = buildOpenSearchProductRequest(input, 'pit-1');
        const serialized = JSON.stringify(request);

        expect(request.size).toBe(6);
        expect(serialized).toContain('categoryAncestorSlugs');
        expect(serialized).toContain('items.totalPrice');
        expect(serialized).toContain('color:black');
        expect(serialized).toContain('inner_hits');
        expect(serialized).toContain('"mode":"min"');
    });

    it('cursor를 서명하고 변조를 거부하며 만료와 fingerprint를 강제한다', () => {
        const cursor = encodeSearchCursor({
            sessionId: 'pit-1',
            sortValues: [1.5, '2'],
            fingerprint: 'fingerprint',
            secret: 'secret',
            now: 1_000,
        });
        const decoded = decodeSearchCursor(cursor, 'secret', 2_000);
        expect(decoded).toEqual({ sessionId: 'pit-1', sortValues: [1.5, '2'], fingerprint: 'fingerprint' });
        expect(() => decodeSearchCursor(`${cursor}x`, 'secret', 2_000)).toThrow(
            expect.objectContaining({ code: 'INVALID_SEARCH_CURSOR', message: 'Search cursor is invalid' })
        );
        expect(() => decodeSearchCursor(cursor, 'secret', 62_000)).toThrow(
            expect.objectContaining({ code: 'SEARCH_CURSOR_EXPIRED', message: 'Search cursor has expired' })
        );
        expect(() => assertSearchCursorFingerprint(decoded, 'different')).toThrow(
            expect.objectContaining({
                code: 'SEARCH_CURSOR_MISMATCH',
                message: 'Search cursor does not match the current search input',
            })
        );
    });
});
