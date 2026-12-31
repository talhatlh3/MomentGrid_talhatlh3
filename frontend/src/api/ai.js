const baseUrl = import.meta.env.VITE_API_BASE_URL || '';

async function request(path, options = {}) {
  const { timeoutMs = 65000, ...fetchOptions } = options;
  const response = await fetch(baseUrl + '/api/ai' + path, {
    credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs), ...fetchOptions
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || 'AI request failed.'), { status: response.status, diagnostic: data.diagnostic || null });
  return data;
}

export const getAIProviders = () => request('/providers');
export const getAIModels = (provider, kind = 'text') => request('/models?provider=' + encodeURIComponent(provider) + '&kind=' + encodeURIComponent(kind));
export const testAIModel = (provider, model, csrfToken, assistant = false) => request('/test', {
  method: 'POST', timeoutMs: 180000,
  headers: { 'Content-Type': 'application/json', 'X-MomentGrid-AI': csrfToken },
  body: JSON.stringify({ provider, model, assistant })
});

export const getAIConfiguration = () => request('/configuration');
export const updateAIConfiguration = (provider, body, csrfToken) => request('/configuration/' + encodeURIComponent(provider), {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-MomentGrid-AI': csrfToken },
  body: JSON.stringify(body)
});

const post = (path, body, csrfToken) => request(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MomentGrid-AI': csrfToken },
  body: JSON.stringify(body)
});
// Keep the explicitly approved snapshot per workflow; never silently swap a
// provider after the user consents.
export function approvedTaskChain(policy, task) {
  return policy?.taskChains?.[task] ?? policy?.chain ?? [];
}
export const getAIUsage = (refreshProviders = false, modelDiagnostics = false) => {
  const query = new URLSearchParams();
  if (refreshProviders) query.set('refreshProviders', '1');
  if (modelDiagnostics) query.set('modelDiagnostics', '1');
  return request('/usage' + (query.size ? '?' + query : ''));
};
export const listAIConversations = () => request('/conversations');
export const getAIConversation = id => request('/conversations/' + encodeURIComponent(id));
export const createAIConversation = (body, csrfToken) => post('/conversations', body, csrfToken);
export const sendAIChatMessage = (id, body, csrfToken) => request('/conversations/' + encodeURIComponent(id) + '/messages', {
  method: 'POST',
  timeoutMs: 180000,
  headers: { 'Content-Type': 'application/json', 'X-MomentGrid-AI': csrfToken },
  body: JSON.stringify(body)
});
export const deleteAIConversation = (id, csrfToken) => request('/conversations/' + encodeURIComponent(id), {
  method: 'DELETE', headers: { 'Content-Type': 'application/json', 'X-MomentGrid-AI': csrfToken }
});
export const saveAIRouting = (body, csrfToken) => post('/routing', body, csrfToken);
export const searchResearchVideos = (body, csrfToken) => post('/research/search', body, csrfToken);
export const startResearchRun = (body, csrfToken) => post('/research/runs', body, csrfToken);
export const getResearchRuns = () => request('/research/runs');
export const getResearchRun = id => request('/research/runs/' + encodeURIComponent(id));

export const getAIDashboard = () => request('/notifications');
export const markAINotificationRead = (id, csrfToken) => post('/notifications/' + encodeURIComponent(id) + '/read', {}, csrfToken);
export const markAllAINotificationsRead = csrfToken => post('/notifications/read-all', {}, csrfToken);
export const confirmAIAssistantAction = (id, csrfToken) => post('/actions/' + encodeURIComponent(id) + '/confirm', { confirm: true }, csrfToken);
export const cancelAIAssistantAction = (id, csrfToken) => post('/actions/' + encodeURIComponent(id) + '/cancel', {}, csrfToken);

export const getDiscoveryProviders = () => request('/research/providers');
export const updateDiscoverySettings = (body, csrfToken) => post('/research/providers/settings', body, csrfToken);
export const addManualDiscovery = (body, csrfToken) => post('/research/manual', body, csrfToken);
export const getDiscoveryHistory = videoId => request('/research/history/' + encodeURIComponent(videoId));
