import { useMutation, useQuery } from '@tanstack/react-query';
import { FileCode2, FileText, Loader2, Search } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { ApiError, kbApi, retrievalApi } from '@/lib/api';
import { formatCitationLocation } from '@/lib/chat';
import type { RetrievalResult } from '@/lib/types';
import KbMultiSelect from '@/routes/chat/KbMultiSelect';

const TOP_K_OPTIONS = [3, 5, 6, 8, 10];

function ResultCard({ rank, result }: { rank: number; result: RetrievalResult }) {
  const isCode = result.sourceType === 'github';
  const location = formatCitationLocation(result);
  const symbolLabel = isCode && result.symbolName
    ? `${result.symbolKind ?? 'symbol'} ${result.symbolName}`
    : null;
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Badge className="shrink-0">#{rank}</Badge>
            {isCode ? (
              <FileCode2 className="size-4 shrink-0 text-muted-foreground" />
            ) : (
              <FileText className="size-4 shrink-0 text-muted-foreground" />
            )}
            <span
              className={`truncate text-sm font-medium ${isCode ? 'font-mono' : ''}`}
              title={result.documentName}
            >
              {result.documentName}
            </span>
            {location && (
              <span className="shrink-0 text-xs text-muted-foreground">· {location}</span>
            )}
            {isCode && result.language && (
              <Badge variant="outline" className="shrink-0 font-mono text-[10px] font-normal">
                {result.language}
              </Badge>
            )}
            {symbolLabel && (
              <Badge variant="outline" className="max-w-48 shrink-0 truncate font-mono text-[10px] font-normal">
                {symbolLabel}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <Badge variant="outline" className="font-normal">
              向量排名 {result.denseRank ?? '—'}
            </Badge>
            <Badge variant="outline" className="font-normal">
              关键词排名 {result.sparseRank ?? '—'}
            </Badge>
            <Badge variant="secondary" className="font-normal">
              RRF {result.rrfScore.toFixed(4)}
            </Badge>
          </div>
        </div>
        <p className="text-sm leading-6 break-words whitespace-pre-wrap text-foreground/90">
          {result.content}
        </p>
      </CardContent>
    </Card>
  );
}

export default function RetrievalPage() {
  const [query, setQuery] = useState('');
  const [selectedKbIds, setSelectedKbIds] = useState<string[]>([]);
  const [topK, setTopK] = useState(6);

  const kbsQuery = useQuery({ queryKey: ['knowledge-bases'], queryFn: kbApi.list });
  const kbs = kbsQuery.data ?? [];

  const searchMutation = useMutation({
    mutationFn: async (input: { query: string; kbIds: string[]; topK: number }) => {
      const startedAt = performance.now();
      const { results } = await retrievalApi.search(input);
      return { results, elapsedMs: Math.round(performance.now() - startedAt), query: input.query };
    },
    onError: (error) => {
      toast.error(error instanceof ApiError ? error.message : '检索失败，请稍后重试');
    },
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) {
      toast.error('请输入查询内容');
      return;
    }
    if (selectedKbIds.length === 0) {
      toast.error('请至少选择一个知识库');
      return;
    }
    searchMutation.mutate({ query: trimmed, kbIds: selectedKbIds, topK });
  };

  const data = searchMutation.data;
  const errorMessage =
    searchMutation.error instanceof ApiError
      ? searchMutation.error.message
      : searchMutation.error?.message;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">检索调试</h1>
        <p className="mt-0.5 text-sm text-muted-foreground">
          输入查询，查看混合检索（向量 + 关键词 + RRF 融合）命中的切片与三路排名
        </p>
      </div>

      <Card>
        <CardContent className="p-4">
          <form onSubmit={handleSubmit} className="space-y-3">
            <Textarea
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="输入要调试的查询语句，例如：现场前台小程序如何创建任务？"
              className="min-h-[72px] resize-none"
              maxLength={2000}
              aria-label="查询语句"
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <div className="flex flex-wrap items-center gap-2">
              <KbMultiSelect
                kbs={kbs}
                selectedIds={selectedKbIds}
                onChange={setSelectedKbIds}
                loading={kbsQuery.isPending}
              />
              <Select value={String(topK)} onValueChange={(value) => setTopK(Number(value))}>
                <SelectTrigger className="w-[108px]" aria-label="返回数量">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TOP_K_OPTIONS.map((value) => (
                    <SelectItem key={value} value={String(value)}>
                      Top {value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className="hidden text-xs text-muted-foreground sm:inline">
                ⌘/Ctrl + Enter 快速提交
              </span>
              <Button type="submit" className="ml-auto" disabled={searchMutation.isPending}>
                {searchMutation.isPending ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Search className="size-4" />
                )}
                检索
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {searchMutation.isPending && (
        <div className="space-y-3" aria-label="正在检索">
          {[0, 1, 2].map((index) => (
            <Card key={index} className="gap-0 py-0">
              <CardContent className="space-y-3 p-4">
                <Skeleton className="h-5 w-1/2" />
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-4/5" />
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {searchMutation.isError && !searchMutation.isPending && (
        <Card className="border-destructive/30 bg-destructive/5">
          <CardContent className="flex items-center justify-between gap-3 p-4 text-sm text-destructive">
            <span>检索失败：{errorMessage ?? '请稍后重试'}</span>
            <Button
              size="sm"
              variant="outline"
              className="border-destructive/30 text-destructive"
              onClick={() => {
                const variables = searchMutation.variables;
                if (variables) searchMutation.mutate(variables);
              }}
            >
              重试
            </Button>
          </CardContent>
        </Card>
      )}

      {searchMutation.isSuccess && data && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="text-muted-foreground">
              共命中{' '}
              <span className="font-medium text-foreground">{data.results.length}</span> 条切片 ·
              用时 {data.elapsedMs} ms
            </span>
            <span className="max-w-[60%] truncate text-xs text-muted-foreground" title={data.query}>
              查询：{data.query}
            </span>
          </div>
          {data.results.length === 0 ? (
            <Card className="border-dashed">
              <CardContent className="p-8 text-center text-sm text-muted-foreground">
                未命中任何切片，请确认所选知识库包含已就绪的文档
              </CardContent>
            </Card>
          ) : (
            <ol className="space-y-3">
              {data.results.map((result, index) => (
                <li key={result.chunkId}>
                  <ResultCard rank={index + 1} result={result} />
                </li>
              ))}
            </ol>
          )}
        </div>
      )}

      {!searchMutation.isPending && !searchMutation.isSuccess && !searchMutation.isError && (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-2 p-10 text-center text-sm text-muted-foreground">
            <Search className="size-8 opacity-40" />
            <p>输入查询并选择知识库后点击「检索」，即可查看命中切片与三路排名。</p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
