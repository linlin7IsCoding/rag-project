import { ChevronDown, Database } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { KnowledgeBase } from '@/lib/types';

export default function KbMultiSelect({
  kbs,
  selectedIds,
  onChange,
  loading,
}: {
  kbs: KnowledgeBase[];
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  loading: boolean;
}) {
  const selectedSet = new Set(selectedIds);
  const readyTotal = kbs
    .filter((kb) => selectedSet.has(kb.id))
    .reduce((sum, kb) => sum + kb.readyDocumentCount, 0);

  const toggle = (id: string, checked: boolean) => {
    onChange(checked ? [...selectedIds, id] : selectedIds.filter((item) => item !== id));
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label="选择知识库"
          className="h-8 gap-1.5 rounded-full px-2.5 text-[13px] font-normal text-ink-soft hover:bg-canvas-soft hover:text-ink aria-expanded:bg-canvas-soft aria-expanded:text-ink"
        >
          <Database className="size-3.5" />
          {selectedIds.length > 0
            ? `已选 ${selectedIds.length} 个知识库 · ${readyTotal} 项就绪`
            : '选择知识库'}
          <ChevronDown className="size-3.5 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72 rounded-xl">
        <DropdownMenuLabel>选择要检索的知识库</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {loading && (
          <div className="px-2 py-1.5 text-xs text-muted-foreground">加载中…</div>
        )}
        {!loading && kbs.length === 0 && (
          <div className="px-2 py-1.5 text-xs text-muted-foreground">
            还没有知识库，请先到「知识库」页面创建文档知识库或连接 GitHub 代码仓库
          </div>
        )}
        {kbs.map((kb) => (
          <DropdownMenuCheckboxItem
            key={kb.id}
            checked={selectedSet.has(kb.id)}
            onCheckedChange={(checked) => toggle(kb.id, checked === true)}
            onSelect={(event) => event.preventDefault()}
          >
            <span className="flex flex-1 items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate">{kb.name}</span>
                {kb.type === 'code' && (
                  <span className="shrink-0 rounded bg-canvas-soft px-1 py-0.5 text-[10px] leading-none text-ink-soft">
                    代码
                  </span>
                )}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {kb.readyDocumentCount}/{kb.documentCount} {kb.type === 'code' ? '文件' : '就绪'}
              </span>
            </span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
