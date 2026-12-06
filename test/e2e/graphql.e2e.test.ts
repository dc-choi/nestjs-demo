import { describe, expect, it } from 'vitest';

const endpoint = process.env.GRAPHQL_URL ?? 'http://127.0.0.1:3000/graphql';

interface GraphqlResponse<T> {
    data?: T;
    errors?: Array<{
        extensions?: { code?: string; requestId?: string };
    }>;
}

const sendGraphqlRequest = async <T>(query: string, requestId: string, variables?: Record<string, unknown>) => {
    const response = await fetch(endpoint, {
        method: 'POST',
        signal: AbortSignal.timeout(5_000),
        headers: {
            'content-type': 'application/json',
            'x-request-id': requestId,
        },
        body: JSON.stringify({ query, variables }),
    });

    return {
        response,
        body: (await response.json()) as GraphqlResponse<T>,
    };
};

describe('GraphQL API', () => {
    it('비활성이면 OpenSearch 없이도 검색 health를 노출한다', async () => {
        const response = await fetch(new URL('/health/search', endpoint), {
            signal: AbortSignal.timeout(5_000),
        });

        await expect(response.json()).resolves.toEqual({ enabled: false, reachable: false });
        expect(response.status).toBe(200);
    });

    it('GraphQL 요청을 받아들이고 x-request-id를 전파한다', async () => {
        const requestId = 'graphql-e2e-smoke';
        const { response, body } = await sendGraphqlRequest<{ __typename: 'Query' }>(
            'query GraphqlSmoke { __typename }',
            requestId
        );

        expect(response.status).toBe(200);
        expect(response.headers.get('x-request-id')).toBe(requestId);
        expect(body).toEqual({ data: { __typename: 'Query' } });
    });

    it('bearer token 없는 placeOrder를 거부한다', async () => {
        const requestId = 'graphql-e2e-unauthorized';
        const { response, body } = await sendGraphqlRequest(
            'mutation PlaceOrder($input: PlaceOrderInput!) { placeOrder(input: $input) { order { id } } }',
            requestId,
            { input: { idempotencyKey: 'e2e-unauthorized-order', items: [{ itemId: '1', quantity: 1 }] } }
        );

        expect(response.status).toBe(200);
        expect(body.errors?.[0]?.extensions).toMatchObject({ code: 'UNAUTHORIZED', requestId });
    });

    it('표준 live 상품 graph를 노출하고 없는 ID에는 null을 반환한다', async () => {
        const requestId = 'graphql-e2e-product-schema';
        const { response, body } = await sendGraphqlRequest<{ product: null }>(
            `query Product($id: ID!) {
                product(id: $id) {
                    id
                    slug
                    revision
                    name
                    items {
                        id
                        price { amount currencyCode }
                        selectedOptions { optionCode valueCode }
                    }
                    categories { id slug }
                    tags
                }
            }`,
            requestId,
            { id: '9223372036854775807' }
        );

        expect(response.status).toBe(200);
        expect(response.headers.get('x-request-id')).toBe(requestId);
        expect(body).toEqual({ data: { product: null } });
    });
});
