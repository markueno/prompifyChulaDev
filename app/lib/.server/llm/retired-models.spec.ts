import { describe, expect, it } from 'vitest';
import { extractPropertiesFromMessage } from './utils';

const message = (model: string) => ({
  role: 'user' as const,
  content: `[Model: ${model}]\n\n[Provider: Deepseek]\n\nbuild a CRM`,
});

describe('retired models', () => {
  it('runs a message that still names V4 Pro (old chats, saved choices) on Flash', () => {
    expect(extractPropertiesFromMessage(message('deepseek-v4-pro')).model).toBe('deepseek-v4-flash');
  });

  it('leaves other models alone', () => {
    expect(extractPropertiesFromMessage(message('deepseek-v4-flash')).model).toBe('deepseek-v4-flash');
    expect(extractPropertiesFromMessage(message('claude-sonnet-5-5')).model).toBe('claude-sonnet-5-5');
  });
});
