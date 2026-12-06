import { PlaceOrderCommand } from '~/api/order/application/place-order.command.js';
import { PlaceOrderInput } from '~/api/order/presentation/place-order.input.js';
import { parseGraphqlId } from '~/global/graphql/graphql-id.parser.js';

export const toPlaceOrderCommand = (input: PlaceOrderInput): PlaceOrderCommand => {
    return {
        idempotencyKey: input.idempotencyKey,
        items: input.items.map(({ itemId, quantity }) => ({
            itemId: parseGraphqlId(itemId, '상품 ID'),
            quantity,
        })),
    };
};
