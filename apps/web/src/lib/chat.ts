import type { UIMessage } from 'ai';
import type { Citation, ConversationMessage } from './types';

export interface ToolPartInfo {
  toolName: string;
  state: string;
  input: unknown;
  output: unknown;
  errorText: string | undefined;
}

export function extractCitations(message: UIMessage): Citation[] {
  for (let i = message.parts.length - 1; i >= 0; i -= 1) {
    const part = message.parts[i] as { type?: string; data?: unknown } | undefined;
    if (part?.type === 'data-citations') {
      const data = part.data as { citations?: Citation[] } | undefined;
      if (Array.isArray(data?.citations)) return data.citations;
    }
  }
  return [];
}

export function extractToolInfo(part: unknown): ToolPartInfo | null {
  if (!part || typeof part !== 'object') return null;
  const candidate = part as Record<string, unknown>;
  const type = candidate.type;
  if (typeof type !== 'string') return null;

  let toolName: string | null = null;
  if (type === 'dynamic-tool') {
    toolName = typeof candidate.toolName === 'string' ? candidate.toolName : 'tool';
  } else if (type.startsWith('tool-')) {
    toolName = type.slice('tool-'.length);
  }
  if (!toolName) return null;

  return {
    toolName,
    state: typeof candidate.state === 'string' ? candidate.state : '',
    input: candidate.input,
    output: candidate.output,
    errorText: typeof candidate.errorText === 'string' ? candidate.errorText : undefined,
  };
}

export function extractToolQuery(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const record = input as Record<string, unknown>;
  if (typeof record.query === 'string') return record.query;
  if (typeof record.path === 'string') {
    const start = typeof record.startLine === 'number' ? record.startLine : null;
    const end = typeof record.endLine === 'number' ? record.endLine : null;
    if (start !== null && end !== null && end !== start) return `${record.path}:${start}-${end}`;
    if (start !== null) return `${record.path}:${start}`;
    return record.path;
  }
  if (typeof record.symbol === 'string') return record.symbol;
  return null;
}

export function countToolHits(output: unknown): number {
  if (typeof output !== 'string') return 0;
  const matches = output.match(/^\[\d+\] 来源：/gm);
  return matches ? matches.length : 0;
}

export function formatLineRange(
  startLine: number | null | undefined,
  endLine: number | null | undefined,
): string | null {
  if (typeof startLine !== 'number') return null;
  if (typeof endLine === 'number' && endLine !== startLine) return `第 ${startLine}-${endLine} 行`;
  return `第 ${startLine} 行`;
}

export function formatCitationLocation(
  citation: Pick<Citation, 'page' | 'headingPath' | 'startLine' | 'endLine'>,
): string {
  const parts: string[] = [];
  if (typeof citation.page === 'number') parts.push(`第 ${citation.page} 页`);
  const lines = formatLineRange(citation.startLine, citation.endLine);
  if (lines) parts.push(lines);
  if (citation.headingPath) parts.push(citation.headingPath);
  return parts.join(' / ');
}

export function conversationMessageToUIMessage(message: ConversationMessage): UIMessage {
  const parts: UIMessage['parts'] = [];
  let text = message.content;
  if (message.role === 'assistant' && message.status === 'failed' && !text.trim()) {
    text = `生成失败：${message.errorMessage ?? '请稍后重试'}`;
  }
  if (text.length > 0) {
    parts.push({ type: 'text', text });
  }
  if (message.role === 'assistant' && message.citations.length > 0) {
    parts.push({
      type: 'data-citations',
      id: `${message.id}-citations`,
      data: { citations: message.citations },
    });
  }
  return { id: message.id, role: message.role, parts };
}
