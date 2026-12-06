import { describe, expect, it } from 'vitest';
import { ndcgAtK, recallAtK } from '~/api/search/application/search-relevance-evaluation.service.js';

describe('검색 관련도 지표', () => {
    it('고정 k의 순위 품질과 recall을 계산한다', () => {
        const judgments = { a: 3, b: 2, c: 1 };
        expect(ndcgAtK(['a', 'b', 'c'], judgments, 10)).toBe(1);
        expect(ndcgAtK(['c', 'b', 'a'], judgments, 10)).toBeLessThan(1);
        expect(recallAtK(['a', 'x'], judgments, 10)).toBeCloseTo(1 / 3);
    });

    it('일치 항목이 없는 빈 결과는 정답으로 취급한다', () => {
        expect(ndcgAtK([], {}, 10)).toBe(1);
        expect(recallAtK([], {}, 10)).toBe(1);
        expect(ndcgAtK(['unexpected'], {}, 10)).toBe(0);
    });
});
