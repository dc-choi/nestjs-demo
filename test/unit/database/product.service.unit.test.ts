import {
    Collection,
    type EntityManager,
    type EntityRepository,
    IsolationLevel,
    LoadStrategy,
    PopulateHint,
} from '@mikro-orm/core';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductService } from '~/api/catalog/application/product.service.js';
import { CategoryEntity } from '~/api/catalog/domain/entity/category.entity.js';
import { ItemOptionValueEntity } from '~/api/catalog/domain/entity/item-option-value.entity.js';
import { ItemSaleStatus } from '~/api/catalog/domain/entity/item-sale-status.js';
import { ItemEntity } from '~/api/catalog/domain/entity/item.entity.js';
import { ProductCategoryEntity } from '~/api/catalog/domain/entity/product-category.entity.js';
import { ProductOptionValueEntity } from '~/api/catalog/domain/entity/product-option-value.entity.js';
import { ProductOptionEntity } from '~/api/catalog/domain/entity/product-option.entity.js';
import { ProductStatus } from '~/api/catalog/domain/entity/product-status.js';
import { ProductTagEntity } from '~/api/catalog/domain/entity/product-tag.entity.js';
import { ProductEntity } from '~/api/catalog/domain/entity/product.entity.js';

describe('ProductService', () => {
    const findOne = vi.fn<EntityManager['findOne']>();
    const transactional = vi.fn(async (work: (em: EntityManager) => Promise<unknown>) =>
        work({ findOne } as unknown as EntityManager)
    );
    const repository = { getEntityManager: () => ({ transactional }) } as unknown as EntityRepository<ProductEntity>;
    const service = new ProductService(repository);

    beforeEach(() => {
        findOne.mockReset();
        transactional.mockClear();
    });

    it('현재 판매 상품을 writer의 동일 snapshot에서 나눠 조회하고 결과 순서를 맞춘다', async () => {
        findOne.mockResolvedValue(createProduct() as never);

        const product = await service.findCurrentById(9007199254740993n);

        expect(findOne).toHaveBeenCalledTimes(1);
        expect(findOne).toHaveBeenCalledWith(
            ProductEntity,
            {
                id: 9007199254740993n,
                status: ProductStatus.ACTIVE,
                deletedAt: null,
                items: {
                    saleStatus: ItemSaleStatus.ALLOW,
                    deletedAt: null,
                },
            },
            expect.objectContaining({
                populateWhere: PopulateHint.INFER,
                strategy: LoadStrategy.BALANCED,
                connectionType: 'write',
                disableIdentityMap: true,
            })
        );
        expect(findOne.mock.calls[0][2]?.populate).not.toContain('snapshots');
        expect(transactional).toHaveBeenCalledWith(expect.any(Function), {
            isolationLevel: IsolationLevel.REPEATABLE_READ,
            readOnly: true,
        });
        expect(product).toMatchObject({
            id: 9007199254740993n,
            slug: 'basic-tshirt',
            revision: 2,
            name: '기본 티셔츠',
            items: [
                {
                    id: 9007199254740995n,
                    totalPrice: '12000.500',
                    selectedOptions: [
                        { optionCode: 'color', valueCode: 'black' },
                        { optionCode: 'size', valueCode: 'large' },
                    ],
                },
                { id: 9007199254740996n },
            ],
            options: [
                {
                    id: 9007199254740997n,
                    values: [
                        { id: 9007199254740998n, code: 'black' },
                        { id: 9007199254740999n, code: 'white' },
                    ],
                },
                { id: 9007199254741000n },
            ],
            categories: [
                { id: 9007199254741001n, name: '상의', slug: 'tops' },
                { id: 9007199254741002n, name: '의류', slug: 'clothing' },
            ],
            tags: ['티셔츠', '상의'],
        });
    });

    it('현재 판매 조건을 만족하는 상품이 없으면 null을 반환한다', async () => {
        findOne.mockResolvedValue(null);

        await expect(service.findCurrentById(1n)).resolves.toBeNull();
    });

    it('DENY 또는 삭제된 Item을 조회에서 제외한다', async () => {
        findOne.mockResolvedValue(null);

        await service.findCurrentById(1n);

        expect(findOne.mock.calls[0][1]).toMatchObject({
            items: {
                saleStatus: ItemSaleStatus.ALLOW,
                deletedAt: null,
            },
        });
        expect(findOne.mock.calls[0][2]).toMatchObject({
            populateWhere: PopulateHint.INFER,
            strategy: LoadStrategy.BALANCED,
        });
    });
});

