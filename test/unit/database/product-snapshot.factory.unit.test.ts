import { Collection } from '@mikro-orm/core';

import { describe, expect, it } from 'vitest';
import { CategoryEntity } from '~/api/catalog/domain/entity/category.entity.js';
import { ItemOptionValueEntity } from '~/api/catalog/domain/entity/item-option-value.entity.js';
import { ItemSaleStatus } from '~/api/catalog/domain/entity/item-sale-status.js';
import { ItemEntity } from '~/api/catalog/domain/entity/item.entity.js';
import { MediaAssetEntity } from '~/api/catalog/domain/entity/media-asset.entity.js';
import { ProductCategoryEntity } from '~/api/catalog/domain/entity/product-category.entity.js';
import { ProductMediaRole } from '~/api/catalog/domain/entity/product-media-role.js';
import { ProductMediaEntity } from '~/api/catalog/domain/entity/product-media.entity.js';
import { ProductOptionValueEntity } from '~/api/catalog/domain/entity/product-option-value.entity.js';
import { ProductOptionEntity } from '~/api/catalog/domain/entity/product-option.entity.js';
import { ProductStatus } from '~/api/catalog/domain/entity/product-status.js';
import { ProductTagEntity } from '~/api/catalog/domain/entity/product-tag.entity.js';
import { ProductEntity } from '~/api/catalog/domain/entity/product.entity.js';
import { createProductSnapshotPayload } from '~/api/catalog/domain/product-snapshot.factory.js';
import { MemberEntity } from '~/api/member/domain/entity/member.entity.js';

describe('createProductSnapshotPayload', () => {
    it('live graph을 ID 문자열과 안정적인 순서로 정규화하고 재고를 제외한다', () => {
        const product = createProductGraph();

        const first = createProductSnapshotPayload(product);
        const second = createProductSnapshotPayload(product);

        expect(second).toEqual(first);
        expect(first.product).toEqual({
            id: '9007199254740993',
            sellerId: '9007199254740994',
            slug: 'basic-shirt',
            name: '기본 셔츠',
            description: '상품 설명',
            returnPolicy: null,
            status: ProductStatus.ACTIVE,
        });
        expect(first.items.map(({ id }) => id)).toEqual(['12', '11']);
        expect(first.items[0].selectedOptions.map(({ optionCode }) => optionCode)).toEqual(['size', 'color']);
        expect(first.items[0]).not.toHaveProperty('stock');
        expect(first.options.map(({ id }) => id)).toEqual(['22', '21']);
        expect(first.options[1].values.map(({ id }) => id)).toEqual(['32', '31']);
        expect(first.categories.map(({ id }) => id)).toEqual(['42', '41']);
        expect(first.categories[0].path).toEqual([
            { id: '40', name: '의류', slug: 'clothing' },
            { id: '42', name: '상의', slug: 'tops' },
        ]);
        expect(first.media.map(({ id }) => id)).toEqual(['52', '51']);
        expect(first.tags).toEqual([
            { value: '셔츠', sequence: 0 },
            { value: '상의', sequence: 1 },
        ]);
    });
});

