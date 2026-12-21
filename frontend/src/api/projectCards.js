import { useEffect, useState } from 'react';
import { QueryClient, useQuery } from '@tanstack/react-query';
import { accessToken, api, get, getWorkingPlant } from './client.js';

// Cache only the read-only project cards. Permissions, balances, project details
// and writable forms always use their original verified/refreshable data sources.
const client = new QueryClient({ defaultOptions: { queries: {
  staleTime: 15000, gcTime: 60000, retry: false, refetchOnWindowFocus: true,
} } });
client.mount();
window.addEventListener('ferp:tokens', () => {
  if (!accessToken()) { client.clear(); return; }
  // A refresh can arrive in the middle of a read. Detaching its active observer
  // would leave the list pending. Reset and refetch under the renewed identity.
  client.removeQueries({ type: 'inactive' });
  void client.resetQueries({ type: 'active' });
});
api.interceptors.response.use(response => {
  if (!['get', 'head'].includes(response.config.method)) {
    void client.invalidateQueries({ queryKey: ['project-cards'] });
  }
  return response;
});

function cards(userId, q, page) {
  return {
    queryKey: ['project-cards', userId, getWorkingPlant(), q, page],
    queryFn: async ({ signal }) => {
      const { data } = await get('/projects', { q, page, limit: 30, view: 'cards' }, { silent: true, signal });
      return data;
    },
  };
}

export function prefetchProjects(userId) {
  if (userId && getWorkingPlant()) return client.prefetchQuery(cards(userId, '', 1));
}

export function useProjectCards(userId, term, page, enabled = true) {
  const [q, setQ] = useState(term);
  useEffect(() => {
    if (!term) { setQ(''); return; }
    const timer = setTimeout(() => setQ(term), 300);
    return () => clearTimeout(timer);
  }, [term]);
  const active = Boolean(userId && enabled && term === q && getWorkingPlant());
  const query = useQuery({ ...cards(userId, q, page), enabled: active }, client);
  return {
    data: active ? query.data : undefined,
    error: active && query.error ? query.error.message : '',
    loading: !active || query.isPending,
  };
}
