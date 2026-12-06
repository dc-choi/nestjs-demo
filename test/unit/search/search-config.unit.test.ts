import { ConfigService } from '@nestjs/config';

import { describe, expect, it } from 'vitest';
import { OpenSearchConfig } from '~/infra/opensearch/opensearch.config.js';

describe('검색 config', () => {
    it('비활성이면 안전한 로컬 기본값으로 아무 일도 하지 않는다', () => {
        const config = new OpenSearchConfig(createConfigService({ OPENSEARCH_ENABLED: false }));
        expect(config.enabled).toBe(false);
        expect(config.nodeUrl.href).toBe('http://127.0.0.1:9200/');
    });

    it('활성이면 endpoint를 요구한다', () => {
        expect(
            () =>
                new OpenSearchConfig(
                    createConfigService({
                        OPENSEARCH_ENABLED: true,
                    })
                )
        ).toThrow('OPENSEARCH_NODE_URL is required');
    });

    it('alias와 요청 timeout의 런타임 기본값을 직접 정한다', () => {
        // env Joi schema는 기본값을 두지 않으므로 앱과 CLI의 기본값은 이 값이다.
        const config = new OpenSearchConfig(
            createConfigService({
                OPENSEARCH_ENABLED: true,
                OPENSEARCH_NODE_URL: 'http://127.0.0.1:9200',
            })
        );
        expect(config.enabled).toBe(true);
        expect(config.readAlias).toBe('catalog-products-read');
        expect(config.writeAlias).toBe('catalog-products-write');
        expect(config.requestTimeoutMs).toBe(5_000);
    });

    it('read와 write에 같은 alias를 쓰면 거부한다', () => {
        expect(
            () =>
                new OpenSearchConfig(
                    createConfigService({
                        OPENSEARCH_ENABLED: true,
                        OPENSEARCH_NODE_URL: 'http://127.0.0.1:9200',
                        OPENSEARCH_READ_ALIAS: 'catalog-products',
                        OPENSEARCH_WRITE_ALIAS: 'catalog-products',
                    })
                )
        ).toThrow('read and write aliases must be different');
    });
});

const createConfigService = (values: Record<string, unknown>): ConfigService => {
    // Explicit nulls prevent ConfigService from falling back to the shell environment.
    return new ConfigService({
        OPENSEARCH_ENABLED: null,
        OPENSEARCH_NODE_URL: null,
        OPENSEARCH_READ_ALIAS: null,
        OPENSEARCH_WRITE_ALIAS: null,
        OPENSEARCH_REQUEST_TIMEOUT_MS: null,
        ...values,
    });
};
