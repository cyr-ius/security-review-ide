package io.github.cyrius.securityreview

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class LogicTest {
    @Test
    fun serverPathWins() {
        val cmd = ServerCommand.resolve(" /opt/ci ", "https://c.example", findOnPath = { "/usr/bin/x" })
        assertEquals(listOf("/opt/ci", "lsp"), cmd)
    }

    @Test
    fun pathBeforeUvx() {
        val cmd = ServerCommand.resolve("", "https://c.example", findOnPath = { "/usr/bin/security-review-ci" })
        assertEquals(listOf("/usr/bin/security-review-ci", "lsp"), cmd)
    }

    @Test
    fun uvxFallbackUsesFindLinksOnlyWithValidUrl() {
        val withUrl = ServerCommand.resolve("", "https://c.example/", findOnPath = { null })
        assertEquals(
            listOf("uvx", "--find-links", "https://c.example/api/ci-client/", "--from", "security-review-ci", "security-review-ci", "lsp"),
            withUrl,
        )
        val plain = ServerCommand.resolve("", "http://remote.example", findOnPath = { null })
        assertEquals(listOf("uvx", "--from", "security-review-ci", "security-review-ci", "lsp"), plain)
    }

    @Test
    fun httpsRequiredExceptLoopback() {
        assertNull(UrlRules.validationError("https://controller.example"))
        assertNull(UrlRules.validationError("http://localhost:8000"))
        assertNull(UrlRules.validationError("http://127.0.0.1:8000"))
        assertNull(UrlRules.validationError("http://[::1]:8000"))
        assertNotNull(UrlRules.validationError("http://controller.example"))
        assertNotNull(UrlRules.validationError("http://127.0.0.1.evil.example"))
        assertNotNull(UrlRules.validationError("https://user:pw@controller.example"))
        assertNotNull(UrlRules.validationError("ftp://controller.example"))
        assertNotNull(UrlRules.validationError(""))
    }

    @Test
    fun versionCompare() {
        assertTrue(Versions.isOlder("14.2.1"))
        assertFalse(Versions.isOlder("14.2.2"))
        assertFalse(Versions.isOlder("14.3.0"))
        assertFalse(Versions.isOlder("14.3"))
        assertFalse(Versions.isOlder("15.0.0"))
        assertTrue(Versions.isOlder("9.9.9"))
        assertFalse(Versions.isOlder("garbage"))
    }

    @Test
    fun optionsAndEnvironmentKeepSecretsApart() {
        val opts = initializationOptions(ServerSettings(controllerUrl = "https://c.example/", project = "p", minSeverity = "bogus"))
        assertEquals(
            setOf("controllerUrl", "project", "scanOnSave", "minSeverity", "refreshMinutes"),
            opts.keys,
        )
        assertEquals("https://c.example", opts["controllerUrl"])
        assertEquals("low", opts["minSeverity"])
        assertEquals(mapOf("SECREVIEW_CI_TOKEN" to "t"), serverEnvironment("t", null))
        assertTrue(serverEnvironment(" ", "").isEmpty())
    }

    @Test
    fun statusText() {
        val s = SecreviewStatus(findings = 12, gatePassed = false, gateBlocking = 2, gateFailOn = "high")
        assertTrue(s.text().startsWith("secreview: 12"))
        assertEquals("secreview: !", SecreviewStatus(error = "boom").text())
    }
}
