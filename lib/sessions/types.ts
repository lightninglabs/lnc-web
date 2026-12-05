export interface SessionCredentials {
  localKey: string;
  remoteKey: string;
  pairingPhrase: string;
  serverHost: string;
}

export interface WrappedKey {
  keyB64: string;
  ivB64: string;
}

/**
 * The fields of a stored session that decide whether it can still be
 * restored or refreshed.
 */
export type SessionMetadata = Pick<
  SessionData,
  'sessionId' | 'createdAt' | 'expiresAt' | 'refreshCount'
>;

export interface SessionData {
  sessionId: string;
  createdAt: number;
  expiresAt: number;
  refreshCount: number;
  encryptedCredentials: string;
  credentialsIV: string;
  origin: WrappedKey;
}
