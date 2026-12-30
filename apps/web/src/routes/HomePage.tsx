import { useQuery } from '@tanstack/react-query';

interface Health {
  status: string;
  db: string;
}

async function fetchHealth(): Promise<Health> {
  const res = await fetch('/api/health');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as Health;
}

export default function HomePage() {
  const health = useQuery({ queryKey: ['health'], queryFn: fetchHealth });

  return (
    <main className="flex min-h-full items-center justify-center bg-slate-50 p-6">
      <section className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          RAG 知识库问答
        </h1>
        <p className="mt-2 text-sm text-slate-500">M1 初始化完成，等待后续功能接入。</p>

        <div className="mt-6 rounded-lg bg-slate-50 p-4 text-sm">
          <span className="font-medium text-slate-700">后端状态：</span>
          {health.isPending && <span className="text-slate-500">检测中…</span>}
          {health.isError && (
            <span className="text-red-600">不可用（{health.error.message}）</span>
          )}
          {health.isSuccess && (
            <span className="text-emerald-600">
              {health.data.status} / db: {health.data.db}
            </span>
          )}
        </div>
      </section>
    </main>
  );
}
