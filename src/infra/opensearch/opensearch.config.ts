import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const ALIAS_PATTERN = /^[a-z0-9][a-z0-9_-]{0,254}$/;
const DEFAULT_READ_ALIAS = 'catalog-products-read';
const DEFAULT_WRITE_ALIAS = 'catalog-products-write';
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;

/** OpenSearch 연결 설정과 기본값의 유일한 소유자. env Joi schema는 형식만 검사하고 기본값을 두지 않는다. */
@Injectable()
export class OpenSearchConfig {
    readonly enabled: boolean;
    readonly nodeUrl: URL;
    readonly readAlias: string;
    readonly writeAlias: string;
    readonly requestTimeoutMs: number;

    constructor(config: ConfigService) {
        this.enabled = parseBoolean(config.get<unknown>('OPENSEARCH_ENABLED'), false);
        this.nodeUrl = parseNodeUrl(config.get<unknown>('OPENSEARCH_NODE_URL'), this.enabled);
        this.readAlias = parseAlias(config.get<unknown>('OPENSEARCH_READ_ALIAS'), DEFAULT_READ_ALIAS);
        this.writeAlias = parseAlias(config.get<unknown>('OPENSEARCH_WRITE_ALIAS'), DEFAULT_WRITE_ALIAS);
        if (this.enabled && this.readAlias === this.writeAlias) {
            throw new Error('OpenSearch read and write aliases must be different');
        }
        this.requestTimeoutMs = parseTimeout(config.get<unknown>('OPENSEARCH_REQUEST_TIMEOUT_MS'));
    }
}

const parseBoolean = (value: unknown, fallback: boolean): boolean => {
    if (value === undefined || value === null || value === '') return fallback;
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    throw new Error('OPENSEARCH_ENABLED must be true or false');
};

const parseNodeUrl = (value: unknown, required: boolean): URL => {
    if (typeof value !== 'string' || value.trim() === '') {
        if (required) throw new Error('OPENSEARCH_NODE_URL is required when OpenSearch is enabled');
        return new URL('http://127.0.0.1:9200');
    }

    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('OPENSEARCH_NODE_URL must be an HTTP(S) origin without credentials, query, or fragment');
    }
    if (url.pathname !== '/' && url.pathname !== '') throw new Error('OPENSEARCH_NODE_URL must not include a path');
    return url;
};

const parseAlias = (value: unknown, fallback: string): string => {
    if (typeof value !== 'string' || value.trim() === '') return fallback;

    const alias = value.trim();
    if (!ALIAS_PATTERN.test(alias)) throw new Error(`Invalid OpenSearch alias: ${alias}`);
    return alias;
};

const parseTimeout = (value: unknown): number => {
    if (value === undefined || value === null || value === '') return DEFAULT_REQUEST_TIMEOUT_MS;
    const timeout = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(timeout) || timeout < 100 || timeout > 30_000) {
        throw new Error('OPENSEARCH_REQUEST_TIMEOUT_MS must be an integer between 100 and 30000');
    }
    return timeout;
};
