const PATTERNS = [
	/-----BEGIN [A-Z ]*PRIVATE KEY/,
	// The prefixes of common services.
	/\b(?:sk|pk|rk)[-_][\w-]{16,}|\bgh[a-z]_\w{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{16,}|\bhf_\w{20,}|\bnpm_\w{20,}/,
	/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{30,}|\bxox[a-z]-[\w-]{10,}|\beyJ[\w-]{10,}\.[\w-]{10,}/,
	// A user name and password in an address.
	/\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:[^\s/@]+@/i,
	/\bBearer\s+[\w.~+/-]{12,}/i,
]
const LABEL =
	/(?:password|passwd|passphrase|pwd|secret|token|credential|(?:api|access|private|auth|encryption)[ _-]?key)\w*["'`]?\s*(?:[:=]|\bis\b)\s*["'`]?([^\s"'`]+)/gi
/** These words follow a label in normal text, for example "the token is read from the vault". */
const REFERENCE = /^(?:\$|%|<|\{|process\.env|env\b)/i

/**
 * Finds text that looks like a password or a key. Each new chat sends the memories to the model, so they must not
 * hold secrets. This check can miss a secret, so the model also gets the instruction not to save one.
 */
export function looksLikeSecret(text: string) {
	if (PATTERNS.some((pattern) => pattern.test(text))) return true
	for (const [, value] of text.matchAll(LABEL))
		// A plain word is usually a description and not a password.
		if (value.length >= 6 && !REFERENCE.test(value) && /\d|[^\w.,;)-]/.test(value)) return true
	return (text.match(/[A-Za-z0-9+_=-]{32,}/g) ?? []).some((word) => {
		// A Git commit has only hexadecimal digits. Names of classes and tests have few digits or are divided into words.
		if (/^[0-9a-f]{40}$/.test(word)) return false
		const digits = word.replace(/\D/g, "").length
		return digits >= 3 && /[a-z]/i.test(word) && word.split(/[-_]/).some((part) => part.length >= 24)
	})
}
