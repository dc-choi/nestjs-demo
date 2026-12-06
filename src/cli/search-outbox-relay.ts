import { NestFactory } from '@nestjs/core';

import { SearchOutboxRelay } from '~/api/search/application/search-outbox.relay.js';
import { SearchMaintenanceAppModule } from '~/search-maintenance-app.module.js';

const main = async (): Promise<void> => {
    const app = await NestFactory.createApplicationContext(SearchMaintenanceAppModule, { logger: ['error', 'warn'] });
    try {
        const result = await app.get(SearchOutboxRelay).drainUntilEmpty();
        process.stdout.write(`${JSON.stringify(result)}\n`);
        if (result.failed > 0) process.exitCode = 1;
    } finally {
        await app.close();
    }
};

void main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown search outbox relay error';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
});
