/**
 * The extension's public key. Chrome derives the extension id from it, so the id, and with it
 * the native host's allowed origin, stays the same wherever the extension is loaded from. The
 * private half was never kept: Chrome needs it only to pack a .crx, which this project never does.
 */
export const EXTENSION_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtTDKCATsvrJGTGd2pin6z1CNWLx+Ya8FvG53mYkILs4TSQTTDfb8i3UtMm0hjnvWQERqinYGrCkfg9PRWS08I85smp6bAOY7nQpzX8D9hCkpl0R1CzZ7sQLvMQR4EyKpbaITxWSkHOxkoRlmGVOsE7B8nvfvS9Fyi+mXNYkFaiskJCOfyg4g7O6INP36BkFv0wMyvmtyD+Q+/b9ljCB0ljiGqWvCctgjGsb/x76rUKwUNqDbvZQ4XwJRuvrH/g1T2JRouEb8sByGZ25z8F2nEV4rkUpqq7aT9fd5SyKIsHpQFfUfX8XN/5uVRyIwvfb5jjrTNtX2OtzbAr/VRxwvawIDAQAB";
