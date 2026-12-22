import { toTitleCaseWords } from '@/core/auth/titleCaseWords';

describe('toTitleCaseWords', () => {
  it('capitalizes the first letter of each word', () => {
    expect(toTitleCaseWords('Just new Test')).toBe('Just New Test');
    expect(toTitleCaseWords('  treelWays   travels ')).toBe('TreelWays Travels');
    expect(toTitleCaseWords('')).toBe('');
  });
});
