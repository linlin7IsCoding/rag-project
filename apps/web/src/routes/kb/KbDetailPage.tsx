import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Download,
  FileCode2,
  FileText,
  FolderGit2,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react';
import { useEffect, useRef, useState, type DragEvent } from 'react';
import { Link, useParams } from 'react-router';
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
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ApiError, documentsApi, kbApi } from '@/lib/api';
import type {
  CodeRepositoryStatus,
  DocumentItem,
  DocumentStatus,
  KnowledgeBase,
} from '@/lib/types';

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : dateFormatter.format(date);
}

function isActiveStatus(status: DocumentStatus): boolean {
  return status === 'pending' || status === 'processing';
}

function isRepoActive(status: CodeRepositoryStatus | undefined): boolean {
  return status === 'pending' || status === 'syncing';
}

function RepoStatusBadge({ status }: { status: CodeRepositoryStatus }) {
  if (status === 'ready') return <Badge>已就绪</Badge>;
  if (status === 'failed') return <Badge variant="destructive">同步失败</Badge>;
  if (status === 'syncing') {
    return (
      <Badge variant="outline">
        <Loader2 className="size-3 animate-spin" />
        同步中
      </Badge>
    );
  }
  return <Badge variant="secondary">等待同步</Badge>;
}

function formatRepoLabel(repoUrl: string): string {
  return repoUrl.replace(/^https:\/\//, '');
}

function RepositoryPanel({
  kb,
  syncing,
  onSync,
}: {
  kb: KnowledgeBase;
  syncing: boolean;
  onSync: () => void;
}) {
  const repo = kb.repository;
  if (!repo) return null;
  const active = isRepoActive(repo.status);
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <FolderGit2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <a
                href={repo.repoUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="truncate font-mono text-sm font-medium underline-offset-4 hover:underline"
                title={repo.repoUrl}
              >
                {formatRepoLabel(repo.repoUrl)}
              </a>
              <RepoStatusBadge status={repo.status} />
            </div>
            <p className="text-xs text-muted-foreground">
              分支/提交：<span className="font-mono">{repo.ref ?? '默认分支'}</span>
              {repo.currentCommitSha && (
                <>
                  {' · '}提交{' '}
                  <code className="font-mono" title={repo.currentCommitSha}>
                    {repo.currentCommitSha.slice(0, 7)}
                  </code>
                </>
              )}
              {repo.lastSyncedAt && <> · 最近同步 {formatDate(repo.lastSyncedAt)}</>}
            </p>
            <p className="text-xs text-muted-foreground">
              文件 <span className="font-medium text-foreground tabular-nums">{repo.fileCount}</span>
              {' · '}切片{' '}
              <span className="font-medium text-foreground tabular-nums">{repo.chunkCount}</span>
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={active || syncing}
            onClick={onSync}
          >
            {active || syncing ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <RefreshCw className="size-3.5" />
            )}
            {repo.status === 'failed' ? '重试同步' : '重新同步'}
          </Button>
        </div>
        {repo.status === 'failed' && repo.errorMessage && (
          <p
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs break-words text-destructive"
          >
            {repo.errorMessage}
          </p>
        )}
        {repo.status === 'ready' && repo.fileCount === 0 && (
          <p className="rounded-md border border-hairline bg-canvas-soft px-3 py-2 text-xs text-muted-foreground">
            仓库中没有可索引的代码文件。当前支持 TypeScript、TSX、JavaScript 与 Python，已跳过依赖目录、构建产物与超大文件。
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function StatusBadge({ status }: { status: DocumentStatus }) {
  if (status === 'ready') return <Badge>已就绪</Badge>;
  if (status === 'failed') return <Badge variant="destructive">失败</Badge>;
  if (status === 'processing') {
    return (
      <Badge variant="outline">
        <Loader2 className="size-3 animate-spin" />
        处理中
      </Badge>
    );
  }
  return <Badge variant="secondary">等待处理</Badge>;
}

export default function KbDetailPage() {
  const { kbId = '' } = useParams<{ kbId: string }>();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DocumentItem | null>(null);

  const kbQuery = useQuery({
    queryKey: ['knowledge-bases', kbId],
    queryFn: () => kbApi.get(kbId),
    enabled: kbId.length > 0,
    refetchInterval: (query) => {
      const kb = query.state.data as KnowledgeBase | undefined;
      return isRepoActive(kb?.repository?.status) ? 2000 : false;
    },
  });

  const repoActive = isRepoActive(kbQuery.data?.repository?.status);

  const docsQuery = useQuery({
    queryKey: ['knowledge-bases', kbId, 'documents'],
    queryFn: () => documentsApi.list(kbId),
    enabled: kbId.length > 0,
    refetchInterval: (query) => {
      const docs = query.state.data as DocumentItem[] | undefined;
      return repoActive || docs?.some((doc) => isActiveStatus(doc.status)) ? 2000 : false;
    },
  });

  const docs = docsQuery.data ?? [];
  const activeCount = docs.filter((doc) => isActiveStatus(doc.status)).length;

  useEffect(() => {
    if (activeCount === 0 && !repoActive) {
      void queryClient.invalidateQueries({ queryKey: ['knowledge-bases'] });
    }
  }, [activeCount, repoActive, queryClient]);

  const syncMutation = useMutation({
    mutationFn: () => kbApi.sync(kbId),
    onSuccess: () => {
      toast.success('已提交同步任务，正在后台同步仓库');
      void queryClient.invalidateQueries({ queryKey: ['knowledge-bases', kbId] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge-bases', kbId, 'documents'] });
    },
    onError: (error) => toast.error(errorMessage(error, '提交同步任务失败')),
  });

  const invalidateDocs = () =>
    queryClient.invalidateQueries({ queryKey: ['knowledge-bases', kbId, 'documents'] });

  const uploadMutation = useMutation({
    mutationFn: (file: File) => documentsApi.upload(kbId, file),
    onSuccess: (doc) => {
      toast.success(`已上传「${doc.filename}」，正在后台处理`);
      void invalidateDocs();
      void queryClient.invalidateQueries({ queryKey: ['knowledge-bases'] });
    },
    onError: (error) => toast.error(errorMessage(error, '上传失败')),
  });

  const reprocessMutation = useMutation({
    mutationFn: documentsApi.reprocess,
    onSuccess: (doc) => {
      toast.success(`已重新提交「${doc.filename}」`);
      void invalidateDocs();
    },
    onError: (error) => toast.error(errorMessage(error, '重新处理失败')),
  });

  const deleteMutation = useMutation({
    mutationFn: documentsApi.remove,
    onSuccess: () => {
      toast.success('文档已删除');
      setDeleteTarget(null);
      void invalidateDocs();
      void queryClient.invalidateQueries({ queryKey: ['knowledge-bases'] });
    },
    onError: (error) => toast.error(errorMessage(error, '删除文档失败')),
  });

  const handleFiles = (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.pdf') && !lower.endsWith('.docx')) {
      toast.error('仅支持上传 .pdf 与 .docx 文件');
      return;
    }
    uploadMutation.mutate(file);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    handleFiles(event.dataTransfer.files);
  };

  const handleDownload = async (doc: DocumentItem) => {
    try {
      await documentsApi.download(doc);
    } catch (error) {
      toast.error(errorMessage(error, '下载失败'));
    }
  };

  if (kbQuery.isPending) {
    return (
      <section className="space-y-6">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-32 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </section>
    );
  }

  if (kbQuery.isError || !kbQuery.data) {
    return (
      <section className="space-y-4">
        <Button asChild variant="ghost" size="sm">
          <Link to="/kb">
            <ArrowLeft className="size-4" />
            返回知识库
          </Link>
        </Button>
        <Card>
          <CardContent className="py-10 text-center text-sm text-destructive">
            {errorMessage(kbQuery.error, '加载知识库失败')}
          </CardContent>
        </Card>
      </section>
    );
  }

  const kb = kbQuery.data;
  const uploading = uploadMutation.isPending;
  const isCode = kb.type === 'code';

  return (
    <section className="space-y-6">
      <div className="space-y-2">
        <Button asChild variant="ghost" size="sm" className="-ml-2">
          <Link to="/kb">
            <ArrowLeft className="size-4" />
            返回知识库
          </Link>
        </Button>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight">{kb.name}</h1>
          <Badge variant="outline" className="gap-1">
            {isCode ? <FileCode2 className="size-3" aria-hidden="true" /> : <FileText className="size-3" aria-hidden="true" />}
            {isCode ? '代码' : '文档'}
          </Badge>
          {isCode ? (
            kb.repository && <RepoStatusBadge status={kb.repository.status} />
          ) : (
            <Badge variant="secondary">
              已就绪 {kb.readyDocumentCount}/{kb.documentCount}
            </Badge>
          )}
        </div>
        {kb.description && <p className="text-sm text-muted-foreground">{kb.description}</p>}
      </div>

      {isCode && (
        <RepositoryPanel
          kb={kb}
          syncing={syncMutation.isPending}
          onSync={() => syncMutation.mutate()}
        />
      )}

      {!isCode && (
      <div
        role="button"
        tabIndex={0}
        aria-label="上传文档"
        onClick={() => !uploading && fileInputRef.current?.click()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (!uploading) fileInputRef.current?.click();
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-6 py-10 text-center transition-colors ${
          dragging ? 'border-primary bg-primary/5' : 'border-border hover:border-primary/50'
        } ${uploading ? 'pointer-events-none opacity-60' : ''}`}
      >
        {uploading ? (
          <Loader2 className="size-7 animate-spin text-muted-foreground" />
        ) : (
          <Upload className="size-7 text-muted-foreground" />
        )}
        <p className="text-sm font-medium">
          {uploading ? '正在上传…' : '拖拽文件到这里，或点击选择文件'}
        </p>
        <p className="text-xs text-muted-foreground">支持 PDF 与 DOCX，单个文件最大 50MB</p>
        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          className="hidden"
          onChange={(event) => {
            handleFiles(event.target.files);
            event.target.value = '';
          }}
        />
      </div>
      )}

      {docsQuery.isPending && <Skeleton className="h-48 w-full rounded-xl" />}

      {docsQuery.isError && (
        <Card>
          <CardContent className="py-8 text-center text-sm text-destructive">
            {errorMessage(docsQuery.error, '加载文档失败')}
            <Button
              variant="link"
              size="sm"
              className="ml-2"
              onClick={() => void docsQuery.refetch()}
            >
              重试
            </Button>
          </CardContent>
        </Card>
      )}

      {docsQuery.isSuccess && docs.length === 0 && (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-2 py-10 text-center text-sm text-muted-foreground">
            {isCode ? <FileCode2 className="size-7" /> : <FileText className="size-7" />}
            {isCode
              ? repoActive
                ? '正在同步仓库，完成后会在这里显示代码文件'
                : kb.repository?.status === 'failed'
                  ? '同步失败，请根据上方提示重试同步'
                  : '还没有已索引的代码文件'
              : '还没有文档，上传第一个 PDF 或 DOCX 吧'}
          </CardContent>
        </Card>
      )}

      {docs.length > 0 && (
        <Card className="overflow-hidden py-0">
          <Table>
            <TableCaption className="sr-only">{isCode ? '代码文件列表' : '文档列表'}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead>{isCode ? '文件路径' : '文件名'}</TableHead>
                <TableHead className="w-28">状态</TableHead>
                <TableHead className="w-24 text-right">切片数</TableHead>
                {isCode ? (
                  <>
                    <TableHead className="w-24 text-right">行数</TableHead>
                    <TableHead className="w-24 text-right">大小</TableHead>
                  </>
                ) : (
                  <>
                    <TableHead className="w-24 text-right">大小</TableHead>
                    <TableHead className="w-40">上传时间</TableHead>
                    <TableHead className="w-44 text-right">操作</TableHead>
                  </>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {docs.map((doc) => {
                const active = isActiveStatus(doc.status);
                return (
                  <TableRow key={doc.id}>
                    <TableCell className="max-w-0">
                      <div className="flex items-center gap-2">
                        {isCode ? (
                          <FileCode2 className="size-4 shrink-0 text-muted-foreground" />
                        ) : (
                          <FileText className="size-4 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate font-medium" title={doc.filename}>
                          {doc.filename}
                        </span>
                      </div>
                      {doc.status === 'failed' && doc.errorMessage && (
                        <p className="mt-1 pl-6 text-xs break-words text-destructive">
                          {doc.errorMessage}
                        </p>
                      )}
                    </TableCell>
                    <TableCell>
                      <StatusBadge status={doc.status} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {doc.status === 'ready' ? doc.chunkCount : '—'}
                    </TableCell>
                    {isCode ? (
                      <>
                        <TableCell className="text-right tabular-nums text-muted-foreground">
                          {doc.lineCount ?? '—'}
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-muted-foreground">
                          {formatBytes(doc.sizeBytes)}
                        </TableCell>
                      </>
                    ) : (
                      <>
                        <TableCell className="text-right tabular-nums text-muted-foreground">
                          {formatBytes(doc.sizeBytes)}
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {formatDate(doc.createdAt)}
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={doc.status === 'failed' ? '重试' : '重新处理'}
                              title={doc.status === 'failed' ? '重试' : '重新处理'}
                              disabled={active || reprocessMutation.isPending}
                              onClick={() => reprocessMutation.mutate(doc.id)}
                            >
                              {doc.status === 'failed' ? (
                                <RotateCcw className="size-3.5" />
                              ) : (
                                <RefreshCw className="size-3.5" />
                              )}
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label="下载原文件"
                              title="下载原文件"
                              onClick={() => void handleDownload(doc)}
                            >
                              <Download className="size-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label="删除文档"
                              title="删除文档"
                              onClick={() => setDeleteTarget(doc)}
                            >
                              <Trash2 className="size-3.5" />
                            </Button>
                          </div>
                        </TableCell>
                      </>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      )}

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除文档「{deleteTarget?.filename}」？</AlertDialogTitle>
            <AlertDialogDescription>
              将同时删除该文档的全部切片与原文件，此操作不可恢复。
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
