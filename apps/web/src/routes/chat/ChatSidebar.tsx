import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookOpen,
  FlaskConical,
  History,
  LogOut,
  Menu,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { NavLink, useNavigate } from 'react-router';
import { toast } from 'sonner';
import BrandMark from '@/components/brand-mark';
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
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError, conversationsApi } from '@/lib/api';
import type { ConversationSummary } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useAuthStore } from '@/stores/auth';

function formatUpdatedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

function groupConversations(
  conversations: ConversationSummary[],
): Array<{ label: string; items: ConversationSummary[] }> {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const DAY = 24 * 60 * 60 * 1000;
  const buckets: Array<{ label: string; min: number; max: number; items: ConversationSummary[] }> = [
    { label: '今天', min: startOfToday, max: Infinity, items: [] },
    { label: '昨天', min: startOfToday - DAY, max: startOfToday, items: [] },
    { label: '最近 7 天', min: startOfToday - 7 * DAY, max: startOfToday - DAY, items: [] },
    { label: '更早', min: -Infinity, max: startOfToday - 7 * DAY, items: [] },
  ];
  for (const conversation of conversations) {
    const time = new Date(conversation.updatedAt).getTime();
    const bucket =
      buckets.find((candidate) => time >= candidate.min && time < candidate.max) ??
      buckets[3]!;
    bucket.items.push(conversation);
  }
  return buckets.filter((bucket) => bucket.items.length > 0);
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError || error instanceof Error ? error.message : fallback;
}

export interface ChatSidebarProps {
  activeId: string | null;
  onSelect: (conversationId: string) => void;
  onNew: () => void;
  onActiveDeleted: () => void;
}

const sideNavClass = ({ isActive }: { isActive: boolean }) =>
  cn(
    'flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] transition-colors',
    isActive
      ? 'bg-canvas-active font-medium text-ink'
      : 'text-ink-soft hover:bg-canvas-hover hover:text-ink',
  );

