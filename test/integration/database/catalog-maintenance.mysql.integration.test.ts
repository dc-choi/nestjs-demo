import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy';
import { MikroORM } from '@mikro-orm/mysql';

import { readMySqlIntegrationConnection, seedCatalogMaintenance } from './mysql-integration.config.js';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ProductCommandService } from '~/api/catalog/application/product-command.service.js';
import { MemberRole } from '~/api/member/domain/entity/member-role.js';
import { CatalogMaintenanceError } from '~/api/search/application/catalog-maintenance.error.js';
import { CatalogMaintenanceService } from '~/api/search/application/catalog-maintenance.service.js';
import { catalogSearchWriteEffects } from '~/api/search/application/catalog-search-write-effects.js';
import { CatalogMaintenanceEntity } from '~/api/search/domain/entity/catalog-maintenance.entity.js';
import { databaseEntities } from '~/infra/database/entities.js';

const describeMySql = process.env.MYSQL_INTEGRATION === '1' ? describe : describe.skip;

describeMySql('카탈로그 maintenance MySQL 동시성', () => {
    let orm: MikroORM;
    let maintenance: CatalogMaintenanceService;

    beforeAll(async () => {
        orm = await MikroORM.init({
            entities: [...databaseEntities],
            metadataProvider: ReflectMetadataProvider,
            ...readMySqlIntegrationConnection(),
            ensureDatabase: false,
            forceUtcTimezone: true,
            pool: { min: 0, max: 5 },
        });
        maintenance = new CatalogMaintenanceService(orm);
    });

    beforeEach(async () => seedCatalogMaintenance(orm.em.fork()));
    afterAll(async () => {
        if (orm) {
            await seedCatalogMaintenance(orm.em.fork());
            await orm.close(true);
        }
    });

    it('실패한 rebuild는 서비스 인스턴스를 넘어 닫힌 채로 두고 명시적으로 재개한다', async () => {
        await expect(
            maintenance.rebuild(async () => {
                throw new Error('bulk unavailable');
            })
        ).rejects.toThrow('did not release maintenance');
        const otherServer = new CatalogMaintenanceService(orm);
        await expect(otherServer.withProjection(async () => undefined)).rejects.toBeInstanceOf(CatalogMaintenanceError);
        await expect(otherServer.rebuild(async () => undefined)).rejects.toThrow('already active');
        await expect(otherServer.rebuild(async () => 'recovered', true)).resolves.toBe('recovered');
        await expect(otherServer.withProjection(async () => 'open')).resolves.toBe('open');
        expect(await orm.em.fork().findOneOrFail(CatalogMaintenanceEntity, 1)).toMatchObject({
            ownerToken: null,
            startedAt: null,
        });
    });

    it('허용된 projection이 실행 중이면 cutover를 시작하지 않는다', async () => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const projection = maintenance.withProjection(async () => {
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        try {
            await expect(maintenance.rebuild(async () => undefined)).rejects.toThrow();
        } finally {
            release.resolve();
            await projection;
        }
        await expect(maintenance.rebuild(async () => 'cutover')).resolves.toBe('cutover');
    });

    it('cutover 중에는 카탈로그 writer, projector, 동시 재개를 막는다', async () => {
        await maintenance.rebuild(async () => {
            const commands = new ProductCommandService(orm.em.fork(), catalogSearchWriteEffects);
            await expect(
                commands.create({ memberId: 1n, role: MemberRole.SELLER }, { slug: 'blocked-product', name: 'Blocked' })
            ).rejects.toBeInstanceOf(CatalogMaintenanceError);
            await expect(maintenance.withProjection(async () => undefined)).rejects.toBeInstanceOf(
                CatalogMaintenanceError
            );
            await expect(maintenance.rebuild(async () => undefined, true)).rejects.toThrow();
        });
        await expect(maintenance.withProjection(async () => 'open')).resolves.toBe('open');
    });
});