const createProduct = (): ProductEntity => {
    const product = Object.assign(new ProductEntity(), {
        id: 9007199254740993n,
        slug: 'basic-tshirt',
        revision: 2,
        name: '기본 티셔츠',
        description: '상품 설명',
        returnPolicy: null,
        updatedAt: new Date('2026-08-13T00:00:00.000Z'),
    });

    const size = createOption({
        id: 9007199254741000n,
        code: 'size',
        name: '크기',
        sequence: 1,
        values: [createOptionValue({ id: 9007199254741003n, code: 'large', name: 'L', sequence: 0 })],
    });
    const color = createOption({
        id: 9007199254740997n,
        code: 'color',
        name: '색상',
        sequence: 0,
        values: [
            createOptionValue({ id: 9007199254740999n, code: 'white', name: '흰색', sequence: 1 }),
            createOptionValue({ id: 9007199254740998n, code: 'black', name: '검정', sequence: 0 }),
        ],
    });
    const firstItem = createItem(9007199254740995n, 0, '12000.500');
    firstItem.optionValues = new Collection(firstItem, [
        createSelection(firstItem, size, size.values.getItems()[0]),
        createSelection(firstItem, color, color.values.getItems()[1]),
    ]);
    const secondItem = createItem(9007199254740996n, 1, '9999.000');

    product.items = new Collection(product, [secondItem, firstItem]);
    product.options = new Collection(product, [size, color]);
    product.categories = new Collection(product, [
        createCategory({ product, id: 9007199254741002n, name: '의류', slug: 'clothing', sequence: 1 }),
        createCategory({ product, id: 9007199254741001n, name: '상의', slug: 'tops', sequence: 0 }),
    ]);
    product.tags = new Collection(product, [createTag(product, '상의', 1), createTag(product, '티셔츠', 0)]);

    return product;
};

const createItem = (id: bigint, sequence: number, totalPrice: string): ItemEntity => {
    return Object.assign(new ItemEntity(), {
        id,
        sku: `sku-${id}`,
        name: `item-${id}`,
        totalPrice,
        isTaxFree: false,
        sequence,
    });
};

interface CreateOptionInput {
    readonly id: bigint;
    readonly code: string;
    readonly name: string;
    readonly sequence: number;
    readonly values: readonly ProductOptionValueEntity[];
}

const createOption = ({ id, code, name, sequence, values }: CreateOptionInput): ProductOptionEntity => {
    const option = Object.assign(new ProductOptionEntity(), { id, code, name, sequence, isRequired: true });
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

const createSelection = (
    item: ItemEntity,
    option: ProductOptionEntity,
    value: ProductOptionValueEntity
): ItemOptionValueEntity => {
    return Object.assign(new ItemOptionValueEntity(), { item, option, value });
};

interface CreateCategoryInput {
    readonly product: ProductEntity;
    readonly id: bigint;
    readonly name: string;
    readonly slug: string;
    readonly sequence: number;
}

const createCategory = ({ product, id, name, slug, sequence }: CreateCategoryInput): ProductCategoryEntity => {
    const category = Object.assign(new CategoryEntity(), { id, name, slug });
    return Object.assign(new ProductCategoryEntity(), { product, category, sequence });
};

const createTag = (product: ProductEntity, value: string, sequence: number): ProductTagEntity => {
    return Object.assign(new ProductTagEntity(), { product, value, sequence });
};
