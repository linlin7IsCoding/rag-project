import { Navigate, Route, Routes } from 'react-router';
import { RequireAdmin, RequireAuth } from '@/components/auth-guards';
import AppLayout from '@/components/layout/AppLayout';
import KbListPage from '@/routes/KbListPage';
import LoginPage from '@/routes/LoginPage';
import UsersPage from '@/routes/admin/UsersPage';

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireAuth />}>
        <Route element={<AppLayout />}>
          <Route index element={<Navigate to="/kb" replace />} />
          <Route path="/kb" element={<KbListPage />} />
          <Route element={<RequireAdmin />}>
            <Route path="/admin/users" element={<UsersPage />} />
          </Route>
        </Route>
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
