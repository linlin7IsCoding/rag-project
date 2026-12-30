import type { DynamicToolUIPart, UIMessage } from 'ai';
import { ChevronDownIcon } from 'lucide-react';
import { Children, Fragment, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import type { Components } from 'streamdown';
import {
  InlineCitation,
  InlineCitationCard,
  InlineCitationCardBody,
  InlineCitationSource,
} from '@/components/ai-elements/inline-citation';
import { Message, MessageContent, MessageResponse } from '@/components/ai-elements/message';
import { Sources, SourcesContent, SourcesTrigger } from '@/components/ai-elements/sources';
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from '@/components/ai-elements/tool';
import BrandMark from '@/components/brand-mark';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { HoverCardTrigger } from '@/components/ui/hover-card';
import { Spinner } from '@/components/ui/spinner';
import {
  countToolHits,
  extractCitations,
  extractToolInfo,
  extractToolQuery,
  formatCitationLocation,
  type ToolPartInfo,
} from '@/lib/chat';
import type { Citation } from '@/lib/types';

function InlineCitationBadge({ citation }: { citation: Citation }) {
  const location = formatCitationLocation(citation);
  return (
    <InlineCitation>
      <InlineCitationCard>
        <HoverCardTrigger asChild>
          <button
            type="button"
            aria-label={`引用 ${citation.rank}：《${citation.documentName}》`}
            className="mx-0.5 inline-flex h-[18px] min-w-[18px] cursor-default items-center justify-center rounded-md bg-brand-soft px-1 align-baseline text-[10.5px] font-medium text-brand-strong transition-colors hover:bg-[#eedfd4]"
          >
            [{citation.rank}]
          </button>
        </HoverCardTrigger>
        <InlineCitationCardBody>
          <div className="p-4">
            <InlineCitationSource
              title={`《${citation.documentName}》`}
              url={location || undefined}
              description={citation.snippet}
            />
          </div>
        </InlineCitationCardBody>
      </InlineCitationCard>
    </InlineCitation>
  );
}

function renderWithCitations(
  children: ReactNode,
  citationByRank: Map<number, Citation>,
): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child !== 'string' || !child.includes('[')) return child;
    return child.split(/(\[\d+\])/g).map((piece, index) => {
      const match = /^\[(\d+)\]$/.exec(piece);
      if (match) {
        const citation = citationByRank.get(Number(match[1]));
        if (citation) return <InlineCitationBadge key={index} citation={citation} />;
      }
      return piece ? <Fragment key={index}>{piece}</Fragment> : null;
    });
  });
}

type NodeProps = { node?: unknown };

function ToolPartView({ tool }: { tool: ToolPartInfo }) {
  const query = extractToolQuery(tool.input);
  const hits = countToolHits(tool.output);
  const running = tool.state === 'input-streaming' || tool.state === 'input-available';

  let title = '正在检索知识库…';
  if (tool.toolName === 'read_code_file') {
    if (running) title = query ? `正在读取代码文件：${query}` : '正在读取代码文件…';
    else if (tool.state === 'output-available') title = `已读取代码文件${query ? `：${query}` : ''}`;
    else if (tool.state === 'output-error') title = `读取代码文件失败${query ? `：${query}` : ''}`;
  } else if (tool.toolName === 'find_code_references') {
    if (running) title = query ? `正在查找符号引用：${query}` : '正在查找符号引用…';
    else if (tool.state === 'output-available') title = `已查找符号引用${query ? `：${query}` : ''}`;
    else if (tool.state === 'output-error') title = `查找符号引用失败${query ? `：${query}` : ''}`;
  } else if (running) {
    title = query ? `正在检索知识库：${query}` : '正在检索知识库…';
  } else if (tool.state === 'output-available') {
    title = `已检索知识库${query ? `：${query}` : ''}（命中 ${hits} 条）`;
  } else if (tool.state === 'output-error') {
    title = `知识库检索失败${query ? `：${query}` : ''}`;
  }

  return (
    <Tool defaultOpen={false} className="mb-0 w-full rounded-xl border-hairline bg-white/60">
      <ToolHeader
        type="dynamic-tool"
        state={tool.state as DynamicToolUIPart['state']}
        toolName={tool.toolName}
        title={title}
        className="px-3 py-2.5"
      />
      <ToolContent className="px-3 pt-0 pb-3 text-xs">
        {tool.input !== undefined && <ToolInput input={tool.input} />}
        <ToolOutput output={tool.output} errorText={tool.errorText} />
      </ToolContent>
    </Tool>
  );
}

