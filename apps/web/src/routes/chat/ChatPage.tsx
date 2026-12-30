import { useChat } from '@ai-sdk/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DefaultChatTransport, type UIMessage } from 'ai';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from '@/components/ai-elements/conversation';
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from '@/components/ai-elements/prompt-input';
import BrandMark from '@/components/brand-mark';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { ApiError, conversationsApi, kbApi } from '@/lib/api';
import { conversationMessageToUIMessage } from '@/lib/chat';
import { useAuthStore } from '@/stores/auth';
import ChatMessage from './ChatMessage';
import ChatSidebar, { MobileHistoryMenu, MobileNavMenu } from './ChatSidebar';
import KbMultiSelect from './KbMultiSelect';

export default function ChatPage() {
  const params = useParams();
  const routeConversationId = params.conversationId ?? null;
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [selectedKbIds, setSelectedKbIds] = useState<string[]>([]);
  const selectedKbIdsRef = useRef(selectedKbIds);
  const conversationIdRef = useRef<string | null>(routeConversationId);
  const appliedConversationRef = useRef<string | null>(null);
  const handledMissingRef = useRef<string | null>(null);
  const wasBusyRef = useRef(false);

  useEffect(() => {
    selectedKbIdsRef.current = selectedKbIds;
  }, [selectedKbIds]);

  const kbsQuery = useQuery({ queryKey: ['knowledge-bases'], queryFn: kbApi.list });
  const kbs = kbsQuery.data ?? [];

  const conversationsQuery = useQuery({
    queryKey: ['conversations'],
    queryFn: conversationsApi.list,
  });
  const conversations = conversationsQuery.data ?? [];

  const detailQuery = useQuery({
    queryKey: ['conversation', routeConversationId],
    queryFn: () => conversationsApi.get(routeConversationId!),
    enabled: Boolean(routeConversationId),
    retry: (failureCount, error) =>
      !(error instanceof ApiError && error.status === 404) && failureCount < 2,
  });

  const authFetch = useCallback<typeof fetch>(
    async (input, init) => {
      const token = useAuthStore.getState().token;
      const headers = new Headers(init?.headers);
      if (token) headers.set('Authorization', `Bearer ${token}`);
      const res = await fetch(input, { ...init, headers });
      if (res.status === 401) {
        useAuthStore.getState().logout();
        window.location.replace('/login');
        throw new Error('登录已过期，请重新登录');
      }
      if (!res.ok) {
        let message = `请求失败（${res.status}）`;
        try {
          const data = (await res.clone().json()) as { error?: { message?: string } };
          if (data.error?.message) message = data.error.message;
        } catch {
          // non-JSON error body
        }
        throw new Error(message);
      }
      const responseConversationId = res.headers.get('X-Conversation-Id');
      if (responseConversationId && responseConversationId !== conversationIdRef.current) {
        conversationIdRef.current = responseConversationId;
        // Keep the live stream in sync with the URL without reloading history over it.
        appliedConversationRef.current = responseConversationId;
        navigate(`/chat/${responseConversationId}`, { replace: true });
        void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      }
      return res;
    },
    [navigate, queryClient],
  );

  const transport = useMemo(
    () =>
      new DefaultChatTransport<UIMessage>({
        api: '/api/chat',
        fetch: authFetch,
        prepareSendMessagesRequest: ({ id, messages }) => ({
          body: {
            id,
            conversationId: conversationIdRef.current,
            kbIds: selectedKbIdsRef.current,
            messages: messages.map((message) => ({
              ...message,
              parts: message.parts.filter((part) => part.type === 'text'),
            })),
          },
        }),
      }),
    [authFetch],
  );

  const { messages, setMessages, sendMessage, status, stop, regenerate, error, clearError } =
    useChat({
      transport,
      onError: (err) => {
        toast.error(err.message || '生成失败，请稍后重试');
      },
    });

  const isBusy = status === 'submitted' || status === 'streaming';
  const historyLoading = Boolean(routeConversationId) && detailQuery.isPending;

  useEffect(() => {
    const wasBusy = wasBusyRef.current;
    wasBusyRef.current = isBusy;
    if (wasBusy && !isBusy) {
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      const id = conversationIdRef.current;
      if (id) void queryClient.invalidateQueries({ queryKey: ['conversation', id] });
    }
  }, [isBusy, queryClient]);

  // Route → chat state: switching conversations or starting a new one resets messages;
  // the detail query then repopulates them.
  useEffect(() => {
    if (routeConversationId === conversationIdRef.current) return;
    const leaving = conversationIdRef.current;
    if (leaving) {
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['conversation', leaving] });
      window.setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['conversation', leaving] });
      }, 800);
    }
    conversationIdRef.current = routeConversationId;
    appliedConversationRef.current = null;
    clearError();
    setMessages([]);
  }, [routeConversationId, queryClient, clearError, setMessages]);

  // Load history into the chat UI once per opened conversation, reusing data-citations parts.
  useEffect(() => {
    const detail = detailQuery.data;
    if (!routeConversationId || !detail || detail.id !== routeConversationId) return;
    if (appliedConversationRef.current === routeConversationId) return;
    appliedConversationRef.current = routeConversationId;
    setMessages(detail.messages.map(conversationMessageToUIMessage));
  }, [routeConversationId, detailQuery.data, setMessages]);

  useEffect(() => {
    const err = detailQuery.error;
    if (!err || !routeConversationId) return;
    if (handledMissingRef.current === routeConversationId) return;
    handledMissingRef.current = routeConversationId;
    if (err instanceof ApiError && err.status === 404) {
      toast.error('会话不存在或已被删除');
      queryClient.removeQueries({ queryKey: ['conversation', routeConversationId] });
      conversationIdRef.current = null;
      appliedConversationRef.current = null;
      navigate('/chat', { replace: true });
    } else {
      toast.error(err.message || '加载会话失败');
    }
  }, [detailQuery.error, routeConversationId, navigate, queryClient]);

  const handleStop = () => {
    stop();
    const id = conversationIdRef.current;
    window.setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      if (id) void queryClient.invalidateQueries({ queryKey: ['conversation', id] });
    }, 600);
  };

  const handleSelectConversation = (conversationId: string) => {
    if (conversationId === conversationIdRef.current) return;
    if (isBusy) stop();
    navigate(`/chat/${conversationId}`);
  };

  const handleNewConversation = () => {
    if (isBusy) stop();
    if (routeConversationId) {
      navigate('/chat');
    } else {
      clearError();
      setMessages([]);
      conversationIdRef.current = null;
    }
  };

  const handleActiveDeleted = () => {
    conversationIdRef.current = null;
    appliedConversationRef.current = null;
    clearError();
    setMessages([]);
    navigate('/chat', { replace: true });
  };

  const handleSubmit = (message: { text: string }) => {
    const text = message.text.trim();
    if (!text) throw new Error('empty-message');
    if (isBusy) throw new Error('busy');
    if (historyLoading) throw new Error('loading');
    const selected = kbs.filter((kb) => selectedKbIds.includes(kb.id));
    if (selected.length === 0) {
      toast.error('请先选择至少一个知识库');
      throw new Error('no-kb');
    }
    const readyTotal = selected.reduce((sum, kb) => sum + kb.readyDocumentCount, 0);
    if (readyTotal === 0) {
      toast.error('所选知识库中没有已就绪的文档，请先在知识库页面上传并等待处理完成');
      throw new Error('no-ready');
    }
    void sendMessage({ text });
  };

  const activeConversation = routeConversationId
    ? conversations.find((item) => item.id === routeConversationId)
    : undefined;
  const activeTitle =
    activeConversation?.title ??
    (detailQuery.data && detailQuery.data.id === routeConversationId
      ? detailQuery.data.title
      : null);

  return (
    <PromptInputProvider>
      <div className="flex h-full min-h-0 w-full bg-canvas text-ink">
        <ChatSidebar
          activeId={routeConversationId}
          onSelect={handleSelectConversation}
          onNew={handleNewConversation}
          onActiveDeleted={handleActiveDeleted}
        />

        <main className="flex min-w-0 flex-1 flex-col">
          <header className="relative flex h-14 shrink-0 items-center justify-center px-3">
            <div className="absolute left-2 md:hidden">
              <MobileHistoryMenu
                activeId={routeConversationId}
                onSelect={handleSelectConversation}
                onNew={handleNewConversation}
              />
            </div>
            <div
              className="max-w-[55%] truncate px-2 text-sm font-medium text-ink"
              title={activeTitle ?? undefined}
            >
              {activeTitle ?? '新对话'}
            </div>
            <div className="absolute right-2 md:hidden">
              <MobileNavMenu />
            </div>
          </header>

          <div className="relative flex min-h-0 flex-1 flex-col">
            <Conversation className="min-h-0 flex-1">
              <ConversationContent className="mx-auto w-full max-w-3xl gap-8 px-4 pt-2 pb-12 md:px-6">
                {historyLoading ? (
                  <div className="flex flex-col items-center justify-center gap-2 py-24 text-sm text-ink-soft">
                    <Spinner className="size-5 text-brand" />
                    正在加载会话…
                  </div>
                ) : messages.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-5 py-16 text-center md:py-24">
                    <BrandMark className="size-9 text-brand" />
                    <div className="space-y-2">
                      <h2 className="text-[26px] font-medium tracking-tight text-ink">
                        有什么可以帮你？
                      </h2>
                      <p className="text-sm leading-6 text-ink-soft">
                        先在下方选择知识库，再输入你的问题，回答会标注可追溯的引用来源
                      </p>
                    </div>
                  </div>
                ) : (
                  messages.map((message, index) => (
                    <ChatMessage
                      key={message.id}
                      message={message}
                      isStreaming={status === 'streaming' && index === messages.length - 1}
                    />
                  ))
                )}
              </ConversationContent>
              <ConversationScrollButton className="bottom-3 z-20 border-hairline bg-canvas text-ink-soft hover:bg-canvas-soft hover:text-ink" />
            </Conversation>
            <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-8 bg-gradient-to-t from-canvas to-transparent" />
          </div>

          <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-4 md:px-6">
            {status === 'error' && (
              <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-destructive/25 bg-destructive/5 px-3 py-2 text-[13px] text-destructive">
                <span>生成失败：{error?.message ?? '请稍后重试'}</span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 rounded-full border-destructive/30 bg-white/70 text-destructive hover:bg-white"
                  onClick={() => void regenerate()}
                >
                  重试
                </Button>
              </div>
            )}

            <PromptInput
              onSubmit={handleSubmit}
              className="w-full rounded-2xl border border-hairline bg-white shadow-[0_2px_12px_rgba(31,30,29,0.05)] transition-colors focus-within:border-black/15 [&_[data-slot=input-group]]:rounded-2xl [&_[data-slot=input-group]]:border-transparent [&_[data-slot=input-group]]:bg-transparent"
            >
              <PromptInputBody>
                <PromptInputTextarea
                  disabled={historyLoading}
                  aria-label="输入问题"
                  placeholder={historyLoading ? '正在加载会话…' : '输入你的问题，按 Enter 发送…'}
                  className="max-h-48 min-h-[56px] px-4 pt-3.5 pb-1 text-[15px] leading-6 text-ink placeholder:text-ink-faint disabled:opacity-60"
                />
              </PromptInputBody>
              <PromptInputFooter className="justify-between gap-2 px-2.5 pb-2.5 pt-0.5">
                <PromptInputTools>
                  <KbMultiSelect
                    kbs={kbs}
                    selectedIds={selectedKbIds}
                    onChange={setSelectedKbIds}
                    loading={kbsQuery.isPending}
                  />
                </PromptInputTools>
                <PromptInputSubmit
                  status={status}
                  onStop={handleStop}
                  className="size-8 rounded-full bg-ink text-canvas shadow-none hover:bg-ink-soft disabled:opacity-40"
                />
              </PromptInputFooter>
            </PromptInput>

            <p className="mt-2 text-center text-[11px] text-ink-faint">
              回答基于所选知识库的检索结果生成，请核对引用来源
            </p>
          </div>
        </main>
      </div>
    </PromptInputProvider>
  );
}
