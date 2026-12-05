import CryptoService from '../cryptoService';
import { SessionMetadata, WrappedKey } from '../types';

/**
 * The session context a wrapped credentials key is bound to. It includes the
 * session's timestamps and refresh count, which are stored unencrypted next
 * to the key. Binding them means a changed value can't be used to keep a
 * session alive.
 */
export interface SessionBinding extends SessionMetadata {
  deviceFingerprint: string;
  namespace: string;
}

/**
 * Wraps and unwraps the credentials key with the origin key, bound to the
 * device and session it was created for.
 *
 * Why this exists: SessionManager should orchestrate flow, not contain crypto
 * details. This class owns how the binding is encoded so wrapping and
 * unwrapping can never disagree on it.
 */
export class KeyWrapper {
  constructor(private cryptoService: CryptoService) {}

  /**
   * Wrap the credentials key with the origin key.
   *
   * The binding is authenticated along with the key, so the key is only
   * recoverable with the origin key and an unchanged binding.
   */
  async wrapCredentialsKey(
    credentialsKey: CryptoKey,
    originKey: CryptoKey,
    binding: SessionBinding
  ): Promise<WrappedKey> {
    return this.cryptoService.wrapWithOriginKey(
      credentialsKey,
      originKey,
      this.encodeBinding(binding)
    );
  }

  /**
   * Recover the credentials key. Fails if the origin key or any part of the
   * binding differs from what the key was wrapped with.
   */
  async unwrapCredentialsKey(
    wrappedKey: WrappedKey,
    originKey: CryptoKey,
    binding: SessionBinding
  ): Promise<CryptoKey> {
    return this.cryptoService.unwrapWithOriginKey(
      originKey,
      wrappedKey.keyB64,
      wrappedKey.ivB64,
      this.encodeBinding(binding)
    );
  }

  /**
   * Encode the binding as JSON so the fields stay unambiguous whatever
   * characters a namespace contains.
   */
  private encodeBinding(binding: SessionBinding): BufferSource {
    return new TextEncoder().encode(
      JSON.stringify([
        binding.deviceFingerprint,
        binding.sessionId,
        binding.namespace,
        binding.createdAt,
        binding.expiresAt,
        binding.refreshCount
      ])
    );
  }
}
