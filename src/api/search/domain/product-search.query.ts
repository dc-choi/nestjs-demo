import { ProductSearchInputError } from './product-search-input.error.js';
import { ProductSearchSort } from './product-search-sort.js';

import { createHash } from 'node:crypto';
import { PRODUCT_ITEM_SKU_MAX_LENGTH } from '~/api/catalog/domain/product.rules.js';

export interface ProductOptionFilter {
    readonly optionCode: string;
    readonly valueCode: string;
}

export interface ProductSearchInput {
    readonly query?: string | null;
    readonly categorySlug?: string | null;
    readonly minPrice?: string | null;
    readonly maxPrice?: string | null;
    readonly sku?: string | null;
    readonly options?: readonly ProductOptionFilter[] | null;
    readonly sort?: ProductSearchSort | null;
    readonly first?: number | null;
    readonly after?: string | null;
}

export interface CanonicalProductSearchInput {
    readonly query: string | null;
    readonly categorySlug: string | null;
    readonly minPrice: string | null;
    readonly maxPrice: string | null;
    readonly sku: string | null;
    readonly options: readonly ProductOptionFilter[];
    readonly sort: ProductSearchSort;
    readonly first: number;
}

export type SearchSortValue = string | number | null;

const OPTION_CODE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CATEGORY_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,253}[a-z0-9])?$/;
const PRICE_PATTERN = /^(?:0|[1-9]\d{0,6})(?:\.\d{1,3})?$/;
const VALID_SORTS = new Set<ProductSearchSort>(Object.values(ProductSearchSort));
const MAX_OPTION_FILTERS = 20;

export const canonicalizeProductSearchInput = (input: ProductSearchInput): CanonicalProductSearchInput => {
    const query = normalizeQuery(input.query);
    const categorySlug = normalizeKeyword(input.categorySlug, CATEGORY_SLUG_PATTERN, 'categorySlug');
    const sku = normalizeSku(input.sku);
    const minPrice = normalizePrice(input.minPrice, 'minPrice');
    const maxPrice = normalizePrice(input.maxPrice, 'maxPrice');
    if (minPrice !== null && maxPrice !== null && toScaledPrice(minPrice) > toScaledPrice(maxPrice)) {
        invalidInput('minPrice must not exceed maxPrice');
    }

    const sort = input.sort ?? ProductSearchSort.RELEVANCE;
    if (!VALID_SORTS.has(sort)) invalidInput('Unsupported product search sort');
    const first = input.first ?? 20;
    if (!Number.isInteger(first) || first < 1 || first > 50) invalidInput('first must be between 1 and 50');

    const sourceOptions = input.options ?? [];
    if (sourceOptions.length > MAX_OPTION_FILTERS)
        invalidInput(`options must not contain more than ${MAX_OPTION_FILTERS} entries`);
    const seenOptions = new Set<string>();
    const options = sourceOptions.map(({ optionCode, valueCode }) => {
        const normalizedOption = normalizeRequiredCode(optionCode, 'optionCode');
        if (seenOptions.has(normalizedOption)) invalidInput(`Duplicate optionCode: ${normalizedOption}`);
        seenOptions.add(normalizedOption);
        return { optionCode: normalizedOption, valueCode: normalizeRequiredCode(valueCode, 'valueCode') };
    });
    options.sort(
        (left, right) =>
            left.optionCode.localeCompare(right.optionCode) || left.valueCode.localeCompare(right.valueCode)
    );

    return { query, categorySlug, minPrice, maxPrice, sku, options, sort, first };
};

export const fingerprintProductSearchInput = (input: CanonicalProductSearchInput): string => {
    return createHash('sha256').update(JSON.stringify(input)).digest('base64url');
};

const normalizeQuery = (value: string | null | undefined): string | null => {
    if (value === null || value === undefined) return null;
    const normalized = value.trim().replace(/\s+/gu, ' ');
    if (normalized === '') return null;
    if ([...normalized].length > 200) invalidInput('query must not exceed 200 characters');
    return normalized;
};

const normalizeKeyword = (value: string | null | undefined, pattern: RegExp, field: string): string | null => {
    if (value === null || value === undefined) return null;
    const normalized = value.trim();
    if (!pattern.test(normalized)) invalidInput(`${field} has an invalid format`);
    return normalized;
};

const normalizeSku = (value: string | null | undefined): string | null => {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string') invalidInput('sku has an invalid format');
    const normalized = value.trim();
    if (!normalized || normalized.length > PRODUCT_ITEM_SKU_MAX_LENGTH) invalidInput('sku has an invalid format');
    return normalized;
};

const normalizeRequiredCode = (value: string, field: string): string => {
    const normalized = value.trim();
    if (!OPTION_CODE_PATTERN.test(normalized)) invalidInput(`${field} has an invalid format`);
    return normalized;
};

const normalizePrice = (value: string | null | undefined, field: string): string | null => {
    if (value === null || value === undefined) return null;
    const normalized = value.trim();
    if (!PRICE_PATTERN.test(normalized)) invalidInput(`${field} must be a non-negative decimal with up to 3 places`);
    const [integer, fraction = ''] = normalized.split('.');
    return `${integer}.${fraction.padEnd(3, '0')}`;
};

const toScaledPrice = (value: string): bigint => {
    return BigInt(value.replace('.', ''));
};

const invalidInput: (message: string) => never = (message) => {
    throw new ProductSearchInputError(message);
};
