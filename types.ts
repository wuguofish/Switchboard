// All shared types for switchboard. No runtime code here.

export type SessionId = string  // UUID
export type ClientKind = 'claude_code' | 'codex' | 'opencode' | 'antigravity' | 'external' | 'human'
export type BroadcastScope = 'all' | 'same_kind' | 'same_cwd'

export interface SessionRow {
  id: SessionId
  alias: string | null
  client_kind: ClientKind
  client_session_id: string | null
  cwd: string | null
  created_at: string    // ISO 8601 UTC
  last_activity: string // ISO 8601 UTC
  last_seen_at: string | null // ISO 8601 UTC
  generation: number
  owner_token: string | null
  owner_seen_at: string | null // ISO 8601 UTC; ownership CAS lease only
  released_at: string | null // ISO 8601 UTC; NULL means active
}

export interface MessageRow {
  id: string           // UUID
  sender_id: SessionId
  recipient_id: SessionId
  broadcast_id: string | null
  reply_to: string | null
  content: string
  created_at: string   // ISO 8601 UTC
  read_at: string | null
  via_external_send: number  // 1 when it came in through POST /external/send
  from_kind: ClientKind | null  // peer-reported sender kind on cross-machine mail
}

export interface StatusRow {
  alias: string
  status: string
  updated_at: string   // ISO 8601 UTC
  last_seen_at: string // ISO 8601 UTC; last time an active session held the alias
}

export interface SessionPublic {
  session_id: SessionId
  alias: string | null
  online: boolean
  created_at: string   // ISO 8601 Asia/Taipei (API response)
  last_activity: string
}

export interface MessagePublic {
  id: string
  sender_id: SessionId
  sender_alias: string | null
  reply_to: string | null
  content: string
  created_at: string   // ISO 8601 Asia/Taipei (API response)
  is_broadcast: boolean
}

export interface RegisterResult {
  session_id: SessionId
  alias: string | null
  anonymous: boolean
  hint?: string
}

export interface SendResult {
  message_id: string
  delivered_notification: boolean
}

export interface BroadcastResult {
  broadcast_id: string
  recipient_count: number
  notified_count: number
}

export interface RecallResult {
  recalled_count: number
}