export default function ChatMessage({
  message,
  isStreaming,
}: {
  message: UIMessage;
  isStreaming: boolean;
}) {
  const citations = extractCitations(message);
  const citationByRank = useMemo(
    () => new Map(citations.map((citation) => [citation.rank, citation])),
    [citations],
  );
  const [activeCitation, setActiveCitation] = useState<Citation | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const components = useMemo<Components>(() => {
    const render = (children: ReactNode) => renderWithCitations(children, citationByRank);
    const Paragraph = ({ node: _node, children, ...props }: ComponentProps<'p'> & NodeProps) => (
      <p {...props}>{render(children)}</p>
    );
    const ListItem = ({ node: _node, children, ...props }: ComponentProps<'li'> & NodeProps) => (
      <li {...props}>{render(children)}</li>
    );
    return { p: Paragraph, li: ListItem } as Components;
  }, [citationByRank]);

  const hasContent = message.parts.some((part) => {
    if (part.type === 'text') return ((part as { text?: string }).text ?? '').length > 0;
    return extractToolInfo(part) !== null;
  });

  const openCitation = (citation: Citation) => {
    setActiveCitation(citation);
    setDialogOpen(true);
  };

  return (
    <Message from={message.role}>
      {message.role === 'assistant' && <BrandMark className="size-4 shrink-0 text-brand" />}
      <MessageContent>
        {message.parts.map((part, index) => {
          if (part.type === 'text') {
            const text = (part as { text?: string }).text ?? '';
            if (!text) return null;
            return (
              <MessageResponse
                key={`text-${index}-${citations.length}`}
                className="h-auto w-full"
                components={components}
              >
                {text}
              </MessageResponse>
            );
          }
          const tool = extractToolInfo(part);
          if (tool) return <ToolPartView key={`tool-${index}`} tool={tool} />;
          return null;
        })}
        {message.role === 'assistant' && isStreaming && (
          <div className="flex items-center gap-1.5 text-xs text-ink-faint">
            <Spinner className="size-3.5 text-brand" />
            {hasContent ? '正在生成…' : '正在思考…'}
          </div>
        )}
      </MessageContent>

      {message.role === 'assistant' && citations.length > 0 && (
        <Sources className="mb-0 mt-1">
          <SourcesTrigger
            count={citations.length}
            className="group/trigger inline-flex items-center gap-1.5 rounded-full border border-hairline bg-white/70 px-2.5 py-1 text-xs font-medium text-ink-soft transition-colors hover:bg-white hover:text-ink"
          >
            <span className="inline-flex items-center gap-1.5 font-medium">
              引用了 {citations.length} 个来源
              <ChevronDownIcon className="size-3.5 transition-transform group-data-[state=open]/trigger:rotate-180" />
            </span>
          </SourcesTrigger>
          <SourcesContent className="mt-2.5 grid w-full gap-2 sm:grid-cols-2">
            {citations.map((citation) => {
              const location = formatCitationLocation(citation);
              return (
                <button
                  key={citation.rank}
                  type="button"
                  onClick={() => openCitation(citation)}
                  className="flex w-full items-start gap-2 rounded-xl border border-hairline bg-white/70 p-2.5 text-left text-xs transition-colors hover:border-black/10 hover:bg-white"
                >
                  <Badge className="shrink-0 rounded-md bg-brand-soft px-1.5 text-[11px] font-medium text-brand-strong hover:bg-brand-soft">
                    [{citation.rank}]
                  </Badge>
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-ink">
                      《{citation.documentName}》{location && ` · ${location}`}
                    </span>
                    <span className="mt-0.5 line-clamp-2 text-ink-soft">{citation.snippet}</span>
                  </span>
                </button>
              );
            })}
          </SourcesContent>
        </Sources>
      )}

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-w-lg">
          {activeCitation && (
            <>
              <DialogHeader>
                <DialogTitle>引用 [{activeCitation.rank}]</DialogTitle>
                <DialogDescription>
                  《{activeCitation.documentName}》
                  {formatCitationLocation(activeCitation) &&
                    ` · ${formatCitationLocation(activeCitation)}`}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-3">
                <blockquote className="max-h-80 overflow-y-auto rounded-md border-l-2 bg-muted/50 p-3 text-sm leading-relaxed whitespace-pre-wrap">
                  {activeCitation.snippet}
                </blockquote>
                <p className="text-xs text-muted-foreground">
                  相关度得分：{activeCitation.score.toFixed(4)}
                </p>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Message>
  );
}
