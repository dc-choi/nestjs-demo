import { NestFactory } from '@nestjs/core';

import { CatalogRebuildService } from '~/api/search/application/catalog-rebuild.service.js';
import { CatalogAnalyzer } from '~/api/search/domain/catalog-analyzer.js';
import { SearchMaintenanceAppModule } from '~/search-maintenance-app.module.js';

const main = async (): Promise<void> => {
    const options = parseArguments(process.argv.slice(2));
    const app = await NestFactory.createApplicationContext(SearchMaintenanceAppModule, {
        logger: ['error', 'warn', 'log'],
    });
    try {
        const result = await app.get(CatalogRebuildService).rebuild(options);
        process.stdout.write(`${JSON.stringify(result)}\n`);
    } finally {
        await app.close();
    }
};

const parseArguments = (
    values: readonly string[]
): {
    buildId?: string;
    batchSize?: number;
    analyzer?: CatalogAnalyzer;
    activate?: boolean;
    evaluationAlias?: string;
    resumeMaintenance?: boolean;
} => {
    const options: {
        buildId?: string;
        batchSize?: number;
        analyzer?: CatalogAnalyzer;
        activate?: boolean;
        evaluationAlias?: string;
        resumeMaintenance?: boolean;
    } = {};
    for (let index = 0; index < values.length; ) {
        const key = values[index];
        if (key === '--resume-maintenance') {
            options.resumeMaintenance = true;
            index += 1;
            continue;
        }
        if (key === '--no-activate') {
            options.activate = false;
            index += 1;
            continue;
        }
        const value = values[index + 1];
        if (!value) throw usageError();
        if (key === '--build-id') options.buildId = value;
        else if (key === '--batch-size') options.batchSize = Number(value);
        else if (key === '--analyzer' && (value === CatalogAnalyzer.STANDARD || value === CatalogAnalyzer.NORI))
            options.analyzer = value;
        else if (key === '--evaluation-alias') options.evaluationAlias = value;
        else throw usageError();
        index += 2;
    }
    return options;
};

const usageError = (): Error => {
    return new Error(
        'Usage: search-rebuild [--build-id <id>] [--batch-size <1..500>] [--analyzer standard|nori] [--no-activate] [--evaluation-alias <alias>] [--resume-maintenance]'
    );
};

void main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown search rebuild error';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
});