const createProductGraph = (): ProductEntity => {
    const product = Object.assign(new ProductEntity(), {
        id: 9_007_199_254_740_993n,
        seller: Object.assign(new MemberEntity(), { id: 9_007_199_254_740_994n }),
        slug: 'basic-shirt',
        name: '기본 셔츠',
        description: '상품 설명',
        returnPolicy: null,
        status: ProductStatus.ACTIVE,
    });

    const color = createOption({
        product,
        id: 21n,
        code: 'color',
        name: '색상',
        sequence: 1,
        values: [
            createOptionValue({ id: 31n, code: 'white', name: '흰색', sequence: 1 }),
            createOptionValue({ id: 32n, code: 'black', name: '검정', sequence: 0 }),
        ],
    });
    const size = createOption({
        product,
        id: 22n,
        code: 'size',
        name: '크기',
        sequence: 0,
        values: [createOptionValue({ id: 33n, code: 'large', name: 'L', sequence: 0 })],
    });
    product.options = new Collection(product, [color, size]);

    const laterItem = createItem(product, 11n, 1);
    const firstItem = createItem(product, 12n, 0);
    firstItem.optionValues = new Collection(firstItem, [
        createSelection(firstItem, color, color.values.getItems()[0]),
        createSelection(firstItem, size, size.values.getItems()[0]),
    ]);
    const deletedItem = createItem(product, 10n, 2);
    deletedItem.deletedAt = new Date('2026-09-04T00:00:00.000Z');
    product.items = new Collection(product, [laterItem, deletedItem, firstItem]);

    const root = createCategory({ id: 40n, name: '의류', slug: 'clothing', parent: null });
    const tops = createCategory({ id: 42n, name: '상의', slug: 'tops', parent: root });
    const basics = createCategory({ id: 41n, name: '기본', slug: 'basics', parent: root });
    product.categories = new Collection(product, [
        Object.assign(new ProductCategoryEntity(), { product, category: basics, sequence: 1 }),
        Object.assign(new ProductCategoryEntity(), { product, category: tops, sequence: 0 }),
    ]);

    product.media = new Collection(product, [
        createMedia({ product, id: 51n, role: ProductMediaRole.THUMBNAIL, sequence: 0, assetId: 61n }),
        createMedia({ product, id: 52n, role: ProductMediaRole.GALLERY, sequence: 0, assetId: 62n }),
    ]);
    product.tags = new Collection(product, [
        Object.assign(new ProductTagEntity(), { product, value: '상의', sequence: 1 }),
        Object.assign(new ProductTagEntity(), { product, value: '셔츠', sequence: 0 }),
    ]);

    return product;
};

interface CreateOptionInput {
    readonly product: ProductEntity;
    readonly id: bigint;
    readonly code: string;
    readonly name: string;
    readonly sequence: number;
    readonly values: readonly ProductOptionValueEntity[];
}

const createOption = ({ product, id, code, name, sequence, values }: CreateOptionInput): ProductOptionEntity => {
    const option = Object.assign(new ProductOptionEntity(), { product, id, code, name, sequence, isRequired: true });
    for (const value of values) {
        value.option = option;
    }
    option.values = new Collection(option, [...values]);
    return option;
};

interface CreateOptionValueInput {
    readonly id: bigint;
    readonly code: string;
    readonly name: string;
    readonly sequence: number;
}

const createOptionValue = ({ id, code, name, sequence }: CreateOptionValueInput): ProductOptionValueEntity => {
    return Object.assign(new ProductOptionValueEntity(), { id, code, name, sequence });
};

const createItem = (product: ProductEntity, id: bigint, sequence: number): ItemEntity => {
    return Object.assign(new ItemEntity(), {
        product,
        id,
        sku: `sku-${id}`,
        name: `item-${id}`,
        supplyPrice: '1000.000',
        vat: '100.000',
        totalPrice: '1100.000',
        isTaxFree: false,
        saleStatus: ItemSaleStatus.ALLOW,
        stock: 99,
        sequence,
        optionSignature: `${id}`.padStart(64, '0'),
        deletedAt: null,
    });
};

const createSelection = (
    item: ItemEntity,
    option: ProductOptionEntity,
    value: ProductOptionValueEntity
): ItemOptionValueEntity => {
    return Object.assign(new ItemOptionValueEntity(), { item, option, value });
};

interface CreateCategoryInput {
    readonly id: bigint;
    readonly name: string;
    readonly slug: string;
    readonly parent: CategoryEntity | null;
}

const createCategory = ({ id, name, slug, parent }: CreateCategoryInput): CategoryEntity => {
    return Object.assign(new CategoryEntity(), { id, name, slug, parent });
};

interface CreateMediaInput {
    readonly product: ProductEntity;
    readonly id: bigint;
    readonly role: ProductMediaRole;
    readonly sequence: number;
    readonly assetId: bigint;
}

const createMedia = ({ product, id, role, sequence, assetId }: CreateMediaInput): ProductMediaEntity => {
    const asset = Object.assign(new MediaAssetEntity(), {
        id: assetId,
        storageKey: `products/${assetId}`,
        originalName: null,
        mimeType: 'image/webp',
        byteSize: 1024n,
        checksum: `${assetId}`.padStart(64, '0'),
        width: 100,
        height: 100,
    });
    return Object.assign(new ProductMediaEntity(), { product, id, role, sequence, altText: null, asset });
};
