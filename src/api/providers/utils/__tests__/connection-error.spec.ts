import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import https from "node:https"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import nock from "nock"

import { allowNetConnect } from "../../../../vitest.setup"
import { OpenAiHandler } from "../../openai"
import { addConnectionExplanation, explainConnectionError, handleProviderError } from "../error-handler"

const withCode = (code: string) => Object.assign(new Error("proxy user:secret@internal.corp"), { code })
// The shape of the OpenAI SDK: APIConnectionError -> TypeError "fetch failed" -> system error.
const connectionError = (cause: unknown) =>
	new Error("Connection error.", { cause: new TypeError("fetch failed", { cause }) })
const text = (group: string, code: string) => `errors.api.connection.${group} (${code})`

describe("explainConnectionError", () => {
	it.each([
		["untrustedCertificate", "SELF_SIGNED_CERT_IN_CHAIN"],
		["untrustedCertificate", "DEPTH_ZERO_SELF_SIGNED_CERT"],
		["untrustedCertificate", "UNABLE_TO_GET_ISSUER_CERT"],
		["untrustedCertificate", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"],
		["untrustedCertificate", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"],
		["expiredCertificate", "CERT_HAS_EXPIRED"],
		["wrongCertificateName", "ERR_TLS_CERT_ALTNAME_INVALID"],
		["hostNotFound", "ENOTFOUND"],
		["hostNotFound", "EAI_AGAIN"],
		["refused", "ECONNREFUSED"],
		["noAnswer", "ETIMEDOUT"],
		["noAnswer", "ECONNRESET"],
		["noAnswer", "UND_ERR_CONNECT_TIMEOUT"],
		["noAnswer", "UND_ERR_SOCKET"],
		["notHttps", "EPROTO"],
		["notHttps", "ERR_SSL_WRONG_VERSION_NUMBER"],
		["notHttps", "ERR_SSL_PACKET_LENGTH_TOO_LONG"],
	])("explains %s for a nested %s without the text of the cause", (group, code) => {
		const result = handleProviderError(connectionError(withCode(code)), "Test")

		expect(result.message).toBe(`Test completion error: Connection error. ${text(group, code)}`)
		expect(result.message).not.toMatch(/secret|internal\.corp/)
	})

	it("adds the explanation only one time", () => {
		const first = handleProviderError(connectionError(withCode("ENOTFOUND")), "Test")

		expect(handleProviderError(first, "Test").message.match(/ENOTFOUND/g)).toHaveLength(1)
	})

	it("looks into the errors of an AggregateError", () => {
		const error = connectionError(new AggregateError([new Error("::1"), withCode("ECONNREFUSED")]))

		expect(explainConnectionError(error)).toBe(text("refused", "ECONNREFUSED"))
	})

	it("stops at a loop and at a very long chain", () => {
		const loop = new Error("a")
		loop.cause = new Error("b", { cause: loop })
		let deep: Error = withCode("ENOTFOUND")
		for (let i = 0; i < 20; i++) deep = new Error("wrap", { cause: deep })

		expect(explainConnectionError(loop)).toBeUndefined()
		expect(explainConnectionError(deep)).toBeUndefined()
	})

	it("keeps the text for an unknown code, an HTTP status, an abort and a terminated stream", () => {
		const abort = new AbortController()
		abort.abort()
		const known = connectionError(withCode("ECONNRESET"))

		expect(handleProviderError(connectionError(withCode("E_OTHER")), "Test").message).toBe(
			"Test completion error: Connection error.",
		)
		expect(
			explainConnectionError(Object.assign(connectionError(withCode("ECONNRESET")), { status: 502 })),
		).toBeUndefined()
		expect(
			explainConnectionError(new Error("Request was aborted.", { cause: withCode("ECONNRESET") })),
		).toBeUndefined()
		expect(explainConnectionError(new Error("terminated", { cause: withCode("ECONNRESET") }))).toBeUndefined()
		expect(addConnectionExplanation(known, abort.signal).message).toBe("Connection error.")
	})
})

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0

describe.skipIf(!hasOpenssl)("a server with a self-signed certificate", () => {
	let server: https.Server
	let folder: string

	beforeAll(async () => {
		folder = fs.mkdtempSync(path.join(os.tmpdir(), "zoo-tls-"))
		const key = path.join(folder, "key.pem")
		const cert = path.join(folder, "cert.pem")
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-days",
				"1",
				"-subj",
				"/CN=localhost",
				"-keyout",
				key,
				"-out",
				cert,
			],
			{ stdio: "ignore" },
		)
		server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) })
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		allowNetConnect("127.0.0.1")
	})

	afterAll(async () => {
		nock.disableNetConnect()
		await new Promise((resolve) => server.close(resolve))
		fs.rmSync(folder, { recursive: true, force: true })
	})

	it("says that the certificate is not trusted", async () => {
		const { port } = server.address() as AddressInfo
		const handler = new OpenAiHandler({
			openAiBaseUrl: `https://127.0.0.1:${port}/v1`,
			openAiApiKey: "test",
			openAiModelId: "test",
		})

		await expect(handler.completePrompt("hi")).rejects.toThrow(
			text("untrustedCertificate", "DEPTH_ZERO_SELF_SIGNED_CERT"),
		)
	})
})