export default function ChatSidebar({
  activeId,
  onSelect,
  onNew,
  onActiveDeleted,
}: ChatSidebarProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const [renameTarget, setRenameTarget] = useState<ConversationSummary | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<ConversationSummary | null>(null);

  const conversationsQuery = useQuery({
    queryKey: ['conversations'],
    queryFn: conversationsApi.list,
  });
  const conversations = conversationsQuery.data ?? [];
  const groups = groupConversations(conversations);

  const renameMutation = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      conversationsApi.rename(id, title),
    onSuccess: (updated) => {
      setRenameTarget(null);
      toast.success('会话已重命名');
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['conversation', updated.id] });
    },
    onError: (error) => toast.error(errorMessage(error, '重命名失败，请稍后重试')),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => conversationsApi.remove(id),
    onSuccess: (_data, id) => {
      setDeleteTarget(null);
      toast.success('会话已删除');
      const cleanup = () => {
        queryClient.removeQueries({ queryKey: ['conversation', id] });
        void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      };
      if (id === activeId) {
        onActiveDeleted();
        // Let the route change disable the detail query before pruning it, so it
        // does not refetch the deleted conversation and surface a 404.
        window.setTimeout(cleanup, 0);
      } else {
        cleanup();
      }
    },
    onError: (error) => toast.error(errorMessage(error, '删除失败，请稍后重试')),
  });

  const openRename = (conversation: ConversationSummary) => {
    setRenameTitle(conversation.title);
    setRenameTarget(conversation);
  };

  const handleRenameSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!renameTarget) return;
    const title = renameTitle.trim();
    if (!title) {
      toast.error('会话标题不能为空');
      return;
    }
    if (title.length > 100) {
      toast.error('会话标题最多 100 字');
      return;
    }
    renameMutation.mutate({ id: renameTarget.id, title });
  };

  const handleLogout = () => {
    logout();
    navigate('/login', { replace: true });
  };

  return (
    <aside className="hidden h-full w-[260px] shrink-0 flex-col bg-canvas-soft md:flex">
      <div className="flex h-14 shrink-0 items-center gap-2 px-4">
        <BrandMark className="size-[18px] text-brand" />
        <span className="text-[15px] font-semibold tracking-tight text-ink">RAG 知识库</span>
      </div>

      <div className="px-2.5 pt-1">
        <button
          type="button"
          onClick={onNew}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-ink transition-colors hover:bg-canvas-hover"
        >
          <MessageSquarePlus className="size-4 text-ink-soft" />
          新建对话
        </button>
      </div>

      <div className="mt-3 flex min-h-0 flex-1 flex-col">
        <div className="px-4 pb-1 text-[11px] font-medium tracking-wide text-ink-faint">
          最近对话
        </div>
        <div className="chat-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {conversationsQuery.isPending ? (
            <div className="space-y-2 px-1.5 py-2">
              {[0, 1, 2].map((index) => (
                <Skeleton key={index} className="h-8 w-full rounded-lg bg-canvas-hover" />
              ))}
            </div>
          ) : conversationsQuery.isError ? (
            <div className="space-y-2 p-2 text-xs text-ink-soft">
              <p>加载会话失败</p>
              <Button
                size="sm"
                variant="outline"
                className="h-7 border-hairline bg-white/60"
                onClick={() => void conversationsQuery.refetch()}
              >
                重试
              </Button>
            </div>
          ) : groups.length === 0 ? (
            <p className="px-2.5 py-2 text-xs leading-relaxed text-ink-faint">
              还没有历史对话，发送第一条问题后会自动保存到这里。
            </p>
          ) : (
            groups.map((group) => (
              <div key={group.label}>
                <div className="px-2.5 pt-3 pb-1 text-[11px] text-ink-faint">{group.label}</div>
                <ul className="space-y-0.5">
                  {group.items.map((conversation) => {
                    const active = conversation.id === activeId;
                    return (
                      <li
                        key={conversation.id}
                        className={cn(
                          'group relative flex items-center rounded-lg transition-colors',
                          active ? 'bg-canvas-active' : 'hover:bg-canvas-hover',
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => onSelect(conversation.id)}
                          title={`${conversation.title} · ${formatUpdatedAt(conversation.updatedAt)}`}
                          className={cn(
                            'min-w-0 flex-1 truncate px-2.5 py-2 text-left text-[13px]',
                            active ? 'font-medium text-ink' : 'text-ink/85',
                          )}
                        >
                          {conversation.title}
                        </button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label="会话操作"
                              className="mr-1 size-6 shrink-0 rounded-md text-ink-faint opacity-0 hover:bg-black/5 hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100"
                            >
                              <MoreHorizontal className="size-3.5" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="rounded-xl">
                            <DropdownMenuItem onSelect={() => openRename(conversation)}>
                              <Pencil />
                              重命名
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={() => setDeleteTarget(conversation)}
                            >
                              <Trash2 />
                              删除
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="shrink-0 border-t border-black/[0.06] p-2">
        <NavLink to="/kb" className={sideNavClass}>
          <BookOpen className="size-4" />
          知识库
        </NavLink>
        <NavLink to="/retrieval" className={sideNavClass}>
          <FlaskConical className="size-4" />
          检索调试
        </NavLink>
        {user?.role === 'admin' && (
          <NavLink to="/admin/users" className={sideNavClass}>
            <ShieldCheck className="size-4" />
            用户管理
          </NavLink>
        )}
        <div className="mt-1 flex items-center gap-2 rounded-lg px-2.5 py-2">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-brand text-xs font-semibold text-white">
            {(user?.name ?? '?').slice(0, 1).toUpperCase()}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium text-ink">{user?.name ?? ''}</div>
            <div className="text-[11px] text-ink-faint">
              {user?.role === 'admin' ? '管理员' : '成员'}
            </div>
          </div>
          <button
            type="button"
            aria-label="退出登录"
            title="退出登录"
            onClick={handleLogout}
            className="rounded-md p-1.5 text-ink-faint transition-colors hover:bg-canvas-hover hover:text-ink"
          >
            <LogOut className="size-4" />
          </button>
        </div>
      </div>

      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null);
        }}
      >
        <DialogContent className="max-w-sm rounded-2xl">
          <form onSubmit={handleRenameSubmit} className="space-y-4">
            <DialogHeader>
              <DialogTitle>重命名会话</DialogTitle>
              <DialogDescription>输入新的会话标题，最多 100 字。</DialogDescription>
            </DialogHeader>
            <Input
              value={renameTitle}
              onChange={(event) => setRenameTitle(event.target.value)}
              maxLength={100}
              autoFocus
              aria-label="会话标题"
              placeholder="会话标题"
            />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setRenameTarget(null)}
              >
                取消
              </Button>
              <Button type="submit" disabled={renameMutation.isPending}>
                {renameMutation.isPending ? '保存中…' : '保存'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent className="rounded-2xl">
          <AlertDialogHeader>
            <AlertDialogTitle>删除会话？</AlertDialogTitle>
            <AlertDialogDescription>
              将删除「{deleteTarget?.title}」及其全部消息和引用快照，删除后无法恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteMutation.isPending}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (deleteTarget) deleteMutation.mutate(deleteTarget.id);
              }}
            >
              {deleteMutation.isPending ? '删除中…' : '删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}

export function MobileHistoryMenu({
  activeId,
  onSelect,
  onNew,
}: {
  activeId: string | null;
  onSelect: (conversationId: string) => void;
  onNew: () => void;
}) {
  const conversationsQuery = useQuery({
    queryKey: ['conversations'],
    queryFn: conversationsApi.list,
  });
  const conversations = conversationsQuery.data ?? [];

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="h-8 gap-1.5 rounded-lg px-2 text-[13px] font-normal text-ink-soft hover:bg-canvas-hover hover:text-ink aria-expanded:bg-canvas-hover md:hidden"
        >
          <History className="size-3.5" />
          历史
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 w-64 overflow-y-auto rounded-xl">
        <DropdownMenuItem onSelect={onNew}>
          <MessageSquarePlus />
          新建对话
        </DropdownMenuItem>
        {conversations.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuLabel className="text-xs text-ink-faint">最近对话</DropdownMenuLabel>
        {conversations.map((conversation) => (
          <DropdownMenuItem
            key={conversation.id}
            onSelect={() => onSelect(conversation.id)}
            className={cn('flex-col items-start gap-0', conversation.id === activeId && 'bg-accent')}
          >
            <span className="max-w-full truncate text-sm">{conversation.title}</span>
            <span className="text-[11px] text-muted-foreground">
              {formatUpdatedAt(conversation.updatedAt)}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function MobileNavMenu() {
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const navigate = useNavigate();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="更多"
          className="size-8 rounded-lg text-ink-soft hover:bg-canvas-hover hover:text-ink aria-expanded:bg-canvas-hover md:hidden"
        >
          <Menu className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44 rounded-xl">
        <DropdownMenuItem onSelect={() => navigate('/kb')}>
          <BookOpen />
          知识库
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => navigate('/retrieval')}>
          <FlaskConical />
          检索调试
        </DropdownMenuItem>
        {user?.role === 'admin' && (
          <DropdownMenuItem onSelect={() => navigate('/admin/users')}>
            <ShieldCheck />
            用户管理
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onSelect={() => {
            logout();
            navigate('/login', { replace: true });
          }}
        >
          <LogOut />
          退出登录
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
