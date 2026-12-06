import {
    BadRequestException,
    Body,
    Controller,
    Headers,
    HttpCode,
    Inject,
    Param,
    Post,
    type RawBodyRequest,
    Req,
    UnauthorizedException,
} from '@nestjs/common';

import { IsEnum, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { Request } from 'express';
import { createHash } from 'node:crypto';
import {
    PAYMENT_WEBHOOK_SIGNATURE_VERIFIER,
    type PaymentWebhookSignatureVerifier,
} from '~/api/payment/application/payment-webhook-signature-verifier.port.js';
import { PaymentWebhookService } from '~/api/payment/application/payment-webhook.service.js';
import { PaymentWebhookOutcome } from '~/api/payment/domain/entity/payment-webhook-outcome.js';

class PaymentWebhookHttpBody {
    @IsOptional()
    @IsString()
    @MaxLength(255)
    providerPaymentId?: string | null;

    @IsEnum(PaymentWebhookOutcome)
    outcome!: PaymentWebhookOutcome;

    @IsOptional()
    @IsString()
    @MaxLength(255)
    providerTransactionId?: string | null;

    @IsOptional()
    @Matches(/^\d+(?:\.\d{1,3})?$/)
    amount?: string | null;

    @IsOptional()
    @IsString()
    @MaxLength(128)
    errorCode?: string | null;

    @IsOptional()
    @IsString()
    @MaxLength(1_000)
    errorMessage?: string | null;
}

@Controller('webhooks/payments')
export class PaymentWebhookController {
    constructor(
        private readonly webhookService: PaymentWebhookService,
        @Inject(PAYMENT_WEBHOOK_SIGNATURE_VERIFIER)
        private readonly signatureVerifier: PaymentWebhookSignatureVerifier
    ) {}

    @Post(':provider')
    @HttpCode(200)
    // eslint-disable-next-line no-restricted-syntax -- Nest 라우트 핸들러의 @Param/@Headers/@Req/@Body 파라미터 데코레이터가 시그니처를 정한다.
    async receive(
        @Param('provider') provider: string,
        @Headers('x-payment-event-id') providerEventId: string | undefined,
        @Headers('x-payment-signature') signature: string | undefined,
        @Req() request: RawBodyRequest<Request>,
        @Body() body: PaymentWebhookHttpBody
    ): Promise<{ eventId: string; status: string }> {
        if (!providerEventId || !signature) {
            throw new BadRequestException('Webhook 이벤트 ID와 서명이 필요합니다.');
        }
        if (provider.trim().length === 0 || provider.length > 64 || providerEventId.length > 255) {
            throw new BadRequestException('Webhook 제공자 또는 이벤트 ID가 올바르지 않습니다.');
        }
        if (!request.rawBody) {
            throw new BadRequestException('Webhook 서명 검증을 위한 raw body가 필요합니다.');
        }
        if (!Object.values(PaymentWebhookOutcome).includes(body.outcome)) {
            throw new BadRequestException('Webhook 처리 결과가 올바르지 않습니다.');
        }

        const verified = await this.signatureVerifier.verify({
            provider,
            providerEventId,
            rawBody: request.rawBody,
            signature,
        });
        if (!verified) throw new UnauthorizedException('Webhook 서명이 올바르지 않습니다.');

        const payloadHash = createHash('sha256').update(request.rawBody).digest('hex');
        const { event } = await this.webhookService.receiveSignedDelivery({
            ...body,
            provider,
            providerEventId,
            payloadHash,
        });
        return { eventId: event.providerEventId, status: event.status };
    }
}
