const PATTERNS = [
	/-----BEGIN [A-Z ]*PRIVATE KEY/,
	// The prefixes of common services. The last part of a real key has digits and no separators.
	/\b(?:(?:sk|pk|rk)[-_](?:\w{1,12}[-_]){0,3}|npm_|hf_|gh[a-z]_)(?=[A-Za-z]*\d)[A-Za-z0-9]{16,}/,
	/\bgithub_pat_\w{20,}|\bglpat-[\w-]{16,}|\bhooks\.slack\.com\/services\/\w/,
	/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{30,}|\bxox[a-z]-[\w-]{10,}|\beyJ[\w-]{10,}\.[\w-]{10,}/,
	// A user name and password in an address.
	/\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@]*:(?![${<])[^\s/@]+@/i,
	/\bBearer\s+(?=[\w.~+/-]*\d)[\w.~+/-]{12,}/i,
	/\bAuthorization:\s*Basic\s+[\w+/]{8,}/i,
]
const NAME =
	"(?:password|passwd|passphrase|(?<![a-z])pass(?![a-z])|pwd|secret|token|credential|(?:api|access|private|auth|encryption)[ _-]?key)"
/** A setting, such as `db.password=value`, `--password value` or `<password>value<`. A plain word can be a password here. */
const SETTINGS = [
	new RegExp(`${NAME}\\w*["']?=["'\`]?([^\\s"'\`]{4,})`, "gi"),
	new RegExp(`--?[\\w-]{0,20}${NAME}\\s+["']?((?=\\S*\\d)[^\\s"']{6,})`, "gi"),
	new RegExp(`<[\\w.:-]{0,40}${NAME}>([^<\\s]{4,})<`, "gi"),
]
/** Normal text, such as "the password is value". A plain word is usually a description here. */
const LABEL = new RegExp(`${NAME}\\w*["'\`]?\\s*(?:[:=]|\\bis\\b)\\s*["'\`]?([^\\s"'\`]{6,})`, "gi")

const NOT_A_VALUE = [
	// A variable or a setting, for example ${DB_PASSWORD} or process.env.TOKEN
	/^(?:\$|%|<|\{|#\{|process\.env|System\.getenv|env\b)/i,
	/^(?:true|false|null|none|undefined|required|optional|x{3,}|\*{3,}|\.{3})[.,;)]*$/i,
	// Code, for example jwtService.createToken(user) or Map<String, String>
	/^[A-Za-z]\w*(?:\.\w+)*[(<[]/,
	// A file or a web page
	/^https?:|^(?:~|[A-Za-z]:)?(?:[\w.-]*[\\/])+[\w.-]+\.\w{1,10}[.,;)]*$/i,
	// A count, for example 120/120
	/^\d+\/\d+[.,;)]*$/,
	// Words with hyphens, for example base64-encoded
	/^[a-z]+\d{0,3}(?:-[a-z]+)+[.,;)]*$/i,
]
const isValue = (text: string) => !NOT_A_VALUE.some((pattern) => pattern.test(text))

/** Finds long text without a meaning. Names of classes and tests have words, and a Git commit has only hexadecimal digits. */
function hasRandomText(text: string) {
	return (text.match(/[A-Za-z0-9+=]{32,}/g) ?? []).some((word) => {
		if (/^[0-9a-f]{40}$/.test(word)) return false
		const isName = /[A-Z]/.test(word) && /[a-z]{8}/.test(word)
		return !isName && word.replace(/\D/g, "").length >= 3 && /[a-z]/i.test(word)
	})
}

/**
 * Finds text that looks like a password or a key. Each new chat sends the memories to the model, so they must not
 * hold secrets. This check can miss a secret, so the model also gets the instruction not to save one.
 */
export function looksLikeSecret(text: string) {
	if (PATTERNS.some((pattern) => pattern.test(text))) return true
	for (const setting of SETTINGS) for (const [, value] of text.matchAll(setting)) if (isValue(value)) return true
	for (const [, value] of text.matchAll(LABEL)) if (isValue(value) && /\d|[^\w.,;)-]/.test(value)) return true
	return hasRandomText(text)
}
