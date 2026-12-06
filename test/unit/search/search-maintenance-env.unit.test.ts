import { MODULE_METADATA } from '@nestjs/common/constants';

import { describe, expect, it } from 'vitest';
import { SearchModule } from '~/api/search/search.module.js';
import { ApplicationModule } from '~/application.module.js';
import { searchMaintenanceEnvValidationSchema } from '~/global/config/env/search-maintenance-env.validation.js';
import { DatabaseModule } from '~/infra/database/database.module.js';
import { SearchMaintenanceAppModule } from '~/search-maintenance-app.module.js';

const databaseEnv = {
    MYSQL_HOST: '127.0.0.1',
    MYSQL_PORT: 3306,
    MYSQL_USER: 'search',
    MYSQL_PASSWORD: 'password',
    MYSQL_DATABASE: 'catalog',
    MYSQL_READ_REPLICA_HOST: '127.0.0.1',
    MYSQL_READ_REPLICA_PORT: 3306,
    MYSQL_READ_REPLICA_USER: 'search',
    MYSQL_READ_REPLICA_PASSWORD: 'password',
    MYSQL_READ_REPLICA_DATABASE: 'catalog',
    ENV: 'test',
};

describe('검색 maintenance 환경', () => {
    it('HTTP 서비스 credential 없이 database와 검색만의 환경을 허용한다', () => {
        const { error, value } = searchMaintenanceEnvValidationSchema.validate({
            ...databaseEnv,
            OPENSEARCH_ENABLED: true,
            OPENSEARCH_NODE_URL: 'http://127.0.0.1:9200',
        });

        expect(error).toBeUndefined();
        expect(value).not.toHaveProperty('SECRET');
        expect(value).not.toHaveProperty('REDIS_URL');
        expect(value).not.toHaveProperty('MAIL_USER');
        expect(value).not.toHaveProperty('OPENSEARCH_CURSOR_SECRET');
    });

    it('OpenSearch가 활성일 때만 검색 credential을 요구한다', () => {
        expect(searchMaintenanceEnvValidationSchema.validate(databaseEnv).error).toBeUndefined();
        expect(
            searchMaintenanceEnvValidationSchema.validate({ ...databaseEnv, OPENSEARCH_ENABLED: true }).error?.message
        ).toContain('OPENSEARCH_NODE_URL');
    });

    it('HTTP application module을 import하지 않고 검색 maintenance를 구성한다', () => {
        const imports = Reflect.getMetadata(MODULE_METADATA.IMPORTS, SearchMaintenanceAppModule) as unknown[];

        expect(imports).toContain(DatabaseModule);
        expect(imports).toContain(SearchModule);
        expect(imports).not.toContain(ApplicationModule);
    });
});
