import { Navigate, Route, Routes } from 'react-router';
import { RequireAdmin, RequireAuth } from '@/components/auth-guards';
import AppLayout from '@/components/layout/AppLayout';
import UsersPage from '@/routes/admin/UsersPage';
import ChatPage from '@/routes/chat/ChatPage';
import KbDetailPage from '@/routes/kb/KbDetailPage';
import KbListPage from '@/routes/kb/KbListPage';
import RetrievalPage from '@/routes/retrieval/RetrievalPage';
import LoginPage from '@/routes/LoginPage';

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireAuth />}>
        <Route element={<AppLayout />}>
          <Route index element={<Navigate to="/chat" replace />} />
          <Route path="/chat/:conversationId?" element={<ChatPage />} />
          <Route path="/kb" element={<KbListPage />} />
          <Route path="/kb/:kbId" element={<KbDetailPage />} />
          <Route path="/retrieval" element={<RetrievalPage />} />
          <Route element={<RequireAdmin />}>
            <Route path="/admin/users" element={<UsersPage />} />
          </Route>
        </Route>
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
