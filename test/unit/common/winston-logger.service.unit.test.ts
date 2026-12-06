import { Writable } from 'node:stream';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createLogger, format, transports } from 'winston';
import { WinstonLoggerService } from '~/global/logger/winston-logger.service.js';

describe('WinstonLoggerService', () => {
    it('구조화된 메시지와 Nest context를 메타데이터로 유지한다', () => {
        const { logger, readEntries } = createCapturingLogger();

        logger.log({ type: 'DOMAIN EVENT', aggregateId: 'product-1' }, 'Catalog');

        expect(readEntries()).toEqual([
            {
                level: 'info',
                message: '',
                type: 'DOMAIN EVENT',
                aggregateId: 'product-1',
                context: 'Catalog',
            },
        ]);
    });

    it('에러 stack과 context 인자를 유지한다', () => {
        const { logger, readEntries } = createCapturingLogger();

        logger.error('request failed', 'Error: request failed\n    at resolver.ts:1:1', 'GraphQL');

        expect(readEntries()).toEqual([
            {
                level: 'error',
                message: 'request failed',
                context: 'GraphQL',
                stack: ['Error: request failed\n    at resolver.ts:1:1'],
            },
        ]);
    });

    it('Nest context가 없어도 에러 stack을 인식한다', () => {
        const { logger, readEntries } = createCapturingLogger();

        logger.error('request failed', 'Error: request failed\n    at resolver.ts:1:1');

        expect(readEntries()).toEqual([
            {
                level: 'error',
                message: 'request failed',
                stack: ['Error: request failed\n    at resolver.ts:1:1'],
            },
        ]);
    });

    it('Nest fatal 로그는 선택 문자열을 에러 stack으로 취급하지 않고 변환한다', () => {
        const { logger, readEntries } = createCapturingLogger();

        logger.fatal('startup failed', 'detail', 'Bootstrap');

        expect(readEntries()).toEqual([
            {
                level: 'error',
                message: 'startup failed',
                context: 'Bootstrap',
                nestLevel: 'fatal',
                optionalParams: ['detail'],
            },
        ]);
    });
});

const createCapturingLogger = () => {
    let output = '';
    const stream = new Writable({
        write(chunk, _encoding, callback) {
            output += chunk.toString();
            callback();
        },
    });
    const sink = createLogger({
        format: format.json(),
        transports: [new transports.Stream({ stream })],
    });
    onTestFinished(() => {
        sink.close();
        stream.end();
    });

    return {
        logger: new WinstonLoggerService(sink),
        readEntries: () =>
            output
                .trim()
                .split('\n')
                .map((entry) => JSON.parse(entry)),
    };
};
