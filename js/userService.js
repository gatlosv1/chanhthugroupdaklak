import { getCurrentUser, waitForAuth } from './auth.js';
import { createOrUpdateUserProfile, getUserProfile, updateUserProfile } from './firestore.js';
import { normalizeUserRole } from './roleUtils.js';

// Danh sách trang được vào mặc định
// Phân theo từng vai trò
const DEFAULT_PAGE_ACCESS = {
  dev: ['dashboard', 'profile', 'label', 'labelTrang', 'phieuCanTay', 'production', 'nhapLieuSanXuat', 'report', 'congTachMui', 'traceability', 'settings', 'history', 'devManager'],
  admin: ['dashboard', 'profile', 'label', 'labelTrang', 'phieuCanTay', 'production', 'nhapLieuSanXuat', 'report', 'congTachMui', 'traceability', 'settings', 'history'],
  staff: ['dashboard', 'profile', 'label', 'labelTrang', 'phieuCanTay', 'production', 'nhapLieuSanXuat', 'report', 'congTachMui', 'traceability', 'history']
};

// Đảm bảo user luôn có hồ sơ Firestore
// Vai trò chỉ lấy từ hồ sơ đã lưu, hồ sơ mới luôn là staff (không tự suy ra admin/dev từ email)
export async function ensureUserDocument() {
  const authUser = await waitForAuth();
  if (!authUser) return null;

  const existing = await getUserProfile(authUser.uid);
  const resolvedRole = normalizeUserRole(existing?.role);
  const defaultPagePermissions = DEFAULT_PAGE_ACCESS[resolvedRole] || DEFAULT_PAGE_ACCESS.staff;
  const defaultFeaturePermissions = resolvedRole === 'dev'
    ? ['view', 'add', 'edit', 'delete', 'export', 'import', 'manageUsers', 'manageSettings', 'viewAllHistory', 'maintenance']
    : resolvedRole === 'admin'
      ? ['view', 'add', 'edit', 'delete', 'export', 'import', 'manageUsers', 'manageSettings', 'viewAllHistory']
      : ['view', 'add'];
  // Quyền đã được phân riêng cho từng tài khoản thì giữ nguyên, chỉ dùng mặc định khi còn thiếu
  const savedPagePermissions = Array.isArray(existing?.pagePermissions) && existing.pagePermissions.length
    ? existing.pagePermissions
    : defaultPagePermissions;
  const savedFeaturePermissions = Array.isArray(existing?.permissions) && existing.permissions.length
    ? existing.permissions
    : defaultFeaturePermissions;

  const baseProfile = {
    name: existing?.name || authUser.displayName || 'Nhân viên',
    email: authUser.email,
    role: resolvedRole,
    department: resolvedRole === 'dev' ? 'Developer' : resolvedRole === 'admin' ? 'Quản trị' : (existing?.department || 'Chưa phân phòng'),
    departmentId: existing?.departmentId || '',
    pagePermissions: savedPagePermissions,
    permissions: savedFeaturePermissions,
    teamId: existing?.teamId || '',
    avatar: existing?.avatar || '',
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  if (!existing) {
    // Chưa có hồ sơ thì tạo mới hoàn toàn
    await createOrUpdateUserProfile(authUser.uid, baseProfile);
  } else {
    // Kiểm tra vai trò hoặc quyền có bị lệch không
    const hasMismatch = existing.role !== resolvedRole
      || !Array.isArray(existing.pagePermissions) || !existing.pagePermissions.length
      || !Array.isArray(existing.permissions) || !existing.permissions.length;
    if (!existing.role || hasMismatch) {
      // Lệch thì cập nhật lại cho đúng
      await updateUserProfile(authUser.uid, baseProfile);
    }
  }

  return getUserProfile(authUser.uid);
}
// Lưu các thông tin hồ sơ cơ bản của người dùng.
export async function saveProfile({ name, department, avatar }) {
  const currentUser = getCurrentUser();
  if (!currentUser) throw new Error('Bạn chưa đăng nhập.');

  const payload = {
    name,
    department
  };

  if (avatar) {
    payload.avatar = avatar;
  }

  await updateUserProfile(currentUser.uid, payload);
  return getUserProfile(currentUser.uid);
}



