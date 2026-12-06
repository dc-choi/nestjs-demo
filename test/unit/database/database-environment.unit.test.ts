import { describe, expect, it } from 'vitest';
import { readMikroOrmEnvironment } from '~/infra/database/database-environment.js';

const environment = {
    ENV: 'test',
    MYSQL_HOST: 'writer',
    MYSQL_PORT: '3306',
    MYSQL_USER: 'writer-user',
    MYSQL_PASSWORD: 'writer-password',
    MYSQL_DATABASE: 'database',
    MYSQL_READ_REPLICA_HOST: 'replica',
    MYSQL_READ_REPLICA_PORT: '3307',
    MYSQL_READ_REPLICA_USER: 'replica-user',
    MYSQL_READ_REPLICA_PASSWORD: 'replica-password',
    MYSQL_READ_REPLICA_DATABASE: 'database',
};

describe('데이터베이스 환경 변수', () => {
    it('기본 연결과 읽기 복제본의 포트를 숫자로 해석한다', () => {
        expect(readMikroOrmEnvironment(environment)).toMatchObject({
            MYSQL_HOST: 'writer',
            MYSQL_PORT: 3306,
            MYSQL_READ_REPLICA_HOST: 'replica',
            MYSQL_READ_REPLICA_PORT: 3307,
        });
    });

    it.each([
        ['값이 비어 있으면', { ...environment, MYSQL_HOST: '' }, 'MYSQL_HOST'],
        ['포트가 유효하지 않으면', { ...environment, MYSQL_PORT: '0' }, 'MYSQL_PORT'],
        ['포트가 범위를 벗어나면', { ...environment, MYSQL_PORT: '65536' }, 'MYSQL_PORT'],
    ])('%s 거부한다', (_case, source, expectedKey) => {
        expect(() => readMikroOrmEnvironment(source)).toThrow(expectedKey);
    });
});
