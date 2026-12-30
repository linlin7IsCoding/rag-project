import { useChat } from '@ai-sdk/react';
import { useQuery } from '@tanstack/react-query';
import { DefaultChatTransport, type UIMessage } from 'ai';
import { MessageSquare } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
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
import { Button } from '@/components/ui/button';
import { kbApi } from '@/lib/api';
import { useAuthStore } from '@/stores/auth';
import ChatMessage from './ChatMessage';
import KbMultiSelect from './KbMultiSelect';

export default function ChatPage() {
  const [selectedKbIds, setSelectedKbIds] = useState<string[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const selectedKbIdsRef = useRef(selectedKbIds);
  const conversationIdRef = useRef(conversationId);

  useEffect(() => {
    selectedKbIdsRef.current = selectedKbIds;
  }, [selectedKbIds]);

  useEffect(() => {
    conversationIdRef.current = conversationId;
  }, [conversationId]);

  const kbsQuery = useQuery({ queryKey: ['knowledge-bases'], queryFn: kbApi.list });
  const kbs = kbsQuery.data ?? [];

  const authFetch = useCallback<typeof fetch>(async (input, init) => {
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
    const newConversationId = res.headers.get('X-Conversation-Id');
    if (newConversationId && newConversationId !== conversationIdRef.current) {
      conversationIdRef.current = newConversationId;
      setConversationId(newConversationId);
    }
    return res;
  }, []);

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

  const { messages, sendMessage, status, stop, regenerate, error } = useChat({
    transport,
    onError: (err) => {
      toast.error(err.message || '生成失败，请稍后重试');
    },
  });

  const isBusy = status === 'submitted' || status === 'streaming';

  const handleSubmit = (message: { text: string }) => {
    const text = message.text.trim();
    if (!text) throw new Error('empty-message');
    if (isBusy) throw new Error('busy');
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

  return (
    <PromptInputProvider>
      <div className="flex h-[calc(100vh-7.5rem)] min-h-[480px] flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">对话</h1>
            <p className="mt-0.5 text-sm text-muted-foreground">
              选择知识库后提问，回答会标注可追溯的引用来源
            </p>
          </div>
          <KbMultiSelect
            kbs={kbs}
            selectedIds={selectedKbIds}
            onChange={setSelectedKbIds}
            loading={kbsQuery.isPending}
          />
        </div>

        <Conversation className="min-h-0 flex-1 rounded-xl border bg-card">
          <ConversationContent className="gap-6 p-4">
            {messages.length === 0 ? (
              <ConversationEmptyState
                icon={<MessageSquare className="size-10" />}
                title="开始提问吧"
                description="先从右上角选择至少一个知识库（需包含已就绪文档），然后输入你的问题。"
              />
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
          <ConversationScrollButton />
        </Conversation>

        {status === 'error' && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            <span>生成失败：{error?.message ?? '请稍后重试'}</span>
            <Button size="sm" variant="outline" onClick={() => void regenerate()}>
              重试
            </Button>
          </div>
        )}

        <PromptInput onSubmit={handleSubmit} className="rounded-xl border bg-background shadow-sm">
          <PromptInputBody>
            <PromptInputTextarea
              placeholder="输入你的问题，按 Enter 发送…"
              className="min-h-[52px]"
            />
          </PromptInputBody>
          <PromptInputFooter>
            <PromptInputTools>
              <span className="px-1 text-xs text-muted-foreground">
                {selectedKbIds.length === 0
                  ? '未选择知识库'
                  : `将检索 ${selectedKbIds.length} 个知识库`}
              </span>
            </PromptInputTools>
            <PromptInputSubmit status={status} onStop={() => void stop()} />
          </PromptInputFooter>
        </PromptInput>
      </div>
    </PromptInputProvider>
  );
}
