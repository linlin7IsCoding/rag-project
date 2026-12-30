import { useQuery } from '@tanstack/react-query';
import { BookOpen, FlaskConical, LogOut, MessageSquare, ShieldCheck } from 'lucide-react';
import { useEffect } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { Button } from '@/components/ui/button';
import { authApi } from '@/lib/api';
import { useAuthStore } from '@/stores/auth';

const navClass = ({ isActive }: { isActive: boolean }) =>
  `shrink-0 rounded-md px-3 py-1.5 text-sm whitespace-nowrap transition-colors ${
    isActive ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'
  }`;

export default function AppLayout() {
  const user = useAuthStore((s) => s.user);
  const token = useAuthStore((s) => s.token);
  const setUser = useAuthStore((s) => s.setUser);
  const logout = useAuthStore((s) => s.logout);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const isChat = pathname === '/chat' || pathname.startsWith('/chat/');

  const me = useQuery({
    queryKey: ['auth', 'me'],
    queryFn: authApi.me,
    enabled: Boolean(token),
    retry: false,
  });

  useEffect(() => {
    if (me.data) setUser(me.data);
  }, [me.data, setUser]);

  const handleLogout = () => {
    logout();
    navigate('/login', { replace: true });
  };

  if (isChat) {
    return (
      <div className="h-dvh w-full overflow-hidden bg-canvas text-ink">
        <Outlet />
      </div>
    );
  }

  return (
    <div className="flex min-h-full flex-col bg-background">
      <header className="sticky top-0 z-10 border-b bg-background/95 backdrop-blur">
        <div className="mx-auto flex h-14 w-full max-w-5xl items-center gap-3 px-4 sm:gap-6">
          <span className="shrink-0 text-sm font-semibold tracking-tight whitespace-nowrap">
            RAG 知识库
          </span>
          <nav className="flex min-w-0 items-center gap-1 overflow-x-auto">
            <NavLink to="/chat" className={navClass}>
              <span className="inline-flex items-center gap-1.5">
                <MessageSquare className="size-4" />
                对话
              </span>
            </NavLink>
            <NavLink to="/kb" className={navClass}>
              <span className="inline-flex items-center gap-1.5">
                <BookOpen className="size-4" />
                知识库
              </span>
            </NavLink>
            <NavLink to="/retrieval" className={navClass}>
              <span className="inline-flex items-center gap-1.5">
                <FlaskConical className="size-4" />
                检索调试
              </span>
            </NavLink>
            {user?.role === 'admin' && (
              <NavLink to="/admin/users" className={navClass}>
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck className="size-4" />
                  用户管理
                </span>
              </NavLink>
            )}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            {user && (
              <span className="hidden text-sm whitespace-nowrap text-muted-foreground sm:inline">
                {user.name}
                <span className="ml-1.5 rounded bg-muted px-1.5 py-0.5 text-xs">
                  {user.role === 'admin' ? '管理员' : '成员'}
                </span>
              </span>
            )}
            <Button variant="ghost" size="sm" onClick={handleLogout}>
              <LogOut className="size-4" />
              退出
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8">
        <Outlet />
      </main>
    </div>
  );
}
