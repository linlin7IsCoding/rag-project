import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Unhandled render error', error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children;

    return (
      <main className="flex min-h-full items-center justify-center bg-muted/40 p-4">
        <div
          role="alert"
          className="w-full max-w-md space-y-4 rounded-xl border bg-background p-6 text-center shadow-sm"
        >
          <h1 className="text-lg font-semibold">页面出现了一点问题</h1>
          <p className="text-sm text-muted-foreground">
            请刷新页面重试；如果问题持续出现，请联系管理员。
          </p>
          <div className="flex justify-center gap-2">
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
            >
              重试
            </button>
            <button
              type="button"
              onClick={() => window.location.assign('/')}
              className="rounded-md bg-foreground px-3 py-1.5 text-sm text-background hover:opacity-90"
            >
              返回首页
            </button>
          </div>
        </div>
      </main>
    );
  }
}
