import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AssistErrorBoundary } from './AssistErrorBoundary';

afterEach(() => vi.restoreAllMocks());

it('replaces a failed render with a reload action without exposing error details', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  function BrokenChat(): never {
    throw new Error('Internal response details');
  }
  render(
    <AssistErrorBoundary>
      <BrokenChat />
    </AssistErrorBoundary>,
  );
  expect(screen.getByRole('alert')).toHaveTextContent('AI 辅助页面无法显示，请重新加载。');
  expect(screen.getByRole('button', { name: '重新加载' })).toBeVisible();
  expect(screen.queryByText('Internal response details')).not.toBeInTheDocument();
});
