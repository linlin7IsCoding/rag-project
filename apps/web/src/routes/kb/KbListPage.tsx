import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError, kbApi, type KnowledgeBaseInput } from '@/lib/api';
import type { KnowledgeBase } from '@/lib/types';

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function KbFormDialog({
  open,
  onOpenChange,
  initial,
  pending,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: KnowledgeBase | null;
  pending: boolean;
  onSubmit: (input: KnowledgeBaseInput) => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit({ name: name.trim(), description: description.trim() });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{initial ? '编辑知识库' : '新建知识库'}</DialogTitle>
          <DialogDescription>知识库用于组织一组相关的文档。</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={handleSubmit}>
          <div className="space-y-2">
            <Label htmlFor="kb-name">名称</Label>
            <Input
              id="kb-name"
              required
              maxLength={100}
              placeholder="例如：产品文档"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="kb-description">描述（可选）</Label>
            <Input
              id="kb-description"
              maxLength={500}
              placeholder="简短说明这个知识库的内容"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={pending || name.trim().length === 0}>
              {pending && <Loader2 className="size-4 animate-spin" />}
              {initial ? '保存' : '创建'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default function KbListPage() {
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<KnowledgeBase | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<KnowledgeBase | null>(null);

  const kbsQuery = useQuery({ queryKey: ['knowledge-bases'], queryFn: kbApi.list });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['knowledge-bases'] });

  const createMutation = useMutation({
    mutationFn: kbApi.create,
    onSuccess: (kb) => {
      toast.success(`已创建知识库「${kb.name}」`);
      setCreateOpen(false);
      void invalidate();
    },
    onError: (error) => toast.error(errorMessage(error, '创建知识库失败')),
  });

  const updateMutation = useMutation({
    mutationFn: ({
      kbId,
      input,
    }: {
      kbId: string;
      input: Partial<{ name: string; description: string | null }>;
    }) => kbApi.update(kbId, input),
    onSuccess: (kb) => {
      toast.success(`已更新知识库「${kb.name}」`);
      setEditTarget(null);
      void invalidate();
    },
    onError: (error) => toast.error(errorMessage(error, '更新知识库失败')),
  });

  const deleteMutation = useMutation({
    mutationFn: kbApi.remove,
    onSuccess: () => {
      toast.success('知识库已删除');
      setDeleteTarget(null);
      void invalidate();
    },
    onError: (error) => toast.error(errorMessage(error, '删除知识库失败')),
  });

  const kbs = kbsQuery.data ?? [];

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">知识库</h1>
          <p className="mt-1 text-sm text-muted-foreground">创建知识库并上传 PDF / DOCX 文档</p>
        </div>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus className="size-4" />
          新建知识库
        </Button>
      </div>

      {kbsQuery.isPending && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-40 w-full rounded-xl" />
          ))}
        </div>
      )}

      {kbsQuery.isError && (
        <Card>
          <CardContent className="py-8 text-center text-sm text-destructive">
            {errorMessage(kbsQuery.error, '加载知识库失败')}
            <Button
              variant="link"
              size="sm"
              className="ml-2"
              onClick={() => void kbsQuery.refetch()}
            >
              重试
            </Button>
          </CardContent>
        </Card>
      )}

      {kbsQuery.isSuccess && kbs.length === 0 && (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
            <BookOpen className="size-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">还没有知识库，先创建一个吧</p>
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="size-4" />
              新建知识库
            </Button>
          </CardContent>
        </Card>
      )}

      {kbs.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {kbs.map((kb) => (
            <Card key={kb.id} className="flex flex-col">
              <CardHeader>
                <div className="flex items-start justify-between gap-2">
                  <CardTitle className="text-base text-balance">{kb.name}</CardTitle>
                  <Badge variant="secondary" className="shrink-0">
                    已就绪 {kb.readyDocumentCount}/{kb.documentCount}
                  </Badge>
                </div>
                <CardDescription className="line-clamp-2 min-h-10">
                  {kb.description || '暂无描述'}
                </CardDescription>
              </CardHeader>
              <CardContent className="mt-auto flex items-center gap-2">
                <Button asChild size="sm" className="flex-1">
                  <Link to={`/kb/${kb.id}`}>进入</Link>
                </Button>
                <Button
                  variant="outline"
                  size="icon-sm"
                  aria-label={`重命名 ${kb.name}`}
                  onClick={() => setEditTarget(kb)}
                >
                  <Pencil className="size-3.5" />
                </Button>
                <Button
                  variant="outline"
                  size="icon-sm"
                  aria-label={`删除 ${kb.name}`}
                  onClick={() => setDeleteTarget(kb)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {createOpen && (
        <KbFormDialog
          key="create"
          open={createOpen}
          onOpenChange={setCreateOpen}
          initial={null}
          pending={createMutation.isPending}
          onSubmit={(input) =>
            createMutation.mutate({
              name: input.name,
              description: input.description || undefined,
            })
          }
        />
      )}

      {editTarget && (
        <KbFormDialog
          key={editTarget.id}
          open
          onOpenChange={(open) => !open && setEditTarget(null)}
          initial={editTarget}
          pending={updateMutation.isPending}
          onSubmit={(input) =>
            updateMutation.mutate({
              kbId: editTarget.id,
              input: { name: input.name, description: input.description || null },
            })
          }
        />
      )}

      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除知识库「{deleteTarget?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              将同时删除其中的 {deleteTarget?.documentCount ?? 0} 篇文档、全部切片与原文件，此操作不可恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteMutation.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (deleteTarget) deleteMutation.mutate(deleteTarget.id);
              }}
            >
              {deleteMutation.isPending ? '删除中…' : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
