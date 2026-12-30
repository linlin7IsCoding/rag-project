import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, FileCode2, FolderGit2, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError, kbApi, type KnowledgeBaseInput } from '@/lib/api';
import type { KnowledgeBase, KnowledgeBaseType } from '@/lib/types';

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const REF_PATTERN = /^[A-Za-z0-9._/-]+$/;

function validateRepoUrl(raw: string): string | null {
  const input = raw.trim();
  if (!input) return '请填写 GitHub 仓库地址';
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return 'GitHub 仓库地址格式不正确';
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') {
    return '仅支持 https://github.com 的仓库地址';
  }
  if (url.port || url.username || url.password || url.search || url.hash) {
    return 'GitHub 仓库地址格式不正确';
  }
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length !== 2) return '请填写仓库根地址，例如 https://github.com/owner/repo';
  const owner = segments[0]!;
  const rawName = segments[1]!;
  const name = rawName.toLowerCase().endsWith('.git') ? rawName.slice(0, -4) : rawName;
  if (
    !NAME_PATTERN.test(owner) ||
    !NAME_PATTERN.test(name) ||
    owner === '.' ||
    owner === '..' ||
    name === '.' ||
    name === '..'
  ) {
    return 'GitHub 仓库地址格式不正确';
  }
  return null;
}

function validateRepoRef(raw: string): string | null {
  const input = raw.trim();
  if (!input) return null;
  if (input.length > 200) return '分支或提交名称过长';
  if (input.startsWith('-') || input.includes('..') || !REF_PATTERN.test(input)) {
    return '分支或提交名称不合法';
  }
  return null;
}

function repoStatusLabel(kb: KnowledgeBase): string {
  const repo = kb.repository;
  if (kb.type !== 'code' || !repo) return `已就绪 ${kb.readyDocumentCount}/${kb.documentCount}`;
  if (repo.status === 'ready') return `已同步 ${repo.fileCount} 个文件`;
  if (repo.status === 'failed') return '同步失败';
  if (repo.status === 'syncing') return '同步中…';
  return '等待同步';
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
  const [type, setType] = useState<KnowledgeBaseType>(initial?.type ?? 'document');
  const [repoUrl, setRepoUrl] = useState('');
  const [ref, setRef] = useState('');

  const isEdit = initial !== null;
  const isCode = type === 'code';
  const repoUrlError = !isEdit && isCode && repoUrl.trim().length > 0 ? validateRepoUrl(repoUrl) : null;
  const refError = !isEdit && isCode ? validateRepoRef(ref) : null;
  const codeInvalid = !isEdit && isCode && (validateRepoUrl(repoUrl) !== null || refError !== null);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isEdit && isCode && codeInvalid) return;
    const trimmedRepoUrl = repoUrl.trim();
    const trimmedRef = ref.trim();
    onSubmit({
      name: name.trim(),
      description: description.trim(),
      type: isEdit ? undefined : type,
      code:
        !isEdit && isCode
          ? { repoUrl: trimmedRepoUrl, ref: trimmedRef || undefined }
          : undefined,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{initial ? '编辑知识库' : '新建知识库'}</DialogTitle>
          <DialogDescription>
            {isCode
              ? '代码知识库会从 GitHub 仓库拉取代码，按符号切分并建立索引。'
              : isEdit
                ? '修改知识库的名称与描述。'
                : '文档知识库用于组织一组相关的 PDF / DOCX 文档。'}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={handleSubmit}>
          {!isEdit && (
            <div className="space-y-2">
              <Label htmlFor="kb-type">类型</Label>
              <Select value={type} onValueChange={(value) => setType(value as KnowledgeBaseType)}>
                <SelectTrigger id="kb-type" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="document">文档知识库（PDF / DOCX）</SelectItem>
                  <SelectItem value="code">代码知识库（GitHub 仓库）</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
          {isCode && !isEdit && (
            <>
              <div className="space-y-2">
                <Label htmlFor="kb-repo-url">GitHub 仓库地址</Label>
                <Input
                  id="kb-repo-url"
                  required
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  placeholder="https://github.com/owner/repo"
                  value={repoUrl}
                  aria-invalid={repoUrlError !== null}
                  onChange={(e) => setRepoUrl(e.target.value)}
                />
                {repoUrlError && (
                  <p role="alert" className="text-xs text-destructive">
                    {repoUrlError}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="kb-repo-ref">分支或提交（可选）</Label>
                <Input
                  id="kb-repo-ref"
                  autoComplete="off"
                  placeholder="留空则使用仓库默认分支，例如 main"
                  value={ref}
                  aria-invalid={refError !== null}
                  onChange={(e) => setRef(e.target.value)}
                />
                {refError && (
                  <p role="alert" className="text-xs text-destructive">
                    {refError}
                  </p>
                )}
              </div>
            </>
          )}
          <div className="space-y-2">
            <Label htmlFor="kb-name">名称</Label>
            <Input
              id="kb-name"
              required
              maxLength={100}
              placeholder={isCode ? '例如：后端服务代码' : '例如：产品文档'}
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
            <Button type="submit" disabled={pending || name.trim().length === 0 || codeInvalid}>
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

  const kbsQuery = useQuery({
    queryKey: ['knowledge-bases'],
    queryFn: kbApi.list,
    refetchInterval: (query) => {
      const kbs = query.state.data as KnowledgeBase[] | undefined;
      return kbs?.some(
        (kb) => kb.repository?.status === 'pending' || kb.repository?.status === 'syncing',
      )
        ? 2000
        : false;
    },
  });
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
          <p className="mt-1 text-sm text-muted-foreground">
            创建文档知识库上传 PDF / DOCX，或连接 GitHub 仓库建立代码知识库
          </p>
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
                  <CardTitle className="flex min-w-0 items-center gap-1.5 text-base text-balance">
                    {kb.type === 'code' ? (
                      <FileCode2 className="size-4 shrink-0 text-brand" aria-hidden="true" />
                    ) : null}
                    <span className="truncate">{kb.name}</span>
                  </CardTitle>
                  <Badge
                    variant={
                      kb.type === 'code' && kb.repository?.status === 'failed'
                        ? 'destructive'
                        : 'secondary'
                    }
                    className="shrink-0"
                  >
                    {repoStatusLabel(kb)}
                  </Badge>
                </div>
                <CardDescription className="min-h-10 space-y-1">
                  {kb.type === 'code' && kb.repository && (
                    <span className="flex items-center gap-1.5 font-mono text-xs">
                      <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate" title={kb.repository.repoUrl}>
                        {kb.repository.repoUrl.replace(/^https:\/\//, '')}
                      </span>
                    </span>
                  )}
                  <span className="line-clamp-2 block">
                    {kb.description || (kb.type === 'code' ? 'GitHub 代码仓库' : '暂无描述')}
                  </span>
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
              type: input.type,
              code: input.code,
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
              {deleteTarget?.type === 'code'
                ? `将同时删除该仓库的 ${deleteTarget.documentCount} 个代码文件索引与全部切片，此操作不可恢复，不会影响 GitHub 上的仓库。`
                : `将同时删除其中的 ${deleteTarget?.documentCount ?? 0} 篇文档、全部切片与原文件，此操作不可恢复。`}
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
