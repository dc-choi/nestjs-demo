import { UseGuards } from '@nestjs/common';
import { Args, Mutation, Resolver } from '@nestjs/graphql';

import { InventoryService } from '~/api/inventory/application/inventory.service.js';
import { AdjustInventoryInput } from '~/api/inventory/presentation/adjust-inventory.input.js';
import { InventoryAdjustmentPayload } from '~/api/inventory/presentation/inventory-adjustment.payload.js';
import { InventoryTransitionPayload } from '~/api/inventory/presentation/inventory-transition.payload.js';
import {
    toInventoryAdjustmentPayload,
    toInventoryTransitionPayload,
} from '~/api/inventory/presentation/inventory.mapper.js';
import { RestoreInventoryReservationInput } from '~/api/inventory/presentation/restore-inventory-reservation.input.js';
import { parseGraphqlId } from '~/global/graphql/graphql-id.parser.js';
import { Jwt } from '~/global/jwt/decorator/jwt.decorator.js';
import { AdminGuard } from '~/global/jwt/guard/admin.guard.js';
import { SellerGuard } from '~/global/jwt/guard/seller.guard.js';
import type { JwtPayload } from '~/global/jwt/payload/jwt.payload.js';

@Resolver()
export class InventoryResolver {
    constructor(private readonly inventoryService: InventoryService) {}

    @Mutation(() => InventoryAdjustmentPayload)
    @UseGuards(SellerGuard)
    async adjustInventory(
        @Jwt() jwtPayload: JwtPayload,
        @Args('input') input: AdjustInventoryInput
    ): Promise<InventoryAdjustmentPayload> {
        const movement = await this.inventoryService.adjust(jwtPayload, {
            ...input,
            itemId: parseGraphqlId(input.itemId, '품목 ID'),
        });
        return toInventoryAdjustmentPayload(movement);
    }

    @Mutation(() => InventoryTransitionPayload)
    @UseGuards(AdminGuard)
    async releaseInventoryReservation(
        @Jwt() jwtPayload: JwtPayload,
        @Args('input') input: RestoreInventoryReservationInput
    ): Promise<InventoryTransitionPayload> {
        const result = await this.inventoryService.release(jwtPayload, {
            reservationId: parseGraphqlId(input.reservationId, '재고 예약 ID'),
            idempotencyKey: input.idempotencyKey,
        });
        return toInventoryTransitionPayload(result);
    }
}
