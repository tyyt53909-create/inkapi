import { requestJson } from './http';

export type SupportSenderType = 'visitor' | 'admin' | 'ai' | 'system';

export interface SupportConversationView {
  id: string;
  visitorName: string;
  visitorEmail: string;
  context: {
    source?: 'login' | 'register' | 'other';
    lastError?: string;
    page?: string;
  };
  status: 'open' | 'closed';
  createdAt: number;
  updatedAt: number;
  lastMessageAt: number;
  lastMessagePreview: string;
  unreadForAdmin: number;
  unreadForVisitor: number;
}

export interface SupportMessageView {
  id: string;
  conversationId: string;
  senderType: SupportSenderType;
  senderName: string;
  senderUserId: string | null;
  content: string;
  meta: Record<string, unknown>;
  createdAt: number;
}

export interface VisitorSupportSession {
  conversationId: string;
  token: string;
}

export const supportApi = {
  createConversation: (payload: {
    name?: string;
    email?: string;
    context?: {
      source?: 'login' | 'register' | 'other';
      lastError?: string;
      page?: string;
    };
  }) =>
    requestJson<{
      ok: boolean;
      conversation: SupportConversationView;
      token: string;
      messages: SupportMessageView[];
    }>('/api/public/support/conversations', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getVisitorMessages: (conversationId: string, token: string) =>
    requestJson<{
      ok: boolean;
      conversation: SupportConversationView;
      messages: SupportMessageView[];
    }>(
      `/api/public/support/conversations/${encodeURIComponent(conversationId)}/messages`,
      {
        headers: { 'x-support-token': token },
      },
    ),
  sendVisitorMessage: (conversationId: string, token: string, content: string) =>
    requestJson<{ ok: boolean; message: SupportMessageView }>(
      `/api/public/support/conversations/${encodeURIComponent(conversationId)}/messages`,
      {
        method: 'POST',
        headers: { 'x-support-token': token },
        body: JSON.stringify({ content }),
      },
    ),
  listConversations: () =>
    requestJson<{ ok: boolean; conversations: SupportConversationView[] }>(
      '/api/support/conversations',
    ),
  getAdminConversation: (conversationId: string) =>
    requestJson<{
      ok: boolean;
      conversation: SupportConversationView;
      messages: SupportMessageView[];
    }>(
      `/api/support/conversations/${encodeURIComponent(conversationId)}`,
    ),
  sendAdminMessage: (conversationId: string, content: string) =>
    requestJson<{
      ok: boolean;
      message: SupportMessageView;
      conversation: SupportConversationView;
    }>(
      `/api/support/conversations/${encodeURIComponent(conversationId)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ content }),
      },
    ),
  setConversationStatus: (conversationId: string, status: 'open' | 'closed') =>
    requestJson<{ ok: boolean; conversation: SupportConversationView }>(
      `/api/support/conversations/${encodeURIComponent(conversationId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      },
    ),
};
