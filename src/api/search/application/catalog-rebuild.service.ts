import { Injectable } from '@nestjs/common';

import { createCatalogIndexName } from '../infrastructure/catalog-index.definition.js';
import { CatalogAliasTargets, CatalogIndexManager } from '../infrastructure/catalog-index.manager.js';
import { CatalogProjectionReader } from '../infrastructure/catalog-projection.reader.js';
import { CatalogMaintenanceService } from './catalog-maintenance.service.js';
import { SearchReconciliationService } from './search-reconciliation.service.js';

import { CatalogAnalyzer } from '~/api/search/domain/catalog-analyzer.js';
import { projectCatalogProduct } from '~/api/search/domain/catalog-projector.js';
import { ProductSearchDocument, isIndexedDocumentCurrent } from '~/api/search/domain/product-search.document.js';
import { OpenSearchConfig } from '~/infra/opensearch/opensearch.config.js';

export interface CatalogRebuildOptions {
    readonly buildId?: string;
    readonly batchSize?: number;
    readonly analyzer?: CatalogAnalyzer;
    readonly activate?: boolean;
    readonly evaluationAlias?: string;
    readonly resumeMaintenance?: boolean;
}

interface BuildIndexParams {
    readonly indexName: string;
    readonly batchSize: number;
    readonly analyzer: CatalogAnalyzer;
    readonly evaluationAlias: string | null;
    readonly activation?: { readonly aliases: CatalogAliasTargets; readonly assertOwnership: () => Promise<void> };
}

export interface CatalogRebuildResult {
    indexName: string;
    indexedDocuments: number;
    analyzer: CatalogAnalyzer;
    activated: boolean;
    evaluationAlias: string | null;
}

@Injectable()
export class CatalogRebuildService {
    constructor(
        private readonly config: OpenSearchConfig,
        private readonly reader: CatalogProjectionReader,
        private readonly indexManager: CatalogIndexManager,
        private readonly maintenance: CatalogMaintenanceService,
        private readonly reconciliation: SearchReconciliationService
    ) {}

    async rebuild(options: CatalogRebuildOptions = {}): Promise<CatalogRebuildResult> {
        if (!this.config.enabled) throw new Error('OpenSearch must be enabled before rebuilding the search index');

        const analyzer = options.analyzer ?? CatalogAnalyzer.STANDARD;
        const activate = options.activate ?? true;
        const evaluationAlias = options.evaluationAlias ?? null;
        if (evaluationAlias && !/^[a-z0-9][a-z0-9_-]{0,254}$/.test(evaluationAlias)) {
            throw new Error('Search evaluation alias has an invalid format');
        }
        if (evaluationAlias === this.config.readAlias || evaluationAlias === this.config.writeAlias) {
            throw new Error('An evaluation index cannot replace a catalog read or write alias');
        }
        if (activate && evaluationAlias) {
            throw new Error('An evaluation alias can only be assigned with activate=false');
        }
        const indexName = createCatalogIndexName(options.buildId ?? createBuildId(), analyzer);
        const batchSize = options.batchSize ?? 100;
        if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) {
            throw new Error('Search rebuild batch size must be between 1 and 500');
        }

        if (options.resumeMaintenance && !activate) throw new Error('Only an active rebuild can resume maintenance');
        if (!activate) return this.buildIndex({ indexName, batchSize, analyzer, evaluationAlias });
        return this.maintenance.rebuild(async (assertOwnership) => {
            const aliases = await this.indexManager.getActiveAliasTargets();
            await assertOwnership();
            return this.buildIndex({
                indexName,
                batchSize,
                analyzer,
                evaluationAlias,
                activation: { aliases, assertOwnership },
            });
        }, options.resumeMaintenance);
    }

    private async buildIndex({
        indexName,
        batchSize,
        analyzer,
        evaluationAlias,
        activation,
    }: BuildIndexParams): Promise<CatalogRebuildResult> {
        await this.indexManager.createIndex(indexName, analyzer);
        let cursor: bigint | null = null;
        let indexedDocuments = 0;
        let sample: ProductSearchDocument | null = null;

        while (true) {
            await activation?.assertOwnership();
            const batch = await this.reader.fetchSearchableBatch(cursor, batchSize);
            if (batch.sources.length === 0) break;
            const documents = batch.sources.map((source) => {
                const document = projectCatalogProduct(source);
                if (!document) throw new Error(`Searchable product ${source.id} projected to a deletion`);
                return document;
            });

            await this.indexManager.bulkIndex(indexName, documents);
            sample ??= documents[0] ?? null;
            indexedDocuments += documents.length;
            if (batch.nextCursor === null || batch.nextCursor === cursor) {
                throw new Error('Catalog projection reader did not advance its cursor');
            }
            cursor = batch.nextCursor;
        }

        await this.indexManager.refresh(indexName);
        const [indexCount, databaseCount] = await Promise.all([
            this.indexManager.count(indexName),
            this.reader.countSearchableProducts(),
        ]);
        if (indexCount !== indexedDocuments || databaseCount !== indexedDocuments) {
            throw new Error(
                `Search rebuild count mismatch: indexed=${indexedDocuments}, OpenSearch=${indexCount}, MySQL=${databaseCount}`
            );
        }

        if (sample) await this.verifySample(indexName, sample);
        await this.indexManager.verifyQueryable(indexName);
        if (activation) {
            const verified = await this.reconciliation.reconcile({ batchSize, maxSamples: 10 }, indexName);
            if (verified.differenceCount !== 0) throw new Error('Candidate index does not match the current catalog');
            await activation.assertOwnership();
            await this.indexManager.cutOverAliases(indexName, activation.aliases);
        } else if (evaluationAlias) await this.indexManager.replaceReadAlias(indexName, evaluationAlias);
        return { indexName, indexedDocuments, analyzer, activated: activation !== undefined, evaluationAlias };
    }

    private async verifySample(indexName: string, expected: ProductSearchDocument): Promise<void> {
        const actual = await this.indexManager.getDocument(indexName, expected.productId);
        if (!actual || !isIndexedDocumentCurrent(actual, expected)) {
            throw new Error(`Search rebuild sample validation failed for product ${expected.productId}`);
        }
    }
}

const createBuildId = (): string => {
    return new Date()
        .toISOString()
        .replace(/[-:.TZ]/g, '')
        .toLowerCase();
};
