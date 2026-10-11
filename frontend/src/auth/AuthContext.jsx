/**
 * Re-export so pages can import from either `../auth/AuthContext.jsx` or
 * `../context/AuthContext.jsx`. The provider itself lives in context/.
 */
export { AuthProvider, useAuth } from '../context/AuthContext.jsx';
