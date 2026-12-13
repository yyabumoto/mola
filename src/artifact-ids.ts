export const ARTIFACT_ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

const ARTIFACT_ID_PATTERN = /^[0-9a-hjkmnp-tv-z]{20}$/;

/**
 * Generates a new artifact ID: 20 characters, each chosen by the low 5 bits
 * of one random byte. 256 is a multiple of 32, so every character is equally
 * likely.
 */
export function generateArtifactId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return Array.from(bytes, (byte) => ARTIFACT_ID_ALPHABET[byte & 31]).join("");
}

/** Whether the value has the form of an artifact ID. */
export function isArtifactId(value: string): boolean {
  return ARTIFACT_ID_PATTERN.test(value);
}
